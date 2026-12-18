# Fluent Support Email Parser

Host your own email piping for [Fluent Support](https://fluentsupport.com). This Cloudflare Worker receives your support email, parses it, and sends it to your WordPress site, where it becomes a ticket or a reply.

You do not need this if you use the email piping included with Fluent Support Pro. Use it when you want incoming email to pass only through your own accounts.

## How it works

1. Cloudflare Email Routing receives an email and hands it to the Worker.
2. The Worker stores the raw email in R2 and puts it in a queue.
3. The queue parses it: it removes quoted history, stores attachments, and detects bounces and auto-replies.
4. The Worker sends the result to your inbox's webhook URL. If your site is down, it retries for about two days.

## Requirements

- Fluent Support Pro **2.4.0 or later**. Older versions do not recognise a retried email and can create duplicate tickets.
- A domain on Cloudflare. A subdomain such as `pipe.example.com` works, and leaves the email on your main domain alone.
- The Workers Paid plan. Parsing needs more CPU time than the free plan allows.
- Node.js 20 or later.

## Setup

### 1. Prepare WordPress

Add this to `wp-config.php`:

```php
define('FLUENTSUPPORT_ENABLE_CUSTOM_PIPE', true);
```

Then create an inbox of type **Email** in Fluent Support, open its email piping settings, and copy the webhook URL. Keep it private: anyone who has it can create tickets.

### 2. Create the Cloudflare resources

```bash
git clone https://github.com/WPManageNinja/fluent-support-email-parser.git
cd fluent-support-email-parser
npm install
npx wrangler login
npx wrangler r2 bucket create fluent-support-mail
npx wrangler queues create fluent-support-mail
```

Delete stored email after 30 days. Without this rule it is kept forever:

```bash
npx wrangler r2 bucket lifecycle add fluent-support-mail expire-mail --expire-days 30 -y
```

### 3. Deploy

```bash
npm run deploy
```

The command prints the Worker's URL. Put it in `wrangler.jsonc` as `PUBLIC_URL`, then run `npm run deploy` again. Your site downloads attachments from this URL.

### 4. Add your mailboxes

Copy `mailboxes.example.json` to `mailboxes.json` and fill it in:

| Field | Value |
| --- | --- |
| `address` | The address that receives email for the Worker, such as `support@pipe.example.com` |
| `webhook` | The webhook URL from step 1 |
| `origin` | The address your customers write to. It must be the email of the Fluent Support inbox |
| `bounces` | Optional. `true` sends delivery failures too, and Fluent Support matches them to the ticket they belong to |

Add one entry per inbox. Then save the list and a signing key as secrets:

```bash
npx wrangler secret put MAILBOXES < mailboxes.json
openssl rand -hex 32 | npx wrangler secret put SIGNING_SECRET
```

Run the first command again whenever you change the list.

### 5. Route the email

1. In the Cloudflare dashboard, open your domain and turn on **Email Routing**. To use a subdomain, add it in the Email Routing settings.
2. Create a custom address for each `address` in your list, with the action **Send to a Worker**, and pick `fluent-support-email-parser`.
3. At your email provider, forward your support address to that address. Some providers send a confirmation email first. It arrives as a ticket.

Send a test email to your support address. `npx wrangler tail` shows what happens to it.

## Forwarding from Google Workspace and Microsoft 365

Cloudflare rejects email that fails the original sender's SPF or DMARC checks, and this Worker cannot override that. Forwarding causes such failures when the forwarding server keeps the original sender on the envelope. This is common with Google Workspace admin **routing rules** and with Microsoft 365.

The sender gets a bounce and the Worker never sees the email. Check the Activity Log in Email Routing if some emails do not arrive. These usually work:

- In Google Workspace, use the forwarding setting inside the Gmail account, not an admin routing rule.
- Have customers write directly to an address on a domain that uses Email Routing.

## Troubleshooting

| Log message | Meaning |
| --- | --- |
| `rejected: no mailbox for …` | The address is not in `MAILBOXES` |
| `attempt N failed …` | Your site did not accept the email. It will be retried. If the detail shows an HTML page, a firewall or captcha is blocking the Worker: allow requests to `/wp-json/fluent-support/v2/mail-piping/*` |
| `refused …` | Fluent Support rejected the email and it is not retried. Check the webhook URL and its token |
| `gave up on …` | Every retry failed |

To send a stored email again, first set a secret:

```bash
openssl rand -hex 32 | tee /dev/stderr | npx wrangler secret put REPLAY_SECRET
```

Then use the `raw/…` key from the log:

```bash
curl -X POST https://YOUR-WORKER-URL/replay \
  -H "X-Replay-Secret: YOUR_SECRET" \
  -d '{"rawKey": "raw/2026/01/31/abc.eml", "address": "support@pipe.example.com"}'
```

## Forwarded emails

When you forward a customer's email from your own support address, the ticket can be filed under the customer. The Worker allows this only when the email comes from `origin` and passes authentication. Otherwise anyone could open a ticket in someone else's name. It works for forwards from Gmail and Thunderbird. Forwards from Outlook and Apple Mail are filed under your own address, with the full message in the ticket.

## Development

```bash
npm run check   # types and a dry-run build
npm test        # hostile input timing, then real emails through a local Worker
```

## The old AWS Lambda version

It is in the [`legacy-lambda`](https://github.com/WPManageNinja/fluent-support-email-parser/tree/legacy-lambda) branch and is no longer maintained. To move from it, follow the setup above: the webhook URL stays the same, and `mailboxes.json` replaces `mappers.js`.

## License

[MIT](LICENSE). Credits for ported code are in [NOTICE](NOTICE).
