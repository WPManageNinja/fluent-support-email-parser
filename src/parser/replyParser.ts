/**
 * A TypeScript port of `email-reply-parser` 1.4.0 by Crisp IM SARL (MIT): it splits a reply
 * from the history quoted under it.
 *
 * The npm package cannot run on Workers because it depends on `re2`, a native addon. `re2` is
 * there for safety: most of the quote-header patterns below backtrack badly, and the sender
 * controls the text. This port runs them on `re2js`, a pure-JS port of the same engine, which
 * is linear in the text whatever the pattern. Never add one as a plain `RegExp`. The patterns
 * left on `RegExp` (signatures) are linear as written; `npm test` times them on hostile input.
 *
 * As in the original, the text is reversed, split, and classified line by line from the end.
 */

import {RE2JS} from 're2js';

// RE2's `\s` is ASCII only and JavaScript's is not. Mail puts no-break spaces in these headers,
// so the JavaScript set is spelled out.
const JS_SPACE = String.raw`[\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`;

/** Compiles a pattern, written as a `RegExp` literal for readability, to the linear engine. */
function linear(regex: RegExp): RE2JS {
    let source = regex.source
        .replace(/\[\\s\\S\]/g, '(?s:.)')
        .replace(/\\s/g, JS_SPACE)
        .replace(/\\\//g, '/');

    return RE2JS.compile(source, regex.multiline ? RE2JS.MULTILINE : 0);
}

const QUOTE_HEADERS_REGEX: RE2JS[] = [
    /^-*\s*(On\s.+\s.+\n?wrote:{0,1})\s{0,1}-*$/m, // On DATE, NAME <EMAIL> wrote:
    /^-*\s*(Le\s.+\s.+\n?écrit\s?:{0,1})\s{0,1}-*$/m, // Le DATE, NAME <EMAIL> a écrit :
    /^-*\s*(El\s.+\s.+\n?escribió:{0,1})\s{0,1}-*$/m, // El DATE, NAME <EMAIL> escribió:
    /^-*\s*(Il\s.+\s.+\n?scritto:{0,1})\s{0,1}-*$/m, // Il DATE, NAME <EMAIL> ha scritto:
    /^-*\s*(Em\s.+\s.+\n?escreveu:{0,1})\s{0,1}-*$/m, // Em DATE, NAME <EMAIL> ha escreveu:
    /^\s*(Am\s.+\s)\n?\n?schrieb.+\s?(\[|<).+(\]|>):$/m, // Am DATE schrieb NAME <EMAIL>:
    /^\s*(Op\s[\s\S]+?\n?schreef[\s\S]+:)$/m, // Il DATE, schreef NAME <EMAIL>:
    /^\s*((W\sdniu|Dnia)\s[\s\S]+?(pisze|napisał(\(a\))?):)$/mu, // W dniu DATE, NAME <EMAIL> pisze|napisał:
    /^\s*(Den\s.+\s\n?skrev\s.+:)$/m, // Den DATE skrev NAME <EMAIL>:
    /^\s*(pe\s.+\s.+\n?kirjoitti:)$/m, // pe DATE NAME <EMAIL> kirjoitti:
    /^\s*(Am\s.+\sum\s.+\s\n?schrieb\s.+:)$/m, // Am DATE um TIME schrieb NAME:
    /^(在[\s\S]+写道：)$/m, // > 在 DATE, TIME, NAME 写道：
    /^(20[0-9]{2}\..+\s작성:)$/m, // DATE TIME NAME 작성:
    /^(20[0-9]{2}\/.+のメッセージ:)$/m, // DATE TIME、NAME のメッセージ:
    /^(.+\s<.+>\sschrieb:)$/m, // NAME <EMAIL> schrieb:
    /^(.+\son.*at.*wrote:)$/m, // NAME on DATE wrote:
    /^\s*(From\s?:.+\s?\n?\s*[\[|<].+[\]|>])/m, // "From: NAME <EMAIL>" variants
    /^\s*(De\s?:.+\s?\n?\s*(\[|<).+(\]|>))/m, // "De: NAME <EMAIL>" variants
    /^\s*(Van\s?:.+\s?\n?\s*(\[|<).+(\]|>))/m, // "Van: NAME <EMAIL>" variants
    /^\s*(Da\s?:.+\s?\n?\s*(\[|<).+(\]|>))/m, // "Da: NAME <EMAIL>" variants
    /^(20[0-9]{2})-([0-9]{2}).([0-9]{2}).([0-9]{2}):([0-9]{2})\n?(.*)>:$/m, // 20YY-MM-DD HH:II GMT+01:00 NAME <EMAIL>:
    /^\s*([a-z]{3,4}\.\s[\s\S]+\sskrev\s[\s\S]+:)$/m, // DATE skrev NAME <EMAIL>:
    /^([0-9]{2}).([0-9]{2}).(20[0-9]{2})(.*)(([0-9]{2}).([0-9]{2}))(.*)"( *)<(.*)>( *):$/m, // DD.MM.20YY HH:II NAME <EMAIL>
    /^[0-9]{2}:[0-9]{2}(.*)[0-9]{4}(.*)"( *)<(.*)>( *):$/, // HH:II, DATE, NAME <EMAIL>:
    /^(.*)[0-9]{4}(.*)from(.*)<(.*)>:$/,
].map(linear);

const SIGNATURE_REGEX: RegExp[] = [
    // The optional leading backslash on the separator patterns: for HTML-only mail this parser
    // runs on turndown output, and turndown escapes a line of dashes ("\---").
    /^\s*\\?-{2,4}$/, // Separator
    /^\s*\\?_{2,4}$/, // Separator
    /^-- $/, // Separator
    /^-- \s*.+$/, // Separator
    /^\\?\+{2,4}$/, // Separator
    /^={2,4}$/, // Separator
    /^________________________________$/, // Separator
    /^-{1,10}Original message-{1,10}$/,
    /^Sent from (?:\s*.+)$/, // en
    /^Get Outlook for (?:\s*.+).*/m, // en
    /^Cheers,?!?$/im, // en
    /^Thank you,?!?$/im, // en
    /^Best wishes,?!?$/im, // en
    /^\w{0,20}\s?(\sand\s)?Regards,?!?！?$/im, // en
    /^Von .+ gesendet$/, // de; not `\s*.+`, which splits a run of spaces every way there is
    /^Envoyé depuis (?:\s*.+)$/, // fr
    /^Télécharger Outlook pour (?:\s*.+).*/m, // fr
    /^Bien . vous,?!?$/im, // fr
    /^\w{0,20}\s?cordialement,?!?$/im, // fr
    /^Bonne (journ.e|soir.e)!?$/im, // fr
    /^Enviado desde (?:\s*.+)$/, // es
];

/** Drops trailing tildes. `/~*$/` does it too, but rescans a run of them from each one. */
function trimTildes(text: string): string {
    let end = text.length;
    while (end > 0 && text[end - 1] === '~') {
        end--;
    }
    return text.slice(0, end);
}

class Fragment {
    content: string;
    isHidden: boolean;
    isSignature: boolean;
    isQuoted: boolean;

    constructor(content: string, isHidden: boolean, isSignature: boolean, isQuoted: boolean) {
        this.content = content;
        this.isHidden = isHidden;
        this.isSignature = isSignature;
        this.isQuoted = isQuoted;
    }

    toString(): string {
        return this.content;
    }
}

class ParsedEmail {
    fragments: Fragment[];

    constructor(fragments: Fragment[] = []) {
        this.fragments = fragments;
    }

    getVisibleText(): string {
        return this.filterText((fragment) => !fragment.isHidden);
    }

    getQuotedText(): string {
        return this.filterText((fragment) => fragment.isQuoted);
    }

    filterText(filter: (fragment: Fragment) => boolean): string {
        return trimTildes(this.fragments.filter(filter).join('\n'));
    }
}

interface FragmentDTO {
    lines: string[];
    isHidden: boolean;
    isSignature: boolean;
    isQuoted: boolean;
}

class EmailParser {
    fragments: FragmentDTO[] = [];

    stringReverse(text: string): string {
        let s = '';
        let i = text.length;
        while (i > 0) {
            s += text.substring(i - 1, i);
            i--;
        }
        return s;
    }

    stringRTrim(text: string, mask: string): string {
        for (let i = text.length - 1; i >= 0; i--) {
            if (mask != text.charAt(i)) {
                text = text.substring(0, i + 1);
                break;
            }
        }
        return text;
    }

    stringLTrim(text: string): string {
        return text.replace(/^\s+/, '');
    }

    parse(text: string): ParsedEmail {
        text = text.replace(/\r\n/g, '\n');
        text = this.fixBrokenSignatures(text);

        let fragment: FragmentDTO | null = null;

        this.stringReverse(text).split('\n').forEach((line) => {
            line = this.stringRTrim(line, '\n');

            if (!this.isSignature(line)) {
                line = this.stringLTrim(line);
            }
            if (fragment) {
                let last = fragment.lines[fragment.lines.length - 1];
                if (this.isSignature(last)) {
                    fragment.isSignature = true;
                    this.addFragment(fragment);
                    fragment = null;
                } else if (line === '' && this.isQuoteHeader(last)) {
                    fragment.isQuoted = true;
                    this.addFragment(fragment);
                    fragment = null;
                }
            }

            let isQuoted = this.isQuote(line);

            if (fragment === null || !this.isFragmentLine(fragment, line, isQuoted)) {
                if (fragment !== null) {
                    this.addFragment(fragment);
                }

                fragment = {lines: [], isHidden: false, isSignature: false, isQuoted: isQuoted};
            }

            fragment.lines.push(line);
        });

        if (fragment !== null) {
            this.addFragment(fragment);
        }

        let email = this.createEmail(this.fragments);

        this.fragments = [];

        return email;
    }

    fixBrokenSignatures(text: string): string {
        let newText = text;

        // For any quote header found, remove newlines inside its first capture group so a header
        // wrapped across lines still matches during line classification.
        QUOTE_HEADERS_REGEX.forEach((regex) => {
            let matcher = regex.matcher(newText);
            let matchGroup = matcher.find() ? matcher.group(1) : null;
            if (matchGroup && matchGroup.includes('\n')) {
                // A replacer function, not a string: the sender writes this text, and `$`` in a
                // replacement string splices in everything before the match, once per occurrence.
                let joined = matchGroup.replace(/\n/g, ' ');
                newText = newText.replace(matchGroup, () => joined);
            }
        });

        return newText;
    }

    createEmail(fragmentDTOs: FragmentDTO[]): ParsedEmail {
        let fragments: Fragment[] = [];

        fragmentDTOs.reverse().forEach((fragment) => {
            fragments.push(new Fragment(
                this.stringReverse(fragment.lines.join('\n')).replace(/^\n/g, ''),
                fragment.isHidden,
                fragment.isSignature,
                fragment.isQuoted,
            ));
        });

        return new ParsedEmail(fragments);
    }

    isQuoteHeader(line: string): boolean {
        let text = this.stringReverse(line);

        return QUOTE_HEADERS_REGEX.some((regex) => regex.matcher(text).find());
    }

    isSignature(line: string): boolean {
        let text = this.stringReverse(line);

        return SIGNATURE_REGEX.some((regex) => regex.test(text));
    }

    isQuote(line: string): boolean {
        return line.endsWith('>');
    }

    isEmpty(fragment: FragmentDTO): boolean {
        return '' === fragment.lines.join('');
    }

    isFragmentLine(fragment: FragmentDTO, line: string, isQuoted: boolean): boolean {
        return fragment.isQuoted === isQuoted ||
            (fragment.isQuoted && (this.isQuoteHeader(line) || line === ''));
    }

    addFragment(fragment: FragmentDTO): void {
        if (fragment.isQuoted || fragment.isSignature || this.isEmpty(fragment)) {
            fragment.isHidden = true;
        }

        this.fragments.push(fragment);
    }
}

/** `new EmailReplyParser().read(text).getVisibleText()`, as one call. */
function visibleReplyText(text: string): string {
    return new EmailParser().parse(text).getVisibleText();
}

export {visibleReplyText, EmailParser, ParsedEmail};
