/**
 * The facade: one object over every adapter, holding the four seams (`fetch`, `proxy`, `keys`,
 * `adapters`). Resolving is pure and synchronous; inspecting, naming, listing and fetching are async
 * and go through the injected `fetch`, reaching a host that refuses other pages only through `proxy`.
 *
 * ```ts
 * const ds = createDeshare({ keys: { google: BROWSER_KEY } });
 * ds.resolve(pasted)                      // what the link is, what plays, what reads, and why not
 * await ds.list(driveFolderLink)          // the folder's files
 * audio.src = ds.playUrl(files[0])        // credentials added here, never stored in the data
 * await ds.fetchMedia(link, { accept: ['audio'] })   // the bytes, checked to be audio
 * ```
 */
import { defaultAdapters } from './adapters';
import { filenameOf, isAttachment, request, throwIfAborted } from './http';
import { familyOf, sniff, type MediaFamily, type Sniffed } from './sniff';
import type { Adapter, AsyncOptions, Context, Entry, Keys, ListOptions, Proxy, Resolved } from './types';
import { DeshareError } from './types';
import { parseHttpUrl, redact } from './urls';

export interface DeshareOptions {
  /** The transport (default `globalThis.fetch`). Tests pass recorded answers; a server passes its own. */
  fetch?: typeof fetch;
  /** Reach a host that refuses other pages (default: none, and such a read says `needs-proxy`). See `proxyVia`. */
  proxy?: Proxy;
  /** Provider credentials (`{ google }`: a browser key restricted to your site and the Drive API). */
  keys?: Keys;
  /** Providers, tried in order (default `defaultAdapters()`). Add one in front: `[myAdapter, ...defaultAdapters()]`. */
  adapters?: Adapter[];
  /** Whether this runtime enforces CORS (default: true in a page or a worker, false in Node). */
  browser?: boolean;
}

export interface FetchMediaOptions extends AsyncOptions {
  /** The families to keep (default `['audio', 'video']`); anything else is `not-media`. `'any'` keeps all but a host page. */
  accept?: MediaFamily[] | 'any';
  /** The most bytes to read (default 512 MB in a browser, 2 GiB elsewhere); more is `too-large`, checked before and while reading. */
  maxBytes?: number;
}

export interface FetchedMedia {
  blob: Blob;
  /** The file name: the response's declared one, else the link's or entry's, else the provider's. */
  name: string;
  /** The MIME type of `family`: sniffed from the bytes, or the declared one where the bytes cannot tell. */
  type: string;
  family: MediaFamily;
  size: number;
  /** The link it came from, as resolved. */
  link: Resolved;
}

/** Something deshare can act on: a pasted link, a resolved one, or a listed folder's file. */
export type Target = string | Resolved | Entry;

export interface Deshare {
  /** What `link` denotes, and how a page may play or read it. Pure: never opens a socket, never throws. */
  resolve(link: string): Resolved;
  /** `resolve`, refined with a request when the link alone cannot tell (a Drive `open?id=` link: file or folder). */
  inspect(link: Target, opts?: AsyncOptions): Promise<Resolved>;
  /** The URL a media element loads, credentials added (a Drive key); `DeshareError` when there is none without a request. */
  playUrl(target: Target): string;
  /** `playUrl`, asking the provider first when only a request can find the URL. */
  play(target: Target, opts?: AsyncOptions): Promise<string>;
  /** The file's or folder's own name, asked of the provider when the link does not carry it. */
  name(target: Target, opts?: AsyncOptions): Promise<string>;
  /** A folder's files (a Drive folder today). */
  list(link: Target, opts?: ListOptions): Promise<Entry[]>;
  /** The bytes, checked: at most `maxBytes`, not the host's own page, of an accepted family (by magic numbers). */
  fetchMedia(target: Target, opts?: FetchMediaOptions): Promise<FetchedMedia>;
}

