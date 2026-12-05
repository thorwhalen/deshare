/**
 * Any http(s) address that is nobody's share link: it passes through as itself. Whether its host
 * lets other pages read it (CORS) is only known by trying, so `read` is `direct`, and the facade
 * falls back to the proxy, when one is configured, on a refusal. Registered last.
 *
 * What the address *is* is known only from its content, so `inspect` and `list` read it (through
 * `ctx.read`, so a page uses the proxy when the host refuses CORS, which most feeds do): an RSS or Atom
 * feed becomes `kind: 'feed'` whose enclosures `list` yields as entries; an oEmbed answer (or a page
 * that advertises one) becomes `kind: 'embed'` with `Resolved.embed`, or a plain file for a `photo`.
 * An address that is none of these comes back unchanged. At most `PAGE_BYTES` of text are read, and
 * a body whose type says it is a file (audio, video, image, zip) is never read at all.
 */
import type { Adapter, AsyncOptions, Context, Entry, ListOptions, Resolved } from '../types';
import { DeshareError } from '../types';
import { discoverLinks, enclosureName, parseFeed, parseOembed, type Feed } from '../feed';
import { sniff } from '../sniff';
import { lastSegment, redact } from '../urls';

/** The most text of a page, feed or oEmbed answer that is read (2 MiB). */
const PAGE_BYTES = 2 * 1024 ** 2;
/** Content types worth reading as text; anything else (media, zip) is a file, not a page. A missing or generic type is read only if the bytes look like markup or JSON. */
const READABLE = /^(text\/|application\/(xml|json|rss\+xml|atom\+xml|xhtml\+xml|[\w.+-]*\+(xml|json)))/i;
const GENERIC = /^(application\/octet-stream|binary\/octet-stream)?$/i;
/** File extensions that name a media file: such an address is never fetched just to see whether it is a feed. */
const MEDIA_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|weba|mp4|m4v|mov|webm|mkv|avi|jpe?g|png|gif|webp|avif|zip|pdf)$/i;

function resolveHttp(url: URL, { input }: { input: string }): Resolved {
  return { input, provider: 'http', kind: 'file', name: lastSegment(url), play: url.href, download: url.href, read: 'direct', downloadEndpoint: false };
}

interface Page {
  text: string;
  type: string;
}

const looksLikeMarkup = (text: string): boolean => /^\s*[<{]/.test(text.replace(/^\uFEFF/, ''));

/** Read the target as text (up to `PAGE_BYTES`), or `undefined` when its type or its first bytes say it is a file. The body is cancelled in that case. */
async function readPage(target: Pick<Resolved, 'provider' | 'download' | 'read' | 'reason' | 'id' | 'resourceKey'>, ctx: Context, signal?: AbortSignal): Promise<Page | undefined> {
  const res = await ctx.read(target, { signal, headers: { accept: 'application/rss+xml, application/atom+xml, application/json, text/html;q=0.9, */*;q=0.1' } });
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const shown = redact(target.download!);
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new DeshareError(res.status === 404 || res.status === 410 ? 'not-found' : [401, 403, 429].includes(res.status) ? 'refused' : 'bad-response', `${shown} answered ${res.status}.`, { provider: 'http', status: res.status });
  }
  const generic = GENERIC.test(type);
  if (!generic && !READABLE.test(type)) { await res.body?.cancel().catch(() => undefined); return undefined; }
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let got = 0;
  let first = true;
  const give = async (value: Uint8Array): Promise<boolean> => {
    if (first) {
      first = false;
      // a media file mislabelled as text, or served with no type, is recognised by its bytes and never read on
      const family = sniff(value.subarray(0, 64)).family;
      if (family !== 'unknown' && family !== 'text' && family !== 'html') return false;
      if (generic && !looksLikeMarkup(decoder.decode(value.subarray(0, 64)))) return false;
    }
    got += value.byteLength;
    text += decoder.decode(value, { stream: true });
    return got < PAGE_BYTES;
  };
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const more = await give(value);
      if (!more) { await reader.cancel().catch(() => undefined); if (first || got === 0) return undefined; break; }
    }
  } else await give(new Uint8Array(await res.arrayBuffer()));
  return { text, type };
}

const asTarget = (url: string, from: Resolved) => ({ provider: 'http', download: url, read: from.read });

