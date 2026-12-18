/**
 * The payload builder: a postal-mime parse result in, the webhook payload Fluent Support reads out.
 *
 * The plugin was first written against `mailparser`, so it reads mailparser's address shape:
 * `{value: [{address, name}], html, text}`. postal-mime returns bare `{name, address}` objects,
 * and `toAddressObject` rebuilds the wrapper.
 *
 * `version` tells the plugin which payload shape it is looking at.
 */

import './domShim'; // must precede turndown — see its header
import TurndownService from 'turndown';
import he from 'he';
import {visibleReplyText} from './replyParser';
import {textToHtml} from './textToHtml';
import {turndownIsAffordable, stripHtml} from './htmlFallback';
import {pickHeaders, isAutoReply, isAutomated, parseBounce} from './bounce';

const PAYLOAD_VERSION = '20261008';

/**
 * Ceiling on the text that is parsed, in UTF-16 code units. The sender controls the body, and
 * quoted history beyond a quarter-megabyte is not content anyone needs in a ticket.
 */
const MAX_PARSE_CHARS = 256 * 1024;

/**
 * Inline-image references as they survive into `body_text`, in the two shapes real senders
 * produce. The first alternative is the markdown turndown writes when a message carries no
 * text/plain part (`![alt](cid:…)`); the second is what Outlook and Exchange put in the text
 * alternative (`[cid:…]`). Both are matched against `textToHtml` output, where any angle
 * brackets around a content id have already become entities — hence `normalizeCid`.
 */
// No class here may cross the `[`/`(` that opens the next reference: `[^\]]*` did, so a body of
// repeated `![` rescanned the rest of the text from each one. Alt text may still hold turndown's
// escaped `\[` / `\]`, which the `\\.` alternative consumes as one unit.
const CID_REFERENCE = /!\[(?:\\.|[^\[\]\\])*\]\(\s*cid:([^()\s]+)\s*\)|\[\s*cid:\s*([^\[\]\s]+)\s*\]/gi;

/**
 * A forward, told apart from a reply. The reply parser hides everything below a
 * `From: NAME <EMAIL>` line that follows a blank line. That is right for a reply's quoted
 * history, but Outlook and Apple Mail lay out a forward the same way, so a forward must skip it.
 *
 * The subject decides first, on its *leading* prefix after any `[EXTERNAL]`-style tags, so
 * `FW: RE: x` is a forward and `RE: FW: x` is a reply to one. `VS:` is deliberately absent: it
 * is a forward in Danish and Norwegian but a *reply* in Finnish Outlook. The body markers count
 * only when the subject is not a reply, because a reply's quoted history can hold an old forward.
 * Outlook's `-----Original Message-----` is not a marker, since that is how it quotes a reply.
 *
 * Every pattern here runs on text the sender controls, so each is written to be linear.
 */
const FORWARD_SUBJECT = /^\s*(?:\[[^\]]*\]\s*)*(?:fwd?|wg|tr|rv|enc|doorst|vl|vb)\s*:/i;
const REPLY_SUBJECT = /^\s*(?:\[[^\]]*\]\s*)*(?:re|aw|sv|vs|antw|ref|r)\s*:/i;
const FORWARD_BODY_MARKER = /^[ \t]*(?:Begin forwarded message:|\\?-{5,}[ \t]*Forwarded message[ \t]*-{5,})[ \t]*$/im;

/**
 * Marketing mail pads its preheader with thousands of invisible characters (combining grapheme
 * joiner, soft hyphen, zero-width space/non-joiner, with figure or no-break spaces between them)
 * so a client's preview shows nothing after the teaser. In a forwarded newsletter's text part
 * that is screens of blank noise. Only a run of three or more is collapsed: a lone ZWNJ is real
 * Persian orthography, and ZWJ is left out of the set entirely because emoji are built from it.
 */
const INVISIBLE_PADDING = /[\u034F\u00AD\u200B\u200C\u2060\uFEFF](?:[ \t\u00A0\u2007]*[\u034F\u00AD\u200B\u200C\u2060\uFEFF]){2,}[ \t\u00A0\u2007]*/g;

