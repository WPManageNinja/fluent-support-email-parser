/**
 * The mailbox list: which address delivers to which Fluent Support inbox.
 *
 * It comes from the `MAILBOXES` secret, a JSON array. It is a secret because each webhook URL
 * carries its inbox's token.
 */

export interface Env {
    MAIL_BUCKET: R2Bucket;
    EMAIL_QUEUE: Queue<QueuedMail>;
    PUBLIC_URL: string;
    MAILBOXES?: string;
    SIGNING_SECRET?: string;
    REPLAY_SECRET?: string;
}

export interface QueuedMail {
    rawKey: string;
    address: string;
}

export interface Mailbox {
    /** The address Cloudflare Email Routing hands to this Worker. */
    address: string;
    /** The webhook URL Fluent Support shows for the inbox. */
    webhook: string;
    /** The inbox's own address, the one your customers write to. */
    origin: string;
    /** Deliver bounces (mailer-daemon mail) too. Needs a Fluent Support Pro that handles them. */
    bounces: boolean;
}

/**
 * Throws on a missing or broken list instead of treating it as empty. In `email()` that makes
 * the sending server keep the message and try again later; an empty list would bounce it.
 */
export function readMailboxes(env: Env): Mailbox[] {
    let list: any;

    try {
        list = JSON.parse(env.MAILBOXES || '');
    } catch {
        throw new Error('The MAILBOXES secret is missing or is not valid JSON');
    }

    if (!Array.isArray(list) || !list.length) {
        throw new Error('The MAILBOXES secret must be a JSON array with at least one mailbox');
    }

    return list.map((item, index) => {
        let address = String(item?.address ?? '').trim().toLowerCase();
        let webhook = String(item?.webhook ?? '').trim();

        if (!address.includes('@') || !/^https?:\/\//.test(webhook)) {
            throw new Error(`MAILBOXES entry ${index + 1} needs an "address" and a "webhook" URL`);
        }

        return {
            address,
            webhook,
            origin: String(item.origin ?? '').trim().toLowerCase(),
            bounces: item.bounces === true,
        };
    });
}

export function findMailbox(env: Env, address: string): Mailbox | undefined {
    let wanted = address.trim().toLowerCase();

    return readMailboxes(env).find((mailbox) => mailbox.address === wanted);
}
