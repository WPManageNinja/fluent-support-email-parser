/**
 * Whether a message's forwarded-message block may name the ticket's customer.
 *
 * When an agent forwards a customer's email into the helpdesk, `forwarded` files the ticket
 * under the customer. But that block is body text, which no SPF, DKIM or DMARC covers. If
 * anyone could send one, anyone could open a ticket as any customer.
 *
 * So `forwarded` is sent only when the message is *from the mailbox's own address* (`origin`)
 * and Email Routing authenticated that address's domain. Anything else is filed under its real
 * sender, with the forwarded block left in the body.
 *
 * Only the first `Authentication-Results` header is read, and only when Email Routing wrote it.
 * Headers are prepended in transit, so every one below it could be the sender's own.
 */

/** The authserv-id Cloudflare Email Routing stamps. */
const AUTHSERV_ID = 'mx.cloudflare.net';

function domainOf(address: string): string {
    let at = address.lastIndexOf('@');
    return at === -1 ? '' : address.slice(at + 1);
}

/** `signer` is `domain` or a subdomain of it. Never the other way: a parent may be a public suffix. */
function aligned(signer: string, domain: string): boolean {
    return !!signer && !!domain && (signer === domain || signer.endsWith('.' + domain));
}

/**
 * Whether the result authenticates `domain` as the From: domain. A DMARC pass for it is enough
 * and a DMARC fail refuses. When the domain publishes no DMARC record (`dmarc=none`), an aligned
 * DKIM or SPF pass stands in for it, which is what DMARC would have checked.
 */
function authenticatesDomain(headers: any[], authservId: string, domain: string): boolean {
    let first = (headers || []).find((header: any) => header?.key === 'authentication-results');

    if (!first) {
        return false;
    }

    let clauses = String(first.value || '').split(';').map((clause) => clause.trim().toLowerCase());

    if (clauses[0] !== authservId) {
        return false;
    }

    let property = (clause: string, name: string) => (clause.match(new RegExp(`(?:^|\\s)${name}=([^\\s;]+)`)) || [])[1] || '';
    let dmarc = clauses.find((clause) => clause.startsWith('dmarc=')) || '';
    let dmarcResult = (dmarc.match(/^dmarc=([a-z]+)/) || [])[1] || 'none';

    if (dmarcResult === 'pass') {
        return property(dmarc, 'header\\.from') === domain;
    }

    if (dmarcResult !== 'none') {
        return false;
    }

    return clauses.some((clause) => {
        if (clause.startsWith('dkim=pass')) {
            return aligned(property(clause, 'header\\.d') || property(clause, 'header\\.i').replace(/^.*@/, ''), domain);
        }
        if (clause.startsWith('spf=pass')) {
            return aligned(property(clause, 'smtp\\.mailfrom').replace(/^.*@/, ''), domain);
        }
        return false;
    });
}

/**
 * `parsed` is a postal-mime parse result, `origin` the mailbox's own address. Every doubt
 * answers false, which files the ticket under the real sender.
 */
function mayNameForwardedSender(parsed: any, origin: string): boolean {
    origin = String(origin || '').trim().toLowerCase();
    let from = String(parsed?.from?.address || '').trim().toLowerCase();

    if (!origin || !domainOf(origin) || from !== origin) {
        return false;
    }

    return authenticatesDomain(parsed?.headers, AUTHSERV_ID, domainOf(origin));
}

export {mayNameForwardedSender};