/** A feed at `link`, directly or through the page's `<link rel="alternate">`; `undefined` when it is neither. */
async function findFeed(link: Resolved, ctx: Context, signal?: AbortSignal): Promise<{ feed: Feed; url: string } | undefined> {
  const page = await readPage(link, ctx, signal);
  if (!page) return undefined;
  const direct = parseFeed(page.text, link.download);
  if (direct) return { feed: direct, url: link.download! };
  if (!/html/i.test(page.type) && !/<html[\s>]|<!doctype html/i.test(page.text.slice(0, 1024))) return undefined;
  const feedUrl = sameScheme(discoverLinks(page.text, link.download!).feeds, link.download!)[0];
  if (!feedUrl) return undefined;
  const next = await readPage(asTarget(feedUrl, link) as Resolved, ctx, signal).catch(() => undefined);
  const feed = next && parseFeed(next.text, feedUrl);
  return feed ? { feed, url: feedUrl } : undefined;
}

/** Discovered links that do not leave https for plain http. */
const sameScheme = (urls: string[], from: string): string[] => urls.filter((u) => !(from.startsWith('https:') && u.startsWith('http:')));

/**
 * What the address is, from its content. An address that cannot be read (offline, a host that refuses
 * pages, an error answer) or is none of the known shapes comes back unchanged: `inspect` never makes a
 * plain link worse than it was.
 */
async function httpInspect(link: Resolved, ctx: Context, { signal }: AsyncOptions): Promise<Resolved> {
  if (!link.download || MEDIA_EXT.test(new URL(link.download).pathname)) return link;
  try {
    return (await refine(link, ctx, signal)) ?? link;
  } catch (e) {
    if (signal?.aborted) throw e;
    return link;
  }
}

async function refine(link: Resolved, ctx: Context, signal?: AbortSignal): Promise<Resolved | undefined> {
  const page = await readPage(link, ctx, signal);
  if (!page) return undefined;
  const base = link.download!;
  const feed = parseFeed(page.text, base);
  if (feed) return { ...link, kind: 'feed', name: feed.title ?? link.name, play: undefined, reason: `A feed of ${feed.items.length} item${feed.items.length === 1 ? '' : 's'}: list it for the files it carries.` };
  let json: unknown;
  if (/json/i.test(page.type) || /^\s*\{/.test(page.text)) {
    try { json = JSON.parse(page.text); } catch { /* not JSON after all */ }
  } else if (/html/i.test(page.type) || /<html[\s>]|<!doctype html/i.test(page.text.slice(0, 1024))) {
    const found = discoverLinks(page.text, base);
    const oembed = sameScheme(found.oembed, base)[0];
    if (oembed) {
      // a failing endpoint must not hide a feed the page also advertises
      const answer = await readPage(asTarget(oembed, link) as Resolved, ctx, signal).catch(() => undefined);
      if (answer) { try { json = JSON.parse(answer.text); } catch { /* ignore */ } }
    }
    const feedUrl = sameScheme(found.feeds, base)[0];
    if (json === undefined && feedUrl) return { ...link, kind: 'feed', download: feedUrl, play: undefined, reason: 'This page advertises a feed: list it for the files it carries.' };
  }
  const embed = json === undefined ? undefined : parseOembed(json, base);
  if (!embed) return undefined;
  if (embed.type === 'photo' && embed.url) return { ...link, kind: 'file', name: embed.title ?? link.name, play: embed.url, download: embed.url, embed };
  return { ...link, kind: 'embed', name: embed.title ?? link.name, play: undefined, download: undefined, read: 'none', embed, reason: 'An embeddable player, not a file: show `embed.iframeSrc` in a sandboxed iframe (never inject `embed.html`).' };
}

async function httpList(link: Resolved, ctx: Context, { signal }: ListOptions): Promise<Entry[]> {
  const unsupported = () => new DeshareError('unsupported', link.reason ?? 'This address is not a folder or a feed this version can list.', { provider: 'http' });
  if (!link.download || MEDIA_EXT.test(new URL(link.download).pathname)) throw unsupported();
  const found = await findFeed(link, ctx, signal);
  if (!found) throw unsupported();
  const entries: Entry[] = [];
  const taken = new Set<string>();
  for (const item of found.feed.items) {
    for (const e of item.enclosures) {
      const base = enclosureName(e, item.title);
      let name = base;
      if (taken.has(name)) name = `${(item.published ?? '').slice(0, 10) || 'item'}-${base}`;
      for (let n = 2; taken.has(name); n++) name = `${n}-${base}`;
      taken.add(name);
      entries.push({ provider: 'http', path: name, name, size: e.length, modified: item.published, type: e.type, play: e.url, download: e.url, read: 'direct' });
    }
  }
  return entries;
}

/** A plain URL's name: its last path segment, else its host (no request: `fetchMedia` reads the declared name). */
export const http: Adapter = {
  id: 'http',
  resolve: resolveHttp,
  inspect: httpInspect,
  list: httpList,
  async name(link) {
    return link.name ?? new URL(link.download ?? link.input).hostname;
  },
};
