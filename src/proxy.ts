/**
 * Proxies: the `proxy` seam's transports. `proxyVia` sends every byte through a server;
 * `proxyRedirect` sends only the lookup of a redirect, and the page reads the bytes itself.
 */
import { throwIfAborted } from './http';
import type { Proxy } from './types';

const endpointUrl = (endpoint: string, param: string, url: string) =>
  `${endpoint}${endpoint.includes('?') ? '&' : '?'}${encodeURIComponent(param)}=${encodeURIComponent(url)}`;

/**
 * A proxy that takes the upstream URL as a query parameter: `proxyVia('/api/fetch')` reads `https://x/y`
 * as `/api/fetch?url=https%3A%2F%2Fx%2Fy`. The proxy must pass `Range` on and answer with CORS headers;
 * the README says which hosts need one.
 */
export function proxyVia(endpoint: string, { param = 'url' }: { param?: string } = {}): Proxy {
  return (url, init, fetchFn) => fetchFn(endpointUrl(endpoint, param, url), init);
}

/** What a redirect-only proxy answers: the `Location` the share host redirected to. */
interface RedirectAnswer {
  location: string;
}

const isRedirectAnswer = (x: unknown): x is RedirectAnswer =>
  typeof x === 'object' && x !== null && typeof (x as RedirectAnswer).location === 'string';

/**
 * A redirect-only proxy: the page asks `endpoint?url=<share link>` for `{ "location": "<url>" }`, the
 * target the share host redirects to (Dropbox's `www.dropbox.com/...?dl=1` answers `302` with no CORS header,
 * but its target on `*.dl.dropboxusercontent.com` allows any origin), then reads that URL itself, with the
 * caller's `Range` and `signal`. No bytes pass through your server.
 *
 * The server answers any non-`2xx` for a link it refuses or cannot resolve; that answer is passed on
 * unchanged. A `2xx` without a `location`, or a `location` that is not `https:`, is a `502`.
 * The README has the server recipe (it must allow only share hosts, or it is an open redirector).
 */
export function proxyRedirect(endpoint: string, { param = 'url' }: { param?: string } = {}): Proxy {
  return async (url, init, fetchFn) => {
    const lookup = await fetchFn(endpointUrl(endpoint, param, url), {
      signal: init.signal,
      headers: { accept: 'application/json' },
    });
    if (!lookup.ok) return lookup;
    const answer: unknown = await lookup.json().catch(() => {
      throwIfAborted(init.signal); // an abort while the body is read is the caller's, not a bad answer
      return undefined;
    });
    if (!isRedirectAnswer(answer) || !answer.location.startsWith('https://')) {
      return new Response(null, { status: 502, statusText: 'The redirect proxy gave no https location' });
    }
    return fetchFn(answer.location, { ...init, credentials: 'omit' });
  };
}
