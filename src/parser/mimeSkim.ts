/**
 * Body-only MIME processing for large messages (15–25 MiB; Email Routing rejects above 25 MiB).
 *
 * postal-mime decodes every attachment into memory, which is a risk for a message this size in
 * a 128 MB Worker. In a big email the text is almost always tiny, so this module walks the raw
 * bytes once, keeps the headers and the `text/*` parts, records attachment metadata only, and
 * reassembles a small message postal-mime can parse normally.
 *
 * `extractPart` later pulls one attachment's bytes out of the archived raw on demand. That is
 * how the `/xatt/` route serves large messages' attachments without storing them separately.
 *
 * Leaf parts are numbered in document order. The number is the contract between the skim and
 * the extraction, so both must come from this walker.
 */

// Total text kept for the body. The reply parser caps at 256 KB of characters anyway; 2 MiB
// leaves room for an HTML part plus its plain-text alternative with headroom.
const TEXT_BUDGET_BYTES = 2 * 1024 * 1024;

// Safety rails against hostile nesting — a real email never approaches either.
const MAX_DEPTH = 10;
const MAX_PARTS = 500;

const encoder = new TextEncoder();

interface PartNode {
    index: number;              // leaf number in document order; -1 for multipart containers
    start: number;              // first byte of the part's header block
    bodyStart: number;
    bodyEnd: number;
    mimeType: string;
    disposition: string;
    encoding: string;
    filename: string;
    contentId: string;
    boundary: string;           // multipart containers only
    children: PartNode[];
}

interface SkimmedAttachment {
    index: number;
    filename: string;
    mimeType: string;
    disposition: string;
    contentId: string;
}

interface SkimResult {
    mime: Uint8Array;
    attachments: SkimmedAttachment[];
    textKept: boolean;
}

function indexOfSeq(haystack: Uint8Array, needle: Uint8Array, from: number, to: number): number {
    let last = to - needle.length;

    outer: for (let i = from; i <= last; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) {
                continue outer;
            }
        }
        return i;
    }

    return -1;
}

/** End of a header block: the first blank line. Returns the offset just past it. */
function headerBlockEnd(raw: Uint8Array, start: number, end: number): number {
    for (let i = start; i < end - 1; i++) {
        if (raw[i] === 10) {
            if (raw[i + 1] === 10) {
                return i + 2;
            }
            if (raw[i + 1] === 13 && raw[i + 2] === 10) {
                return i + 3;
            }
        }
    }

    return end;
}

/** Decodes a header block into a lowercase-keyed map, unfolding continuation lines. */
function parseHeaders(raw: Uint8Array, start: number, end: number): Map<string, string> {
    let text = new TextDecoder('utf-8').decode(raw.subarray(start, end));
    let headers = new Map<string, string>();
    let lines = text.split(/\r?\n/);
    let current = '';

    let commit = () => {
        let colon = current.indexOf(':');
        if (colon > 0) {
            let key = current.slice(0, colon).trim().toLowerCase();
            if (!headers.has(key)) {
                headers.set(key, current.slice(colon + 1).trim());
            }
        }
    };

    for (let line of lines) {
        if (/^[ \t]/.test(line) && current) {
            current += ' ' + line.trim();
        } else {
            if (current) {
                commit();
            }
            current = line;
        }
    }
    if (current) {
        commit();
    }

    return headers;
}

/** `value; key="quoted"; key2=token` → the bare value and a lowercase-keyed param map. */
function parseHeaderValue(header: string): {value: string, params: Record<string, string>} {
    let [value, ...rest] = header.split(';');
    let params: Record<string, string> = {};

    for (let piece of rest) {
        let eq = piece.indexOf('=');
        if (eq < 0) {
            continue;
        }
        let key = piece.slice(0, eq).trim().toLowerCase();
        let raw = piece.slice(eq + 1).trim();
        if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
            raw = raw.slice(1, -1);
        }
        if (key && !(key in params)) {
            params[key] = raw;
        }
    }

    return {value: (value || '').trim().toLowerCase(), params};
}

function decodeBase64Bytes(raw: Uint8Array, start: number, end: number): Uint8Array {
    const TABLE = new Int8Array(128).fill(-1);
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < ALPHABET.length; i++) {
        TABLE[ALPHABET.charCodeAt(i)] = i;
    }

    let out = new Uint8Array(Math.ceil((end - start) * 3 / 4));
    let outLen = 0;
    let acc = 0;
    let bits = 0;

    for (let i = start; i < end; i++) {
        let value = raw[i] < 128 ? TABLE[raw[i]] : -1;
        if (value < 0) {
            continue; // whitespace, padding, or junk
        }
        acc = (acc << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[outLen++] = (acc >> bits) & 0xff;
        }
    }

    return out.subarray(0, outLen);
}

