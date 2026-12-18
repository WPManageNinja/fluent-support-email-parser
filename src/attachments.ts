/**
 * Attachment storage and the signed links that serve it.
 *
 * One bucket, two prefixes: `raw/` holds each email as it arrived, `att/` its attachments. The
 * plugin downloads attachments when it receives the webhook, from this Worker, on a path signed
 * with `SIGNING_SECRET`. The signature covers the path and the expiry, so neither can be changed.
 */

import type {Env} from './config';

// The plugin downloads right away, and a retried delivery gets fresh links. A week is for the
// case where the download itself has to be repeated by hand.
const LINK_TTL_SECONDS = 7 * 86400;

const encoder = new TextEncoder();

// Some senders ship real files as application/octet-stream, so the type is then guessed from
// the filename.
const EXTENSION_TYPES: Record<string, string> = {
    pdf: 'application/pdf', gz: 'application/x-gzip', zip: 'application/zip',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
    txt: 'text/plain', log: 'text/plain', csv: 'text/csv', html: 'text/html', htm: 'text/html',
    json: 'application/json', xml: 'application/xml', ics: 'text/calendar',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    eml: 'message/rfc822',
};

export interface PayloadAttachment {
    url: string;
    cid?: string;
    filename: string;
    contentType: string;
    contentDisposition: string;
}

export function attachmentType(filename: string, declared?: string): string {
    if (declared && declared !== 'application/octet-stream') {
        return declared;
    }

    let extension = filename.split('.').pop()?.toLowerCase() || '';

    return EXTENSION_TYPES[extension] || declared || 'application/octet-stream';
}

export function safeFilename(filename: string): string {
    let cleaned = String(filename || '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\/\\\x00-\x1f\x7f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);

    return cleaned || 'attachment';
}

function cleanCid(contentId?: string): string | undefined {
    return contentId ? contentId.replace(/^<|>$/g, '') : undefined;
}

/** `raw/2026/01/31/<time>-<random>.eml` */
export function newRawKey(): string {
    let date = new Date().toISOString().slice(0, 10).replace(/-/g, '/');

    return `raw/${date}/${Date.now().toString(36)}-${crypto.randomUUID()}.eml`;
}

async function hmacKey(env: Env): Promise<CryptoKey> {
    if (!env.SIGNING_SECRET) {
        throw new Error('The SIGNING_SECRET secret is not set');
    }

    return await crypto.subtle.importKey(
        'raw', encoder.encode(env.SIGNING_SECRET), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify'],
    );
}

/** Throws when it cannot sign: the delivery is then retried, not sent with dead links. */
async function signPath(env: Env, path: string): Promise<string> {
    let base = String(env.PUBLIC_URL || '').replace(/\/+$/, '');

    if (!base) {
        throw new Error('PUBLIC_URL is not set in wrangler.jsonc');
    }

    let expires = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
    let signature = await crypto.subtle.sign('HMAC', await hmacKey(env), encoder.encode(`${path}|${expires}`));
    let hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');

    return `${base}${path}?exp=${expires}&sig=${hex}`;
}

export async function verifySignedPath(env: Env, url: URL): Promise<boolean> {
    let expires = Number(url.searchParams.get('exp'));
    let signature = url.searchParams.get('sig') || '';

    if (!env.SIGNING_SECRET || !(expires > Date.now() / 1000) || !/^[0-9a-f]{64}$/.test(signature)) {
        return false;
    }

    let bytes = Uint8Array.from(signature.match(/../g)!, (pair) => parseInt(pair, 16));

    return await crypto.subtle.verify('HMAC', await hmacKey(env), bytes, encoder.encode(`${url.pathname}|${expires}`));
}

function keyToPath(key: string): string {
    return '/' + key.split('/').map(encodeURIComponent).join('/');
}

/** Link to a stored object, addressed by its key. */
export async function objectUrl(env: Env, key: string): Promise<string> {
    return await signPath(env, keyToPath(key));
}

/**
 * Stores an email's attachments and returns them in the shape the plugin reads. The key is
 * derived from the email's own key, so a retry overwrites instead of storing a second copy.
 */
export async function storeAttachments(env: Env, rawKey: string, attachments: any[]): Promise<PayloadAttachment[]> {
    let stored: PayloadAttachment[] = [];

    for (let [index, attachment] of attachments.entries()) {
        if (!attachment.filename) {
            continue;
        }

        let key = `att/${rawKey.slice('raw/'.length, -'.eml'.length)}/${index}/${safeFilename(attachment.filename)}`;
        let contentType = attachmentType(attachment.filename, attachment.mimeType);

        await env.MAIL_BUCKET.put(key, attachment.content, {httpMetadata: {contentType}});

        stored.push({
            url: await objectUrl(env, key),
            cid: cleanCid(attachment.contentId),
            filename: attachment.filename,
            contentType,
            contentDisposition: attachment.disposition || 'attachment',
        });
    }

    return stored;
}

/** Links into a large email's archived raw: `/xatt/<leaf-index>/<filename>/<raw key…>`. */
export async function linkSkimmedAttachments(env: Env, rawKey: string, attachments: any[]): Promise<PayloadAttachment[]> {
    return await Promise.all(attachments.map(async (attachment) => ({
        url: await signPath(env, `/xatt/${attachment.index}/${encodeURIComponent(safeFilename(attachment.filename))}${keyToPath(rawKey)}`),
        cid: cleanCid(attachment.contentId),
        filename: attachment.filename,
        contentType: attachmentType(attachment.filename, attachment.mimeType),
        contentDisposition: attachment.disposition || 'attachment',
    })));
}
