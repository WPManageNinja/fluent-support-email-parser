/**
 * Plain text out of HTML that turndown cannot be trusted with.
 *
 * turndown walks the DOM recursively and rebuilds its output string at every node, so HTML a
 * few thousand levels deep overflows the stack and dense markup costs quadratic time. Neither
 * shape is real mail, but the sender picks it. Past `turndownIsAffordable`, or when turndown
 * throws, this reads the text in one forward pass. It loses links and formatting, never the
 * words.
 */

import he from 'he';

/** Real newsletters run to a few hundred KB and well under half this many tags and entities. */
const MAX_TURNDOWN_CHARS = 1024 * 1024;
const MAX_TURNDOWN_NODES = 40000;

const HIDDEN_ELEMENTS = new Set(['style', 'script', 'title', 'head', 'template']);
const BLOCK_ELEMENTS = new Set([
    'address', 'article', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
    'h5', 'h6', 'header', 'hr', 'li', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul',
]);

function turndownIsAffordable(html: string): boolean {
    if (html.length > MAX_TURNDOWN_CHARS) {
        return false;
    }

    // Each tag and each entity becomes at least one node.
    let nodes = 0;
    for (let i = 0; i < html.length; i++) {
        let code = html.charCodeAt(i);
        if ((code === 60 /* < */ || code === 38 /* & */) && ++nodes > MAX_TURNDOWN_NODES) {
            return false;
        }
    }

    return true;
}

/** One pass, every search starting where the last one ended. `maxChars` bounds the output. */
function stripHtml(html: string, maxChars: number): string {
    let lower = html.toLowerCase();
    // Lower-casing can change a string's length (`İ`), and the two must share offsets.
    if (lower.length !== html.length) {
        lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
    }

    let parts: string[] = [];
    let length = 0;
    let push = (text: string) => {
        parts.push(text);
        length += text.length;
    };
    let pos = 0;
    let unclosed = new Set<string>();

    while (pos < html.length && length < maxChars) {
        let open = html.indexOf('<', pos);
        if (open === -1) {
            push(html.slice(pos));
            break;
        }
        push(html.slice(pos, open));

        if (lower.startsWith('<!--', open)) {
            let end = html.indexOf('-->', open + 4);
            if (end === -1) {
                break;
            }
            pos = end + 3;
            continue;
        }

        if (!/[a-z\/!?]/.test(lower[open + 1] ?? '')) {
            push('&lt;'); // a bare `<` is text
            pos = open + 1;
            continue;
        }

        let close = html.indexOf('>', open + 1);
        if (close === -1) {
            break;
        }
        pos = close + 1;

        let name = (lower.slice(open + 1, open + 20).match(/^\/?([a-z][a-z0-9]*)/) || [])[1] || '';
        if (lower[open + 1] !== '/' && HIDDEN_ELEMENTS.has(name)) {
            // Once a closing tag is missing it stays missing; searching again from each opener
            // would read the rest of the message every time.
            let end = unclosed.has(name) ? -1 : lower.indexOf('</' + name, pos);
            if (end !== -1) {
                pos = end;
            } else if (name === 'style' || name === 'script') {
                break; // swallows the rest, as in a browser
            } else {
                unclosed.add(name);
            }
        } else if (BLOCK_ELEMENTS.has(name)) {
            push('\n');
        }
    }

    return he.decode(parts.join(''))
        .slice(0, maxChars)
        .replace(/[ \t\u00A0]+/g, ' ')
        .replace(/ ?\n[ \n]*/g, '\n')
        .trim();
}

export {turndownIsAffordable, stripHtml};