/** Default ceilings for `fetchMedia`: the whole body is held in memory, so a page gets the lower one. */
export const DFLT_MAX_BYTES = { browser: 512 * 1024 ** 2, other: 2 * 1024 ** 3 } as const;
const SNIFF_AT = 64;

/**
 * A proxy that takes the upstream URL as a query parameter: `proxyVia('/api/fetch')` reads `https://x/y`
 * as `/api/fetch?url=https%3A%2F%2Fx%2Fy`. The proxy must pass `Range` on and answer with CORS headers;
 * the README says which hosts need one.
 */
export function proxyVia(endpoint: string, { param = 'url' }: { param?: string } = {}): Proxy {
  const sep = endpoint.includes('?') ? '&' : '?';
  return (url, init, fetchFn) => fetchFn(`${endpoint}${sep}${encodeURIComponent(param)}=${encodeURIComponent(url)}`, init);
}

/** Whether this runtime enforces CORS: a page, or a web, shared or service worker. */
function inBrowser(): boolean {
  const g = globalThis as { document?: unknown; WorkerGlobalScope?: unknown };
  return typeof g.document !== 'undefined' || typeof g.WorkerGlobalScope !== 'undefined';
}

const isEntry = (t: Target): t is Entry => typeof t === 'object' && 'path' in t && !('input' in t);

function entryLink(e: Entry): Resolved {
  return { input: e.download ?? e.play ?? '', provider: e.provider, kind: 'file', id: e.id, resourceKey: e.resourceKey, name: e.name, play: e.play, download: e.download, read: e.read, downloadEndpoint: true };
}