function decodeQpBytes(raw: Uint8Array, start: number, end: number): Uint8Array {
    let out = new Uint8Array(end - start);
    let outLen = 0;

    for (let i = start; i < end; i++) {
        if (raw[i] === 61 /* '=' */ && i + 2 < end) {
            let hex = String.fromCharCode(raw[i + 1], raw[i + 2]);
            if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
                out[outLen++] = parseInt(hex, 16);
                i += 2;
                continue;
            }
            if (raw[i + 1] === 13 && raw[i + 2] === 10) { // soft break CRLF
                i += 2;
                continue;
            }
            if (raw[i + 1] === 10) { // soft break LF
                i += 1;
                continue;
            }
        }
        out[outLen++] = raw[i];
    }

    return out.subarray(0, outLen);
}

/** Minimal RFC 2047 decode for attachment filenames (B and Q encodings). */
function decodeMimeWords(text: string): string {
    return text.replace(/=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g, (match, charset, encoding, data) => {
        try {
            let bytes: Uint8Array;
            if (encoding.toUpperCase() === 'B') {
                let asBytes = encoder.encode(data);
                bytes = decodeBase64Bytes(asBytes, 0, asBytes.length);
            } else {
                let asBytes = encoder.encode(data.replace(/_/g, ' '));
                bytes = decodeQpBytes(asBytes, 0, asBytes.length);
            }
            return new TextDecoder(charset).decode(bytes);
        } catch {
            return match;
        }
    });
}

/**
 * Builds the part tree. `state.count` numbers leaf parts in document order — the stable index
 * `extractPart` looks up later.
 */
function buildNode(raw: Uint8Array, start: number, end: number, depth: number, state: {count: number}): PartNode {
    let bodyStart = headerBlockEnd(raw, start, end);
    let headers = parseHeaders(raw, start, bodyStart);
    let contentType = parseHeaderValue(headers.get('content-type') || 'text/plain');
    let dispositionHeader = parseHeaderValue(headers.get('content-disposition') || '');

    let filename = dispositionHeader.params['filename'] || contentType.params['name'] || '';
    if (filename) {
        filename = decodeMimeWords(filename);
    }

    let node: PartNode = {
        index: -1,
        start,
        bodyStart,
        bodyEnd: end,
        mimeType: contentType.value || 'text/plain',
        disposition: dispositionHeader.value || '',
        encoding: (headers.get('content-transfer-encoding') || '').trim().toLowerCase(),
        filename,
        contentId: (headers.get('content-id') || '').trim(),
        boundary: contentType.params['boundary'] || '',
        children: [],
    };

    let isMultipart = node.mimeType.startsWith('multipart/') && node.boundary && depth < MAX_DEPTH;

    if (!isMultipart) {
        node.index = state.count++;
        return node;
    }

    // Walk the boundary markers. A delimiter is "--boundary" at the start of a line; the
    // closing delimiter carries a trailing "--".
    let marker = encoder.encode('--' + node.boundary);
    let cursor = bodyStart;
    let partStarts: number[] = [];
    let partEnds: number[] = [];
    let pending = -1;

    while (cursor < end && state.count < MAX_PARTS) {
        let at = indexOfSeq(raw, marker, cursor, end);
        if (at < 0) {
            break;
        }
        if (at > bodyStart && raw[at - 1] !== 10) {
            cursor = at + marker.length;
            continue; // boundary text mid-line, not a delimiter
        }

        if (pending >= 0) {
            // The delimiter's preceding line break belongs to the delimiter, not the part.
            let partEnd = at;
            if (partEnd > pending && raw[partEnd - 1] === 10) {
                partEnd--;
                if (partEnd > pending && raw[partEnd - 1] === 13) {
                    partEnd--;
                }
            }
            partStarts.push(pending);
            partEnds.push(partEnd);
            pending = -1;
        }

        let after = at + marker.length;
        let closing = raw[after] === 45 && raw[after + 1] === 45;
        while (after < end && raw[after] !== 10) {
            after++;
        }
        after++;

        if (closing) {
            break;
        }
        pending = after;
        cursor = after;
    }

    if (pending >= 0) {
        partStarts.push(pending);
        partEnds.push(end); // unterminated multipart — tolerate, like every mail parser
    }

    for (let i = 0; i < partStarts.length; i++) {
        node.children.push(buildNode(raw, partStarts[i], partEnds[i], depth + 1, state));
    }

    return node;
}

