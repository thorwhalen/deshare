/**
 * URL surgery that keeps a share link's secrets intact, and the redaction that keeps them out of
 * messages. Share links carry bearer secrets in their query (Dropbox's `rlkey`) and in their path
 * (a legacy Dropbox `/s/<id>/` id is the secret), so a parameter is only ever added or replaced,
 * every other byte of the query is kept as given, and a message shows only what is known harmless.
 */

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

/** `url` with `key=value` set: replaced where present, appended otherwise; the rest of the query untouched. Never throws. */
export function setQueryParam(url: string, key: string, value: string): string {
  const hashAt = url.indexOf('#');
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : url.slice(hashAt);
  const qAt = base.indexOf('?');
  const path = qAt < 0 ? base : base.slice(0, qAt);
  const query = qAt < 0 ? '' : base.slice(qAt + 1);
  const pair = `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  let found = false;
  const out = (query ? query.split('&') : []).flatMap((p) => {
    if (safeDecode(p.split('=')[0] ?? '') !== key) return [p];
    if (found) return [];
    found = true;
    return [pair];
  });
  if (!found) out.push(pair);
  return `${path}?${out.join('&')}${hash}`;
}

/** The decoded last segment of a URL's path, when there is one. */
export function lastSegment(url: URL): string | undefined {
  const seg = url.pathname.split('/').filter(Boolean).pop();
  return seg ? safeDecode(seg) : undefined;
}

/** Query parameters whose values are known harmless; every other value is hidden in messages. */
const SHOWN_PARAMS = new Set(['dl', 'raw', 'usp', 'export', 'format', 'output', 'alt', 'supportsAllDrives']);
/** Path segments shown as they are (route words); any other segment longer than this is shortened. */
const SHOWN_SEGMENT = 8;
/** Route words longer than that, shown as they are. */
const SHOWN_ROUTES = new Set(['iclouddrive']);

/**
 * A URL safe to show in a message: the host, route words of the path (other segments cut to four
 * characters), and query values only for known harmless parameters. Never throws.
 */
export function redact(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').map((s) => (s.length > SHOWN_SEGMENT && !SHOWN_ROUTES.has(s) ? `${s.slice(0, 4)}…` : s)).join('/');
    const query = [...u.searchParams.keys()].map((k) => (SHOWN_PARAMS.has(k) ? `${k}=${u.searchParams.get(k)}` : `${k}=…`)).join('&');
    return `${u.protocol}//${u.host}${path}${query ? `?${query}` : ''}`;
  } catch {
    return '(a link that is not a valid URL)';
  }
}

/** Parse `input` as an absolute http(s) URL, or `undefined`. */
export function parseHttpUrl(input: string): URL | undefined {
  try {
    const u = new URL(input);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : undefined;
  } catch {
    return undefined;
  }
}

/** `host` is `domain` or one of its subdomains. */
export const onHost = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);