export function createDeshare({
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  proxy,
  keys = {},
  adapters = defaultAdapters(),
  browser = inBrowser(),
}: DeshareOptions = {}): Deshare {
  const adapterFor = (provider: string) => adapters.find((a) => a.id === provider);

  function resolve(link: string): Resolved {
    const input = typeof link === 'string' ? link.trim() : '';
    const none = (reason: string): Resolved => ({ input, provider: 'unknown', kind: 'unknown', read: 'none', downloadEndpoint: false, reason });
    const url = parseHttpUrl(input);
    if (!url) return none('This is not a web address (it should start with https://).');
    for (const a of adapters) {
      try {
        const r = a.resolve(url, { keys, input });
        if (r) return r;
      } catch {
        return { ...none(`The ${a.id} adapter could not read this link.`), provider: a.id };
      }
    }
    return none('No adapter recognises this link.');
  }

  const toLink = (t: Target): Resolved => (typeof t === 'string' ? resolve(t) : isEntry(t) ? entryLink(t) : t);

  /** Sign and read a target the way its `read` says. */
  async function read(target: Pick<Resolved, 'provider' | 'download' | 'read' | 'reason' | 'id' | 'resourceKey'>, init: RequestInit = {}): Promise<Response> {
    const { provider } = target;
    if (!target.download || target.read === 'none') throw new DeshareError('unsupported', target.reason ?? 'This link has nothing to download.', { provider });
    const signed = adapterFor(provider)?.sign?.(target.download, 'read', target, keys) ?? { url: target.download };
    const withHeaders: RequestInit = signed.headers ? { ...init, headers: { ...Object.fromEntries(new Headers(init.headers).entries()), ...signed.headers } } : init;
    const viaProxy = () => {
      if (!proxy) throw new DeshareError('needs-proxy', target.reason ?? `${redact(signed.url)} does not let other web pages read it, and no proxy is configured.`, { provider });
      throwIfAborted(init.signal);
      return request((u, i) => proxy(String(u), i ?? {}, fetchFn), signed.url, init, provider);
    };
    if (browser && target.read === 'proxy') return viaProxy();
    try {
      return await request(fetchFn, signed.url, withHeaders, provider);
    } catch (e) {
      // A CORS refusal is a network error to a page: try the proxy when there is one (never with a key).
      if (browser && proxy && !signed.headers && e instanceof DeshareError && e.code === 'network') return viaProxy();
      throw e;
    }
  }

  const ctx: Context = { fetch: fetchFn, keys, browser, read };

  async function inspect(t: Target, { signal }: AsyncOptions = {}): Promise<Resolved> {
    const r = toLink(t);
    const a = adapterFor(r.provider);
    return a?.inspect ? a.inspect(r, ctx, { signal }) : r;
  }

  function playUrl(t: Target): string {
    const r = toLink(t);
    if (!r.play) throw new DeshareError('unsupported', r.reason ?? 'This link has nothing a media element can play.', { provider: r.provider });
    return adapterFor(r.provider)?.sign?.(r.play, 'play', r, keys).url ?? r.play;
  }

  async function play(t: Target, { signal }: AsyncOptions = {}): Promise<string> {
    let r = toLink(t);
    const a = adapterFor(r.provider);
    if (!r.play && a?.inspect && r.kind === 'unknown') r = await a.inspect(r, ctx, { signal });
    if (!r.play && a?.locate) r = { ...r, ...(await a.locate(r, ctx, { signal })) };
    return playUrl(r);
  }

  async function name(t: Target, { signal }: AsyncOptions = {}): Promise<string> {
    if (typeof t === 'object' && isEntry(t) && t.name) return t.name;
    const r = toLink(t);
    const a = adapterFor(r.provider);
    if (a?.name) return a.name(r, ctx, { signal });
    if (r.name) return r.name;
    throw new DeshareError('unsupported', r.reason ?? 'This link carries no name and its provider cannot be asked for one.', { provider: r.provider });
  }

  async function list(t: Target, opts: ListOptions = {}): Promise<Entry[]> {
    const r = toLink(t);
    const a = adapterFor(r.provider);
    if (!a?.list) {
      const why = r.kind === 'archive' ? 'This folder downloads as one zip; listing it means expanding that zip, which this version does not do yet.' : r.reason ?? 'This link is not a folder this version can list.';
      throw new DeshareError('unsupported', why, { provider: r.provider });
    }
    return a.list(r, ctx, opts);
  }

  async function fetchMedia(t: Target, { accept = ['audio', 'video'], maxBytes = browser ? DFLT_MAX_BYTES.browser : DFLT_MAX_BYTES.other, signal }: FetchMediaOptions = {}): Promise<FetchedMedia> {
    if (!(Number.isFinite(maxBytes) && maxBytes > 0)) throw new DeshareError('bad-response', `maxBytes must be a positive number of bytes (got ${String(maxBytes)}).`);
    let r = toLink(t);
    const a = adapterFor(r.provider);
    if (r.kind === 'unknown' && a?.inspect) r = await a.inspect(r, ctx, { signal });
    if (!r.download && a?.locate) r = { ...r, ...(await a.locate(r, ctx, { signal })) };
    if (r.kind === 'folder' || r.kind === 'document' || r.read === 'none') throw new DeshareError('unsupported', r.reason ?? 'This link is not one file.', { provider: r.provider });
    const provider = r.provider;
    const res = await read(r, { signal });
    if (!res.ok) {
      if (a?.refusal) throw await a.refusal(res);
      const code = res.status === 404 || res.status === 410 ? 'not-found' : [401, 403, 429].includes(res.status) ? 'refused' : 'bad-response';
      throw new DeshareError(code, `${redact(r.download!)} answered ${res.status}${code === 'refused' ? ' (is it shared with anyone who has the link?)' : ''}.`, { provider, status: res.status });
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) throw new DeshareError('too-large', `The file is ${fmtBytes(declared)}; at most ${fmtBytes(maxBytes)} may be fetched.`, { provider });
    const declaredType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    const link = r;
    let verdict: { family: MediaFamily; type: string } = { family: 'unknown', type: '' };
    const check = (head: Uint8Array) => {
      verdict = decide(sniff(head), declaredType, accept);
      if (verdict.family === 'html' && (link.downloadEndpoint || (accept !== 'any' && !accept.includes('html'))) && !isAttachment(res.headers)) {
        throw new DeshareError('not-media', `${redact(link.download!)} answered with a web page, not the file (it may need signing in, or not be shared with anyone who has the link).`, { provider });
      }
      if (verdict.family === 'archive' && link.kind === 'archive' && accept !== 'any' && !accept.includes('archive')) {
        throw new DeshareError('not-media', 'This is a folder link: it downloads as a zip of the whole folder, not one media file.', { provider });
      }
      if (accept !== 'any' && !accept.includes(verdict.family)) {
        const what = verdict.family === 'unknown' ? 'not a recognised media file' : verdict.family === 'html' ? 'a web page' : `a${'aeiou'.includes(String(verdict.family)[0] ?? '') ? 'n' : ''} ${verdict.family} file`;
        throw new DeshareError('not-media', `This is ${what}, not ${accept.join(' or ')}.`, { provider });
      }
    };
    const blob = await readCapped(res, maxBytes, provider, check);
    const type = verdict.type || declaredType || 'application/octet-stream';
    let fileName = filenameOf(res.headers) || r.name || '';
    if (!fileName && a?.name && r.id) fileName = await a.name(r, ctx, { signal }).catch(() => '');
    return { blob: blob.type === type ? blob : new Blob([blob], { type }), name: cleanFilename(fileName || 'download'), type, family: verdict.family, size: blob.size, link: r };
  }

  return { resolve, inspect, playUrl, play, name, list, fetchMedia };
}

