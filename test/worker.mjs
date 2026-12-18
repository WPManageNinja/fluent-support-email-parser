/**
 * End-to-end test: real emails through `wrangler dev`, with a local server as the WordPress site.
 *
 *   node test/worker.mjs
 *
 * Takes a little over a minute, because one case waits for the first retry.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = 'http://127.0.0.1:8971';
const SITE_PORT = 8972;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
const REPLAY_SECRET = 'test-replay-secret';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const mailboxes = [
    {address: 'support@pipe.example', webhook: `${SITE}/hook/main`, origin: 'support@shop.example'},
    {address: 'bounces@pipe.example', webhook: `${SITE}/hook/bounces`, origin: 'b@shop.example', bounces: true},
    {address: 'captcha@pipe.example', webhook: `${SITE}/hook/captcha`, origin: 'c@shop.example'},
    {address: 'refuse@pipe.example', webhook: `${SITE}/hook/refuse`, origin: 'd@shop.example'},
];

let hooks = [];
let site = http.createServer(async (request, response) => {
    let body = '';
    for await (let chunk of request) body += chunk;

    let name = request.url.split('/').pop();
    let payload = JSON.parse(JSON.parse(body).payload);
    let nth = hooks.filter((hook) => hook.name === name).length;
    hooks.push({name, payload, agent: request.headers['user-agent']});

    if (name === 'captcha' && nth === 0) {
        response.writeHead(200, {'Content-Type': 'text/html'}).end('<html>Are you human?</html>');
    } else if (name === 'refuse') {
        response.writeHead(422, {'Content-Type': 'application/json'}).end('{"message":"Token mismatch"}');
    } else {
        response.writeHead(200, {'Content-Type': 'application/json'}).end('{"type":"new_ticket"}');
    }
});

let failures = 0;
function check(name, ok, detail) {
    failures += ok ? 0 : 1;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 400)}`}`);
}

async function until(test, seconds = 20) {
    for (let end = Date.now() + seconds * 1000; Date.now() < end;) {
        let value = await test();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return null;
}

let counter = 0;
function email({to, from = 'Jane Doe <jane@customer.example>', headers = [], type = 'text/plain; charset=utf-8', body, subject}) {
    counter++;
    subject ??= `Test ${counter}`;
    return {subject, to, from, raw: [
        ...headers,
        `From: ${from}`, `To: <${to}>`, `Subject: ${subject}`, 'Date: Tue, 06 Jan 2026 10:00:00 +0000',
        `Message-ID: <test-${counter}@customer.example>`, 'MIME-Version: 1.0', `Content-Type: ${type}`, '', body, '',
    ].join('\r\n')};
}

async function send(mail) {
    let query = new URLSearchParams({from: mail.from.replace(/^.*<|>$/g, ''), to: mail.to});
    let response = await fetch(`${WORKER}/cdn-cgi/handler/email?${query}`, {method: 'POST', body: mail.raw});
    return {status: response.status, text: await response.text()};
}

let delivered = (mail, seconds) => until(() => hooks.find((hook) => hook.payload.subject === mail.subject), seconds);

let state = fs.mkdtempSync(path.join(os.tmpdir(), 'email-parser-test-'));
let vars = {MAILBOXES: JSON.stringify(mailboxes), SIGNING_SECRET: 'test-signing-secret', REPLAY_SECRET, PUBLIC_URL: WORKER};
let envFile = path.join(state, 'test.env');
fs.writeFileSync(envFile, Object.entries(vars).map(([key, value]) => `${key}='${value}'`).join('\n'));

let log = '';
let worker = spawn(path.join(ROOT, 'node_modules/.bin/wrangler'), [
    'dev', '--port', '8971', '--persist-to', state, '--env-file', envFile, '--show-interactive-dev-session=false',
], {cwd: ROOT, detached: true, env: {...process.env, WRANGLER_SEND_METRICS: 'false'}});
worker.stdout.on('data', (chunk) => log += chunk);
worker.stderr.on('data', (chunk) => log += chunk);

try {
    await new Promise((resolve) => site.listen(SITE_PORT, '127.0.0.1', resolve));
    if (!await until(() => fetch(WORKER).then((response) => response.status === 404, () => false), 60)) {
        throw new Error('wrangler dev did not start');
    }

    // Sent first; its retry is checked at the end.
    let captcha = email({to: 'captcha@pipe.example', body: 'Please help.'});
    await send(captcha);

    console.log('\n## a plain reply');
    let reply = email({to: 'support@pipe.example', headers: ['In-Reply-To: <fst.1.abc@shop.example>'],
        body: 'It works now, thanks.\r\n\r\nOn Mon, Jan 5, 2026 at 9:00 AM Support <support@shop.example> wrote:\r\n> Please try again.'});
    await send(reply);
    let hook = await delivered(reply);
    check('is delivered', hook);
    check('without the quoted history', hook?.payload.body_text === '<p>It works now, thanks.</p>', hook?.payload.body_text);
    check('with the sender', hook?.payload.from.value[0].address === 'jane@customer.example', hook?.payload.from);
    check('with the threading header', hook?.payload.inReplyTo === '<fst.1.abc@shop.example>');
    check('with the key the plugin deduplicates on', /^raw\/.+\.eml$/.test(hook?.payload.mime), hook?.payload.mime);
    check('with a User-Agent', hook?.agent?.startsWith('FluentSupport-EmailPiping/'), hook?.agent);

    console.log('\n## an HTML email with an inline image');
    let image = email({to: 'support@pipe.example', type: 'multipart/related; boundary="B"', body: [
        '--B', 'Content-Type: text/html; charset=utf-8', '', '<p>See <b>this</b>:</p><img src="cid:shot@x">',
        '--B', 'Content-Type: image/png; name="shot.png"', 'Content-Disposition: inline; filename="shot.png"',
        'Content-ID: <shot@x>', 'Content-Transfer-Encoding: base64', '', PNG, '--B--'].join('\r\n')});
    await send(image);
    hook = await delivered(image);
    let file = hook?.payload.attachments[0];
    check('marks where the image goes', hook?.payload.body_text.includes('[image: shot.png]'), hook?.payload.body_text);
    check('links the attachment', file?.filename === 'shot.png' && file.contentType === 'image/png' && file.cid === 'shot@x', file);
    let download = file && await fetch(file.url);
    check('which downloads unchanged', download?.status === 200 && Buffer.from(await download.arrayBuffer()).toString('base64') === PNG);
    check('but not with a changed signature', file && (await fetch(file.url.replace(/.$/, (c) => c === '0' ? '1' : '0'))).status === 403);
    check('or without one', file && (await fetch(file.url.split('?')[0])).status === 403);
    check('and the raw email is not public', (await fetch(`${WORKER}/${hook?.payload.mime}`)).status === 403);

    console.log('\n## a large email');
    let blob = Buffer.alloc(13 * 1024 * 1024, 7);
    let large = email({to: 'support@pipe.example', type: 'multipart/mixed; boundary="B"', body: [
        '--B', 'Content-Type: text/plain', '', 'The log is attached.',
        '--B', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="big log.zip"',
        'Content-Transfer-Encoding: base64', '', blob.toString('base64').replace(/.{76}/g, '$&\r\n'), '--B--'].join('\r\n')});
    await send(large);
    hook = await delivered(large, 40);
    file = hook?.payload.attachments[0];
    check('keeps its text', hook?.payload.body_text.includes('The log is attached.'), hook?.payload.body_text);
    check('links its attachment', file?.url.includes('/xatt/') && file.contentType === 'application/zip', file);
    download = file && await fetch(file.url);
    check('which downloads unchanged', download?.status === 200 && blob.equals(Buffer.from(await download.arrayBuffer())), download?.status);

    console.log('\n## forwards');
    let forwardBody = 'Can you take this?\r\n\r\n---------- Forwarded message ---------\r\nFrom: Real Customer <real@buyer.example>\r\nDate: Mon, Jan 5, 2026\r\nSubject: Help\r\nTo: <support@shop.example>\r\n\r\nMy order is late.';
    let pass = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=shop.example; dmarc=pass header.from=shop.example';
    let trusted = email({to: 'support@pipe.example', from: 'support@shop.example', headers: [pass], subject: 'Fwd: Help A', body: forwardBody});
    let stranger = email({to: 'support@pipe.example', subject: 'Fwd: Help B', body: forwardBody});
    let spoofed = email({to: 'support@pipe.example', from: 'support@shop.example', subject: 'Fwd: Help C', body: forwardBody,
        headers: ['Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=shop.example', pass]});
    await send(trusted); await send(stranger); await send(spoofed);
    hook = await delivered(trusted);
    check('from the mailbox itself name the customer', hook?.payload.forwarded?.address === 'real@buyer.example', hook?.payload.forwarded);
    check('and keep the message', hook?.payload.body_text.includes('My order is late.'));
    hook = await delivered(stranger);
    check('from anyone else name nobody', hook && hook.payload.forwarded === null, hook?.payload.forwarded);
    hook = await delivered(spoofed);
    check('from a spoofed mailbox name nobody', hook && hook.payload.forwarded === null, hook?.payload.forwarded);

    console.log('\n## automatic mail');
    let bounce = (to) => email({to, from: 'MAILER-DAEMON@mx.example', body: 'Could not deliver.'});
    let skipped = bounce('support@pipe.example');
    let wanted = bounce('bounces@pipe.example');
    await send(skipped); await send(wanted);
    hook = await delivered(wanted);
    check('a bounce is delivered when asked for, and marked', hook?.payload.bounce !== undefined, hook?.payload.bounce);
    check('and skipped otherwise', await until(() => log.includes(': bounce')) && !hooks.some((h) => h.payload.subject === skipped.subject));
    let away = email({to: 'support@pipe.example', headers: ['Auto-Submitted: auto-replied'], body: 'I am away.'});
    await send(away);
    check('an out-of-office is flagged', (await delivered(away))?.payload.auto_reply === true);

    console.log('\n## addresses and refusals');
    let unknown = email({to: 'nobody@pipe.example', body: 'Hi'});
    await send(unknown);
    check('an unknown address is rejected', await until(() => log.includes('rejected: no mailbox for nobody@pipe.example')));
    let refused = email({to: 'REFUSE@pipe.example', body: 'Hi'});
    await send(refused);
    hook = await delivered(refused);
    check('an address matches in any case', hook);
    check('a refusal is logged with its key', await until(() => log.includes(`refused ${hook?.payload.mime}`)));

    console.log('\n## replay');
    let replay = (secret, body) => fetch(`${WORKER}/replay`, {method: 'POST', headers: {'X-Replay-Secret': secret}, body: JSON.stringify(body)});
    let again = {rawKey: hook?.payload.mime, address: 'refuse@pipe.example'};
    check('needs the secret', (await replay('wrong', again)).status === 401);
    check('needs a stored email', (await replay(REPLAY_SECRET, {...again, rawKey: 'raw/none.eml'})).status === 404);
    check('queues the email', (await replay(REPLAY_SECRET, again)).status === 200);
    check('which is delivered again', await until(() => hooks.filter((h) => h.payload.mime === again.rawKey).length === 2));

    console.log('\n## a captcha page instead of the plugin (waits for the first retry)');
    let twice = await until(() => {
        let tries = hooks.filter((h) => h.payload.subject === captcha.subject);
        return tries.length === 2 && tries;
    }, 100);
    check('is not taken for a delivery', twice);
    check('and the retry carries the same key', twice && twice[0].payload.mime === twice[1].payload.mime);
} catch (error) {
    failures++;
    console.error(error);
} finally {
    if (failures) console.log(`\n--- wrangler output ---\n${log.slice(-6000)}`);
    try { process.kill(-worker.pid, 'SIGTERM'); } catch { /* already gone */ }
    site.close();
    fs.rmSync(state, {recursive: true, force: true});
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
