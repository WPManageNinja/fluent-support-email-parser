/**
 * Self-hosted email piping for Fluent Support.
 *
 * - `email()`: Cloudflare Email Routing hands over a message. Look up the mailbox, store the raw
 *   email in R2, queue it. Nothing is parsed here, so nothing can fail on a strange message.
 * - `queue()`: parse the stored email, store its attachments, POST the result to the WordPress
 *   webhook. A failed delivery is retried for about two days.
 * - `fetch()`: serve attachments on signed links, and `POST /replay`.
 */

import PostalMime from 'postal-mime';
import {findMailbox, type Env, type QueuedMail} from './config';
import {attachmentType, linkSkimmedAttachments, newRawKey, objectUrl, safeFilename, storeAttachments, verifySignedPath} from './attachments';
import {deliver} from './deliver';
import {applyInlineImagePlaceholders, formatEmailData} from './parser/formatEmail';
import {mayNameForwardedSender} from './parser/forwardTrust';
import {extractPart, skimTextParts} from './parser/mimeSkim';

/** Above this, attachments are not decoded while parsing. See parser/mimeSkim.ts. */
const LARGE_EMAIL_BYTES = 15 * 1024 * 1024;

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** The wait before each retry, in seconds. `max_retries` in wrangler.jsonc must match its length. */
const RETRY_DELAYS = [
    MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 10 * HOUR, 12 * HOUR, 12 * HOUR,
];

async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
    let mailbox = findMailbox(env, message.to);

    if (!mailbox) {
        console.warn(`rejected: no mailbox for ${message.to}`);
        message.setReject('No such mailbox');
        return;
    }

    // An error from here on tells the sending server to try again later, so no mail is lost.
    let rawKey = newRawKey();
    let raw = await new Response(message.raw).arrayBuffer();

    await env.MAIL_BUCKET.put(rawKey, raw, {httpMetadata: {contentType: 'message/rfc822'}});
    await env.EMAIL_QUEUE.send({rawKey, address: mailbox.address});
}

/** Returns normally when the email is finished with, and throws when it should be retried. */
async function processMail({rawKey, address}: QueuedMail, env: Env): Promise<void> {
    let mailbox = findMailbox(env, address);

    if (!mailbox) {
        console.warn(`dropped ${rawKey}: ${address} is no longer in MAILBOXES`);
        return;
    }

    let object = await env.MAIL_BUCKET.get(rawKey);

    if (!object) {
        console.error(`dropped ${rawKey}: not in the bucket`);
        return;
    }

    let raw = await object.arrayBuffer();
    let skim = raw.byteLength > LARGE_EMAIL_BYTES ? skimTextParts(new Uint8Array(raw)) : null;
    let parsed = await PostalMime.parse(skim ? skim.mime : raw);
    let data = formatEmailData(parsed, mayNameForwardedSender(parsed, mailbox.origin));

    // The plugin remembers this key, so a retry of an email it already filed is not a second ticket.
    data.mime = rawKey;

    let from = String(data.from?.value?.[0]?.address || '').toLowerCase();
    let to = String(data.to?.value?.[0]?.address || '').toLowerCase();

    if (from && from === to) {
        console.log(`skipped ${rawKey}: sender and recipient are the same`);
        return;
    }

    if (from.startsWith('mailer-daemon@')) {
        // A bounce that becomes a ticket can loop: the ticket's own notification bounces too.
        if (!mailbox.bounces) {
            console.log(`skipped ${rawKey}: bounce`);
            return;
        }
        // The plugin never opens a ticket when this key is present, even if it is empty.
        data.bounce ??= {};
    }

    if (skim) {
        data.attachments = await linkSkimmedAttachments(env, rawKey, skim.attachments);

        if (!skim.textKept) {
            data.body_text = '<p>This message is too large to display. The original email is attached.</p>';
            data.attachments.push({
                url: await objectUrl(env, rawKey),
                filename: 'original-message.eml',
                contentType: 'message/rfc822',
                contentDisposition: 'attachment',
            });
        }
    } else {
        data.attachments = await storeAttachments(env, rawKey, parsed.attachments || []);
    }

    data.body_text = applyInlineImagePlaceholders(data.body_text, data.attachments);

    let outcome = await deliver(mailbox.webhook, data);

    if (outcome.result === 'retry') {
        throw new Error(outcome.detail);
    }

    if (outcome.result === 'refused') {
        console.error(`refused ${rawKey} for ${address}: ${outcome.detail}`);
        return;
    }

    console.log(`delivered ${rawKey} for ${address}`);
}

