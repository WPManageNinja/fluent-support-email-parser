/**
 * `textToHtml` from mailparser by Andris Reinman (MIT), extracted.
 *
 * It turns the visible plain text into the `body_text` HTML shown in a ticket. The linkify
 * setup (full TLD list, `.onion`, `git:` alias, `ftp:` disabled, fuzzy matching, the Twitter
 * `@`-handler) decides which spans of an email become links.
 */

import {LinkifyIt} from 'linkify-it';
import tlds from 'tlds';
import he from 'he';

const linkify = new LinkifyIt();

linkify
    .tlds(tlds) // Reload with full tlds list
    .tlds('onion', true) // Add unofficial `.onion` domain
    .add('git:', 'http:' as any) // Add `git:` protocol as "alias" (string alias — runtime-supported, untyped)
    .add('ftp:', null) // Disable `ftp:` protocol
    .set({fuzzyIP: true, fuzzyLink: true, fuzzyEmail: true});

// Twitter mentions handler, from https://github.com/markdown-it/linkify-it#example-2
linkify.add('@', {
    validate(text: string, pos: number, self: any) {
        let tail = text.slice(pos);

        if (!self.re.twitter) {
            self.re.twitter = new RegExp('^([a-zA-Z0-9_]){1,15}(?!_)(?=$|' + self.re.src_ZPCc + ')');
        }
        if (self.re.twitter.test(tail)) {
            // Linkifier allows punctuation chars before prefix,
            // but we additionally disable `@` ("@@mention" is invalid)
            if (pos >= 2 && tail[pos - 2] === '@') {
                return 0;
            }
            return tail.match(self.re.twitter)![0].length;
        }
        return 0;
    },
    normalize(match: any) {
        match.url = 'https://twitter.com/' + match.url.replace(/^@/, '');
    },
});

function trimLineEnd(line: string): string {
    let end = line.length;
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
        end--;
    }
    return line.slice(0, end);
}

function textToHtml(str: any): string {
    str = (str || '').toString();
    let encoded: string;

    let linkified = false;
    try {
        if (linkify.test(str)) {
            linkified = true;
            let links = linkify.match(str) || [];
            let result: string[] = [];
            let last = 0;

            links.forEach((link: any) => {
                if (last < link.index) {
                    let textPart = he.encode(str.slice(last, link.index), {useNamedReferences: true});
                    result.push(textPart);
                }

                // mailparser 2.8.1 emitted link.text raw; v3 encodes it. Encoding is adopted
                // here — it is the correct HTML and matches current mailparser.
                result.push(`<a href="${link.url}">${he.encode(link.text, {useNamedReferences: true})}</a>`);

                last = link.lastIndex;
            });

            let textPart = he.encode(str.slice(last), {useNamedReferences: true});
            result.push(textPart);

            encoded = result.join('');
        }
    } catch (error) {
        // failed, don't linkify
        linkified = false;
    }

    if (!linkified) {
        encoded = he.encode(str, {useNamedReferences: true});
    }

    let text =
        '<p>' +
        encoded!
            .replace(/\r?\n/g, '\n')
            .trim() // normalize line endings
            .split('\n')
            .map(trimLineEnd) // not /[ \t]+$/gm, which rescans a long run of spaces from each one
            .join('\n')
            .trim() // trim empty line endings
            .replace(/\n\n+/g, '</p><p>')
            .trim() // insert <p> to multiple linebreaks
            .replace(/\n/g, '<br/>') + // insert <br> to single linebreaks
        '</p>';

    return text;
}

export {textToHtml};