// Anchored on a newline, not on the spaces before one, so a long run of spaces is not rescanned
// from each of its characters.
const BLANK_LINE_RUN = /\n(?:[^\S\n]*\n){3,}/g;

function isForwardedMessage(subject: string, text: string): boolean {
    if (FORWARD_SUBJECT.test(subject)) {
        return true;
    }

    return !REPLY_SUBJECT.test(subject) && FORWARD_BODY_MARKER.test(text);
}

/** The most lines a forwarded header block is read over. Real ones are well inside this. */
const FORWARD_HEADER_MAX_LINES = 8;

/**
 * A header-shaped line, in any script: a short label then a colon (`From:`, `Από:`, `De la:`,
 * `**Sent:**` after turndown). Lines are tested through `headerLine`, never raw.
 */
// `**`/`__`/`*`/`_`: markdown emphasis around a label, as turndown writes `<b>`/`<i>`.
const LABEL_LINE = /^(?:\*\*|__|\*|_)?[\p{L}\p{M}][\p{L}\p{M} .'-]{0,30}?(?:\*\*|__|\*|_)?[ \t]?[:：]/u;
// `>` too: a quoted header is still a header, so it stops the search like any other.
const LEADING_FORMAT = /^[\s\p{Cf}>]+/u;
const ENGLISH_FROM_LINE = /^(?:\*\*|__|\*|_)?From(?:\*\*|__|\*|_)?[ \t]?:/;
const ENGLISH_TO_LINE = /^(?:\*\*|__|\*|_)?To(?:\*\*|__|\*|_)?[ \t]?:/;

function headerLine(line: string): string {
    // Format characters anywhere (`From` + zero-width space + `:` is still a From line) and
    // exotic spaces (French typography puts a no-break space before the colon) are normalized
    // before any test, so neither can hide a real header and let the search step past it.
    return line.replace(/\p{Cf}/gu, '').replace(/\p{Zs}/gu, ' ').replace(LEADING_FORMAT, '');
}

function isLabelLine(line: string): boolean {
    return LABEL_LINE.test(headerLine(line));
}

/**
 * A label with nothing after it (`De :`, `**Subject:**`): a header whose value was laid out on
 * its own line, as turndown renders Thunderbird's HTML header table — one paragraph per cell.
 */
function isBareLabelLine(line: string): boolean {
    let value = headerLine(line);
    return LABEL_LINE.test(value) && value.replace(LABEL_LINE, '').replace(/[*_\s]/g, '') === '';
}

/**
 * The forwarded header block. Everything below the real header was written by the forwarded
 * message's own sender, so the search stops at the first thing that could be a header. It never
 * skips past one it cannot read, or a `From:`/`To:` pair planted further down could name the
 * ticket's customer.
 *
 * The header is the first run of two or more consecutive label lines, or a lone English `From:`
 * line, or a label standing alone with no value, in any language. It is used only if it holds
 * both an English `From:` and an English `To:`, in any order. Otherwise nobody is named.
 *
 * `start`/`end` bound the `From:` and `To:` lines and everything between.
 */
function findForwardHeader(text: string): {start: number, end: number, fromLine: string} | null {
    let lines = text.split('\n');
    let offsets: number[] = [];
    let offset = 0;
    for (let line of lines) {
        offsets.push(offset);
        offset += line.length + 1;
    }

    for (let i = 0; i < lines.length; i++) {
        if (!isLabelLine(lines[i])) {
            continue;
        }

        let runEnd = i;
        while (runEnd + 1 < lines.length && runEnd + 1 < i + FORWARD_HEADER_MAX_LINES && isLabelLine(lines[runEnd + 1])) {
            runEnd++;
        }
        if (runEnd === i && !ENGLISH_FROM_LINE.test(headerLine(lines[i])) && !isBareLabelLine(lines[i])) {
            continue; // a lone label line in the note ("Note: see below") is not a header
        }

        let from = -1;
        let to = -1;
        for (let j = i; j <= runEnd; j++) {
            let line = headerLine(lines[j]);
            if (from === -1 && ENGLISH_FROM_LINE.test(line)) {
                from = j;
            } else if (to === -1 && ENGLISH_TO_LINE.test(line)) {
                to = j;
            }
        }
        if (from === -1 || to === -1) {
            return null;
        }

        let first = Math.min(from, to);
        let last = Math.max(from, to);
        return {start: offsets[first], end: offsets[last] + lines[last].length, fromLine: headerLine(lines[from])};
    }

    return null;
}

/**
 * A header line is short. One longer than this is not parsed at all, rather than truncated — a
 * truncated line can lose its real `<address>` and fall back to a different one.
 */
const MAX_FROM_LINE = 1000;

// The address must *end* the line — `Name <a@b>`, `Name [mailto:a@b]`, or the address alone.
// Everything before it is a display name the original sender chose, so an address in there
// (`"<victim@x>" <real@y>`, `mailto:victim@x <real@y>`) is never a candidate, and anything
// after the address is a shape we do not read: nobody is named.
const FROM_ATOM = String.raw`[A-Za-z0-9!#$%&'*+/=?^_${'`'}{|}~-]+`;
const FROM_LABEL = String.raw`[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?`;
const FROM_ADDRESS = String.raw`${FROM_ATOM}(?:\.${FROM_ATOM})*@${FROM_LABEL}(?:\.${FROM_LABEL})+`;
const FROM_ANGLE = new RegExp(String.raw`^(.*?)[ \t]*<[ \t]*(${FROM_ADDRESS})[ \t]*>[ \t]*$`);
const FROM_MAILTO = new RegExp(String.raw`^(.*?)[ \t]*\[mailto:(${FROM_ADDRESS})\][ \t]*$`, 'i');
const FROM_BARE = new RegExp(String.raw`^()(${FROM_ADDRESS})$`);

/**
 * Name and address from a forwarded `From:` line. Before matching, turndown's markdown escapes
 * are undone and the two link wrappers real clients add around an address are unwrapped:
 * markdown's `[a@b](mailto:a@b)` (HTML-only mail) and Exchange's `a@b<mailto:a@b>`. If the line
 * has no address in a shape read here, nobody is named: the ticket is filed under the real
 * sender and the header stays in the body.
 */
function sameAddress(a: string, b: string): boolean {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function parseForwardedFrom(line: string): {name: string, address: string} | null {
    if (line.length > MAX_FROM_LINE) {
        return null;
    }

    let value = line
        .replace(/^(?:\*\*|__|\*|_)?From(?:\*\*|__|\*|_)?[ \t]?:(?:\*\*|__|\*|_)?[ \t]*/, '')
        .replace(/\p{Cf}/gu, '')
        .replace(/\\([\\`*_{}\[\]()#+\-.!<>])/g, '$1')
        // Unwrapped only when the link text *is* the target. A hyperlinked display name
        // (`[Victim <victim@x>](mailto:real@y)`) is the original sender's text over the one
        // address the client wrote; it stays wrapped, and the line then names nobody.
        .replace(/\[([^\[\]()]*)\]\(mailto:([^()\s]*)\)/gi, (link, text, target) => sameAddress(text, target) ? text : link)
        .replace(/([^\s<>]+)<mailto:([^<>\s]*)>/gi, (link, text, target) => sameAddress(text, target) ? text : link)
        .trim();

    let found = value.match(FROM_ANGLE) || value.match(FROM_MAILTO) || value.match(FROM_BARE);
    if (!found) {
        return null;
    }

    let name = found[1]
        .replace(/\*\*/g, '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim();

    // A display name carrying an address or brackets is someone's decoration, not a name.
    return {name: /[@<>]/.test(name) ? '' : name, address: found[2]};
}

const turndown = new TurndownService();
// Turndown keeps the text of <style>/<script>/<title> by default, which would put a styled
// email's CSS into the ticket.
turndown.remove(['style', 'script', 'title']);

/** HTML as markdown, or null when turndown cannot be run on it (see htmlFallback.ts). */
function toMarkdown(html: string): string | null {
    if (!turndownIsAffordable(html)) {
        return null;
    }

    try {
        return turndown.turndown(html);
    } catch (error) {
        console.warn('turndown failed, using plain text', String(error));
        return null;
    }
}

/**
 * Repairs windows-1252 bytes that decoded to C1 control characters.
 *
 * The Workers TextDecoder can map e.g. 0x96 to the invisible control U+0096 where the WHATWG
 * standard maps it to U+2013 (–). Real text never contains C1 controls, so remapping them is
 * safe whatever the source charset was.
 */
const C1_WINDOWS_1252: Record<number, string> = {
    0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…',
    0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8A: 'Š',
    0x8B: '‹', 0x8C: 'Œ', 0x8E: 'Ž', 0x91: '‘', 0x92: '’',
    0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
    0x98: '˜', 0x99: '™', 0x9A: 'š', 0x9B: '›', 0x9C: 'œ',
    0x9E: 'ž', 0x9F: 'Ÿ',
};

function fixC1Controls(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u0080-\u009F]/g, (char) => C1_WINDOWS_1252[char.charCodeAt(0)] ?? char);
}

/**
 * postal-mime `{name, address}` (or `{name, group}`) list → mailparser AddressObject.
 *
 * An absent header stays absent (undefined, so the key drops out of the JSON). A header that is
 * present and empty becomes `{value: [], html: '', text: ''}`.
 */
function toAddressObject(addresses: any): any {
    if (addresses === null || addresses === undefined) {
        return undefined;
    }

    let value = (Array.isArray(addresses) ? addresses : [addresses]).map(normalizeAddress);

    return {
        value: value,
        html: addressesHtml(value),
        text: addressesText(value),
    };
}

function normalizeAddress(address: any): any {
    if (address && Array.isArray(address.group)) {
        return {name: address.name || '', group: address.group.map(normalizeAddress)};
    }

    return {address: address?.address || '', name: address?.name || ''};
}

// Renderings ported from mailparser's getAddressesHTML / getAddressesText.
function addressesHtml(value: any[]): string {
    let formatSingleLevel = (addresses: any[]): string =>
        addresses
            .map((address) => {
                let str = '<span class="mp_address_group">';
                if (address.name) {
                    str += '<span class="mp_address_name">' + he.encode(address.name) + (address.group ? ': ' : '') + '</span>';
                }
                if (address.address) {
                    let link = '<a href="mailto:' + he.encode(address.address) + '" class="mp_address_email">' + he.encode(address.address) + '</a>';
                    if (address.name) {
                        str += ' &lt;' + link + '&gt;';
                    } else {
                        str += link;
                    }
                }
                if (address.group) {
                    str += formatSingleLevel(address.group) + ';';
                }
                return str + '</span>';
            })
            .join(', ');

    return formatSingleLevel(value);
}

function addressesText(value: any[]): string {
    let formatSingleLevel = (addresses: any[]): string =>
        addresses
            .map((address) => {
                let str = '';
                if (address.name) {
                    str += address.name + (address.group ? ': ' : '');
                }
                if (address.address) {
                    if (address.name) {
                        str += ' <' + address.address + '>';
                    } else {
                        str += address.address;
                    }
                }
                if (address.group) {
                    str += formatSingleLevel(address.group) + ';';
                }
                return str;
            })
            .join(', ');

    return formatSingleLevel(value);
}

/**
 * Builds the payload, minus attachments: those are stored and signed by the queue consumer,
 * which fills `attachments` in before delivery.
 *
 * `email` is a postal-mime parse result. `trustForwarded` is `mayNameForwardedSender`'s answer:
 * only when it is true does a forwarded-message block become `forwarded` (and leave the body).
 * Otherwise the block stays in the body, so the agent can still see who wrote the original.
 */
function formatEmailData(email: any, trustForwarded: boolean = false): any {
    let isMarkDown = false;
    let text: string = fixC1Controls(email.text || '');
    let html: string = fixC1Controls(email.html || '');

    // A text/plain part that is really HTML is a broken sender template, not a rendering. Table
    // markup is the tell: a customer pasting a snippet into plain text does not close three
    // cells. It only switches when there is an HTML part to switch to.
    if (html && (text.match(/<\/(?:td|tr|table)>/gi) || []).length >= 3) {
        text = '';
    }

    if (!text && html) {
        // First `<head>` to the last `</head>`, by index: a regex would rescan the whole message
        // from every `<head>` in it.
        let headStart = html.indexOf('<head>');
        let headEnd = html.lastIndexOf('</head>');
        if (headStart !== -1 && headEnd > headStart) {
            html = html.slice(0, headStart) + html.slice(headEnd + '</head>'.length);
        }

        // A null means the plain-text fallback, whose output is not markdown.
        let markdown = toMarkdown(html);
        text = markdown ?? stripHtml(html, MAX_PARSE_CHARS);
        isMarkDown = markdown !== null;
    }

    if (text.length > MAX_PARSE_CHARS) {
        text = text.slice(0, MAX_PARSE_CHARS);
    }

    text = text.replace(INVISIBLE_PADDING, ' ');

    // One spelling of a line break. `^` under the `m` flag also starts a line after a lone `\r`,
    // U+2028 or U+2029. They become a space rather than a newline, which also keeps a display
    // name or subject from minting a fake header line.
    text = text.replace(/\r\r?\n/g, '\n').replace(/[\r\u2028\u2029]/g, ' ');

    // A forward's content *is* the quoted part, so it skips the reply parser — see FORWARD_SUBJECT.
    let isForward = isForwardedMessage(String(email.subject ?? ''), text);
    let visibleText: string;
    if (isForward) {
        visibleText = text;
    } else {
        // Runs of blank lines are cut to three. `textToHtml` renders two or more newlines as one
        // paragraph break, so the ticket body is effectively unchanged.
        visibleText = visibleReplyText(text.replace(BLANK_LINE_RUN, '\n\n\n\n'));
    }

    // The plugin files the ticket under `forwarded` instead of the real sender, so it is only
    // extracted when the sender is trusted (see forwardTrust.ts) and the message is a forward.
    //
    // It must also be a header the *reply parser* leaves visible. The forwarded message itself
    // is written by its original sender, who could plant a second `From:`/`To:` pair in it. The
    // reply parser hides everything under such a block, so a sender is named only when both
    // views agree on the header. Outlook and Apple forwards therefore name nobody; their content
    // is kept in full.
    let forwarded: any = null;
    let header: {start: number, end: number, fromLine: string} | null = null;
    if (trustForwarded && isForward) {
        let replyView = findForwardHeader(visibleReplyText(text.replace(BLANK_LINE_RUN, '\n\n\n\n')));
        let fullView = replyView ? findForwardHeader(visibleText) : null;
        // Trimmed: turndown ends each line in two spaces (a markdown break) and the reply parser drops them.
        header = fullView && fullView.fromLine.trim() === replyView!.fromLine.trim() ? fullView : null;
    }
    let sender = header ? parseForwardedFrom(header.fromLine) : null;
    if (header && sender) {
        forwarded = sender;
        visibleText = visibleText.slice(0, header.start) + visibleText.slice(header.end);
        // turndown escapes the dash line as `\---…` on HTML-only mail; take the backslash with it.
        visibleText = visibleText.replace(/\\?---------- Forwarded message ---------/g, '');
    }

    // The automation signals, for the plugin's auto-reply and bounce handling. `auto_reply` and
    // `automated` are always present and exclusive; `bounce` only on a delivery report.
    let headers = pickHeaders(email.headers);
    let bounce = parseBounce(headers, email.attachments);

    return {
        date: toIsoDate(email.date),
        subject: email.subject === undefined ? undefined : fixC1Controls(String(email.subject)),
        body_text: textToHtml(visibleText),
        messageId: email.messageId,
        from: toAddressObject(email.from),
        to: toAddressObject(email.to),
        cc: toAddressObject(email.cc),
        forwarded,
        attachments: [],
        isMarkDown,
        version: PAYLOAD_VERSION,
        // Threading headers. The plugin matches a reply to its ticket by the signed
        // `<fst.{ticket}.{sig}@host>` id it puts in outgoing mail; this only carries them.
        inReplyTo: threadingHeader(email.inReplyTo),
        references: threadingHeader(email.references),
        headers,
        auto_reply: isAutoReply(headers, String(email.subject ?? '')),
        automated: isAutomated(headers, String(email.subject ?? '')),
        ...(bounce ? {bounce} : {}),
    };
}

/** The most of a threading header carried; a long References chain keeps its first and last ids. */
const THREADING_HEADER_MAX = 4096;

/**
 * A raw In-Reply-To / References value with its folding collapsed to single spaces. Over the cap
 * it keeps the head and the tail — the plugin's token is usually the first id, and the newest
 * message is the last — each cut back to a whole id so no fragment can look like one.
 */
function threadingHeader(value: any): string | undefined {
    let text = (Array.isArray(value) ? value.join(' ') : String(value ?? '')).replace(/\s+/g, ' ').trim();

    if (!text) {
        return undefined;
    }

    if (text.length <= THREADING_HEADER_MAX) {
        return text;
    }

    let half = THREADING_HEADER_MAX / 2 - 1;
    let head = text.slice(0, half);
    let tail = text.slice(-half);
    head = head.slice(0, Math.max(0, head.lastIndexOf(' ')));
    tail = tail.slice(tail.indexOf(' ') + 1);

    return `${head} ${tail}`.trim();
}

/** Content ids compare without their angle brackets — entity-encoded or not — and case-blind. */
function normalizeCid(value: any): string {
    return String(value ?? '')
        .trim()
        .replace(/^(?:&lt;|<)+/i, '')
        .replace(/(?:&gt;|>)+$/i, '')
        .trim()
        .toLowerCase();
}

/**
 * Rewrites inline-image references in `body_text` into `[image: <filename>]`, the one
 * placeholder the plugin turns back into a real `<img>`.
 *
 * That is Gmail's rendering of an inline image in the text/plain part. Outlook and Exchange
 * write `[cid:<content-id>]`, and a message with no text part arrives as turndown's
 * `![alt](cid:…)`. Without this rewrite neither would match, and the image would be missing
 * from the ticket.
 *
 * The filename is entity-encoded because it is spliced into HTML; the plugin decodes the body
 * before matching. A reference whose content id matches no attachment is left untouched.
 * Duplicate filenames pair up in document order.
 */
function applyInlineImagePlaceholders(bodyText: any, attachments: any[]): string {
    let body = String(bodyText ?? '');

    if (!body || !attachments?.length) {
        return body;
    }

    let byCid = new Map<string, string>();

    for (let attachment of attachments) {
        let cid = normalizeCid(attachment?.cid);
        let filename = String(attachment?.filename ?? '').trim();

        if (cid && filename) {
            byCid.set(cid, filename);
        }
    }

    if (!byCid.size) {
        return body;
    }

    return body.replace(CID_REFERENCE, (match, markdownCid, bracketedCid) => {
        let filename = byCid.get(normalizeCid(markdownCid ?? bracketedCid));

        return filename ? `[image: ${he.encode(filename, {useNamedReferences: true})}]` : match;
    });
}

/** The `Date:` header as an ISO string, or now when it is missing or unparseable. */
function toIsoDate(value: any): string {
    let date = value ? new Date(value) : new Date();

    if (isNaN(date.getTime())) {
        date = new Date();
    }

    return date.toISOString();
}

export {formatEmailData, applyInlineImagePlaceholders, toAddressObject, PAYLOAD_VERSION, MAX_PARSE_CHARS};
