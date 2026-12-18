/**
 * Hostile-input timing for the parser (`src/parser/formatEmail.ts`).
 *
 *   node test/hostile.mjs
 *
 * Every body below is one a sender can write, sized to the parser's cap, and each is built to
 * make a backtracking pattern rescan its own input. A linear parser does each in well under a
 * second; a quadratic one takes minutes, so the limit has a lot of room and is not a benchmark.
 * Each case runs in its own process, because a runaway regex cannot be interrupted from inside.
 *
 * Add a case when you add a regex that runs on the body.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const LIMIT_MS = 3000;
const SIZE = 256 * 1024;

let fill = (unit, size = SIZE) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

const TEXT = {
    'from-digits': () => fill('2020 from <'),
    'on': () => fill('On a '),
    'on wrote': () => fill('On a wrote'),
    'le': () => fill('Le a '),
    'am schrieb': () => fill('Am a schrieb <'),
    'op': () => fill('Op a\n'),
    'op schreef': () => fill('Op a schreef\n'),
    'dnia pisze': () => fill('Dnia a pisze\n'),
    'den skrev': () => fill('Den a skrev '),
    'chinese': () => fill('在\n'),
    'chinese header': () => fill('在 写道：x\n'),
    'pe': () => fill('pe a '),
    'name <addr>': () => fill('a <b> '),
    'on at wrote': () => fill('a on at wrote'),
    'From: spaces': () => 'From:' + fill(' '),
    'From: brackets': () => 'From: ' + fill('<'),
    'De: brackets': () => 'De: ' + fill('['),
    'abc. skrev': () => fill('abc. a skrev \n'),
    'numeric date': () => '01.01.2020' + fill('10:10" <'),
    'time and year': () => '10:10' + fill('2020" <'),
    'iso date': () => fill('2020-01-01 10:10'),
    'Von spaces': () => 'Von ' + fill(' ') + 'x',
    'tildes': () => fill('~') + 'x',
    'quote marks': () => 'x' + fill('>') + 'a',
    'inner spaces': () => 'a' + fill(' ') + 'b',
    'blank lines': () => fill('\n') + 'x',
    'dashes': () => fill('-') + 'x',
    'dash lines': () => fill('-\n') + 'x',
    'replacement tokens': () => 'On ' + fill('$`') + ' x\nwrote:',
    'ats': () => fill('a@'),
    'urls': () => fill('http://'),
    'markdown images': () => fill('!['),
    'cid references': () => fill('[cid:'),
    'ordinary prose': () => fill('Hello there, thanks for the help.\n'),
};

const HTML = {
    'nested div': () => fill('<div>a'),
    'nested list': () => fill('<ul><li>a'),
    'nested table': () => fill('<table><tr><td>'),
    'bare <': () => fill('<', 4 * 1024 * 1024),
    'br run': () => fill('<br>', 4 * 1024 * 1024),
    'entities': () => fill('&nbsp;', 4 * 1024 * 1024),
    'comments': () => fill('<!--', 4 * 1024 * 1024),
    'unclosed style': () => fill('<style>', 4 * 1024 * 1024),
    'head run': () => fill('<head>', 4 * 1024 * 1024),
    'just affordable br': () => fill('<br>', 39000 * 4),
    'just affordable text': () => fill('<b>a</b>' + fill('x', 40), 39000 / 2 * 48),
    'spaces': () => '<p>a' + fill(' ', 1000000) + 'b</p>',
};

if (process.argv[2] === 'case') {
    let [, , , bundle, kind, name] = process.argv;
    let {formatEmailData} = await import(pathToFileURL(bundle).href);
    let body = (kind === 'html' ? HTML : TEXT)[name]();
    let email = {subject: kind === 'forward' ? 'Fwd: x' : 'x', headers: [], [kind === 'html' ? 'html' : 'text']: body};

    let started = performance.now();
    formatEmailData(email, true);
    console.log(Math.round(performance.now() - started));
} else {
    let buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostile-'));
    let bundle = path.join(buildDir, 'formatEmail.mjs');
    let failures = 0;

    try {
        buildSync({
            entryPoints: [path.join(ROOT, 'src/parser/formatEmail.ts')],
            bundle: true, format: 'esm', platform: 'browser', outfile: bundle, logLevel: 'error',
        });

        for (let [kind, cases] of [['text', TEXT], ['forward', TEXT], ['html', HTML]]) {
            console.log(`\n## ${kind}`);
            for (let name of Object.keys(cases)) {
                let run = spawnSync(process.execPath, [SELF, 'case', bundle, kind, name], {encoding: 'utf8', timeout: LIMIT_MS + 2000});
                let ms = Number(run.stdout.trim() || NaN);
                let ok = ms <= LIMIT_MS;
                failures += ok ? 0 : 1;
                console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name} — ${Number.isNaN(ms) ? (run.error ? 'timed out' : run.stderr.trim().split('\n').slice(0, 6).join(' ')) : ms + 'ms'}`);
            }
        }
    } finally {
        fs.rmSync(buildDir, {recursive: true, force: true});
    }

    console.log(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
}
