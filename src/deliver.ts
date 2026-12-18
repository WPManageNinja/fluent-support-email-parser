/**
 * The webhook POST, and what its answer means.
 *
 * - `delivered`: a 2xx with a JSON body. The plugin always answers JSON; a 2xx with HTML is a
 *   firewall or captcha page in front of WordPress, and the email never reached the plugin.
 * - `refused`: the plugin itself said no (a 4xx with a JSON body), for example a wrong token.
 *   Sending the same thing again would get the same answer.
 * - `retry`: everything else. The site is down, slow, blocked, or the plugin is deactivated.
 */

const TIMEOUT_MS = 50000;

export interface Outcome {
    result: 'delivered' | 'refused' | 'retry';
    detail: string;
}

export async function deliver(webhook: string, payload: unknown): Promise<Outcome> {
    let response: Response;
    let text: string;

    try {
        response = await fetch(webhook, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                // Security plugins block POST requests that carry no User-Agent.
                'User-Agent': 'FluentSupport-EmailPiping/2.0 (self-hosted)',
            },
            // The plugin expects the payload as a JSON string inside the JSON body.
            body: JSON.stringify({payload: JSON.stringify(payload)}),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        text = await response.text();
    } catch (error) {
        return {result: 'retry', detail: String(error)};
    }

    let data: any = null;
    let isJson = true; // `false` is a valid answer: the plugin skipped a repeated email
    try {
        data = JSON.parse(text);
    } catch {
        isJson = false;
    }

    let detail = `HTTP ${response.status}: ${text.slice(0, 300)}`;

    if (response.ok) {
        return {result: isJson ? 'delivered' : 'retry', detail};
    }

    let temporary = response.status >= 500 || response.status === 408 || response.status === 429
        || data?.code === 'rest_no_route'; // WordPress is up, the plugin is not active

    return {result: isJson && !temporary ? 'refused' : 'retry', detail};
}