function buildPartTree(raw: Uint8Array): PartNode {
    return buildNode(raw, 0, raw.length, 0, {count: 0});
}

function isTextLeaf(node: PartNode): boolean {
    // An explicit attachment disposition wins even for text/* — a .log or .txt file attached
    // to a message is an attachment, not the body.
    return node.mimeType.startsWith('text/') && node.disposition !== 'attachment';
}

function collectLeaves(node: PartNode, out: PartNode[] = []): PartNode[] {
    if (node.children.length) {
        node.children.forEach((child) => collectLeaves(child, out));
    } else {
        out.push(node);
    }

    return out;
}

/**
 * The skim itself: original top-level headers + kept text parts, rebuilt with the original
 * boundary strings so postal-mime parses the result exactly as it would the original.
 */
function skimTextParts(raw: Uint8Array): SkimResult {
    let root = buildPartTree(raw);
    let attachments: SkimmedAttachment[] = [];
    let budget = {left: TEXT_BUDGET_BYTES};
    let textKept = false;

    let recordAttachment = (leaf: PartNode) => {
        attachments.push({
            index: leaf.index,
            filename: leaf.filename || `attachment-${leaf.index}`,
            mimeType: leaf.mimeType,
            disposition: leaf.disposition || 'attachment',
            contentId: leaf.contentId,
        });
    };

    // Not multipart at all: a single-part message. Keep it (capped) when text, else record it.
    if (!root.children.length) {
        if (isTextLeaf(root)) {
            let end = Math.min(root.bodyEnd, root.bodyStart + TEXT_BUDGET_BYTES);
            return {mime: raw.subarray(0, end), attachments, textKept: true};
        }
        recordAttachment(root);
        return {mime: raw.subarray(0, root.bodyStart), attachments, textKept: false};
    }

    let crlf = encoder.encode('\r\n');

    /**
     * Rebuilds one multipart node's body from its kept children. Returns null when nothing
     * under it was kept, so an all-attachment container disappears entirely.
     */
    let rebuild = (node: PartNode): Uint8Array[] | null => {
        let delimiter = encoder.encode(`--${node.boundary}\r\n`);
        let closer = encoder.encode(`--${node.boundary}--\r\n`);
        let body: Uint8Array[] = [];

        for (let child of node.children) {
            if (child.children.length) {
                let inner = rebuild(child);
                if (inner) {
                    // The nested container's own headers, then its rebuilt body.
                    body.push(delimiter, raw.subarray(child.start, child.bodyStart), ...inner);
                }
            } else if (isTextLeaf(child) && (child.bodyEnd - child.start) <= budget.left) {
                budget.left -= child.bodyEnd - child.start;
                textKept = true;
                body.push(delimiter, raw.subarray(child.start, child.bodyEnd), crlf);
            } else {
                recordAttachment(child);
            }
        }

        return body.length ? [...body, closer] : null;
    };

    let rebuilt = rebuild(root);
    let headerPiece = raw.subarray(0, root.bodyStart);
    let pieces = rebuilt ? [headerPiece, ...rebuilt] : [headerPiece];

    let total = pieces.reduce((sum, piece) => sum + piece.length, 0);
    let mime = new Uint8Array(total);
    let offset = 0;
    for (let piece of pieces) {
        mime.set(piece, offset);
        offset += piece.length;
    }

    return {mime, attachments, textKept};
}

/**
 * Pulls one leaf part's decoded bytes out of an archived raw message — the download side of
 * the oversize path. Returns null when the index does not exist (a stale or forged link).
 */
function extractPart(raw: Uint8Array, index: number): {bytes: Uint8Array, mimeType: string, filename: string} | null {
    let leaves = collectLeaves(buildPartTree(raw));
    let leaf = leaves.find((node) => node.index === index);

    if (!leaf) {
        return null;
    }

    let bytes: Uint8Array;
    if (leaf.encoding === 'base64') {
        bytes = decodeBase64Bytes(raw, leaf.bodyStart, leaf.bodyEnd);
    } else if (leaf.encoding === 'quoted-printable') {
        bytes = decodeQpBytes(raw, leaf.bodyStart, leaf.bodyEnd);
    } else {
        bytes = raw.subarray(leaf.bodyStart, leaf.bodyEnd);
    }

    return {
        bytes,
        mimeType: leaf.mimeType,
        filename: leaf.filename || `attachment-${leaf.index}`,
    };
}

export {skimTextParts, extractPart, buildPartTree, TEXT_BUDGET_BYTES};
export type {SkimResult, SkimmedAttachment};
