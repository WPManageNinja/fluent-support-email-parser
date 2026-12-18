/**
 * DOM globals for turndown, which must be imported before it.
 *
 * turndown's Node build parses HTML with `domino`, which uses `with` statements — illegal in
 * ES modules, so it cannot ship in a Worker bundle at all. Its browser build is what the
 * bundler picks instead, and that one probes for a DOM *at module scope*: with no native
 * `DOMParser` it falls into a path that dereferences `window.ActiveXObject`, which on workerd
 * is a ReferenceError at import time — the Worker would die on cold start, before any request.
 *
 * So: linkedom's `DOMParser` (pure JS, Workers-safe) is installed as the global before
 * turndown ever evaluates, and `window` aliases `globalThis` so turndown's `root` probe finds
 * it. Side-effect imports evaluate in order, which is why `formatEmail.ts` imports this module
 * on the line above turndown — keep it that way.
 */

import {DOMParser} from 'linkedom';

let g = globalThis as any;

if (typeof g.DOMParser === 'undefined') {
    g.DOMParser = DOMParser;
}

if (typeof g.window === 'undefined') {
    g.window = g;
}

export {};