/**
 * The family and type, from the bytes first. The declared type decides only where the bytes cannot:
 * an audio-or-video container, or bytes with no known signature (those pass on the declared type
 * alone, so a host that lies about unknown bytes is believed). Text never becomes media by declaration.
 */
function decide(s: Sniffed, declaredType: string, accept: MediaFamily[] | 'any'): { family: MediaFamily; type: string } {
  const declared = familyOf(declaredType);
  if (s.container) {
    if (declared === 'audio' || declared === 'video') return { family: declared, type: declaredType };
    if (accept !== 'any' && accept.includes('audio') && !accept.includes('video')) return { family: 'audio', type: s.type.replace(/^video\//, 'audio/') };
    return { family: s.family, type: s.type };
  }
  if (s.family === 'unknown' && declared !== 'unknown' && declared !== 'text') return { family: declared, type: declaredType };
  return { family: s.family, type: s.type };
}

/** Read a body into a Blob: `check` sees the first bytes before the rest is read, and the read stops past `maxBytes`. */
async function readCapped(res: Response, maxBytes: number, provider: string, check: (head: Uint8Array) => void): Promise<Blob> {
  const type = res.headers.get('content-type') ?? '';
  if (!res.body) {
    const blob = await res.blob();
    if (blob.size > maxBytes) throw new DeshareError('too-large', `The file is more than ${fmtBytes(maxBytes)}, the most that may be fetched.`, { provider });
    check(new Uint8Array(await blob.slice(0, SNIFF_AT).arrayBuffer()));
    return blob;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  let checked = false;
  const head = () => {
    const out = new Uint8Array(Math.min(got, SNIFF_AT));
    let at = 0;
    for (const c of chunks) {
      if (at >= out.length) break;
      out.set(c.subarray(0, out.length - at), at);
      at += Math.min(c.length, out.length - at);
    }
    return out;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      if (got > maxBytes) throw new DeshareError('too-large', `The file is more than ${fmtBytes(maxBytes)}, the most that may be fetched.`, { provider });
      chunks.push(value);
      if (!checked && got >= SNIFF_AT) {
        checked = true;
        check(head()); // refuse a page or the wrong kind of file before reading the rest
      }
    }
    if (!checked) check(head());
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  return new Blob(chunks as BlobPart[], { type });
}

/** A file name safe to keep: no path, no control characters, at most 255 characters. */
function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return (clean || 'download').slice(0, 255);
}

function fmtBytes(n: number): string {
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
}