async function handleQueue(batch: MessageBatch<QueuedMail>, env: Env): Promise<void> {
    for (let message of batch.messages) {
        try {
            await processMail(message.body, env);
            message.ack();
        } catch (error) {
            let {rawKey, address} = message.body;
            let delay = RETRY_DELAYS[message.attempts - 1];

            if (delay === undefined) {
                console.error(`gave up on ${rawKey} for ${address}: ${error}`);
                message.ack();
            } else {
                console.warn(`attempt ${message.attempts} failed for ${rawKey}, next in ${delay}s: ${error}`);
                message.retry({delaySeconds: delay});
            }
        }
    }
}

function sameSecret(given: string, expected: string): boolean {
    let a = new TextEncoder().encode(given);
    let b = new TextEncoder().encode(expected);

    return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/** `POST /replay {"rawKey": "raw/…", "address": "…"}` queues a stored email again. */
async function handleReplay(request: Request, env: Env): Promise<Response> {
    if (!env.REPLAY_SECRET || !sameSecret(request.headers.get('X-Replay-Secret') || '', env.REPLAY_SECRET)) {
        return new Response('Unauthorized', {status: 401});
    }

    let body: any = await request.json().catch(() => null);
    let rawKey = String(body?.rawKey || '');
    let address = String(body?.address || '');

    if (!rawKey.startsWith('raw/') || !findMailbox(env, address)) {
        return new Response('Send a rawKey that starts with raw/ and an address from MAILBOXES', {status: 400});
    }

    if (!await env.MAIL_BUCKET.head(rawKey)) {
        return new Response('No stored email has that key', {status: 404});
    }

    await env.EMAIL_QUEUE.send({rawKey, address});

    return Response.json({queued: true});
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
    let url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/replay') {
        return await handleReplay(request, env);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', {status: 405});
    }

    if (!/^\/(?:att|raw|xatt)\//.test(url.pathname)) {
        return new Response('Not found', {status: 404});
    }

    if (!await verifySignedPath(env, url)) {
        return new Response('This link is invalid or has expired', {status: 403});
    }

    let segments = url.pathname.slice(1).split('/').map(decodeURIComponent);
    let isExtract = segments[0] === 'xatt';
    let key = (isExtract ? segments.slice(3) : segments).join('/');
    let object = await env.MAIL_BUCKET.get(key);

    if (!object) {
        return new Response('Not found', {status: 404});
    }

    let filename = segments[segments.length - 1];
    let type = object.httpMetadata?.contentType || 'application/octet-stream';
    let body: BodyInit = object.body;

    if (isExtract) {
        let part = extractPart(new Uint8Array(await object.arrayBuffer()), Number(segments[1]));

        if (!part) {
            return new Response('Not found', {status: 404});
        }

        filename = safeFilename(part.filename);
        type = attachmentType(filename, part.mimeType);
        body = part.bytes as unknown as BodyInit;
    }

    return new Response(request.method === 'HEAD' ? null : body, {
        headers: {
            'Content-Type': type,
            // Always a download: the sender chose the file, and it must not run in a browser here.
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=3600',
        },
    });
}

export default {
    email: handleEmail,
    queue: handleQueue,
    fetch: handleFetch,
} satisfies ExportedHandler<Env, QueuedMail>;
