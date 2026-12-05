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
import { lastSegment, redact } from '../urls';

/** The most text of a page, feed or oEmbed answer that is read (2 MiB). */
const PAGE_BYTES = 2 * 1024 ** 2;
/** Content types worth reading as text; anything else (media, zip, octet-stream) is a file, not a page. */
const READABLE = /^(text\/|application\/(xml|json|rss\+xml|atom\+xml|xhtml\+xml|[\w.+-]*\+(xml|json)))/i;

function resolveHttp(url: URL, { input }: { input: string }): Resolved {
  return { input, provider: 'http', kind: 'file', name: lastSegment(url), play: url.href, download: url.href, read: 'direct', downloadEndpoint: false };
}

interface Page {
  text: string;
  type: string;
  url: string;
}

/** Read the target as text (up to `PAGE_BYTES`), or `undefined` when its type says it is a file. */
async function readPage(target: { download?: string } & Pick<Resolved, 'provider' | 'read' | 'reason' | 'id' | 'resourceKey'>, ctx: Context, signal?: AbortSignal): Promise<Page | undefined> {
  const res = await ctx.read(target, { signal, headers: { accept: 'application/rss+xml, application/atom+xml, application/json, text/html;q=0.9, */*;q=0.1' } });
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const shown = redact(target.download!);
  if (!res.ok) throw new DeshareError(res.status === 404 || res.status === 410 ? 'not-found' : [401, 403, 429].includes(res.status) ? 'refused' : 'bad-response', `${shown} answered ${res.status}.`, { provider: 'http', status: res.status });
  if (type && !READABLE.test(type)) { await res.body?.cancel().catch(() => undefined); return undefined; }
  const reader = res.body?.getReader();
  let text = '';
  if (reader) {
    const decoder = new TextDecoder();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (got >= PAGE_BYTES) { await reader.cancel().catch(() => undefined); break; }
    }
  } else text = (await res.text()).slice(0, PAGE_BYTES);
  return { text, type, url: res.url || target.download! };
}

const asTarget = (url: string, from: Resolved) => ({ provider: 'http', download: url, read: from.read });

/** A feed at `link`, directly or through the page's `<link rel="alternate">`; `undefined` when it is neither. */
async function findFeed(link: Resolved, ctx: Context, signal?: AbortSignal): Promise<{ feed: Feed; url: string } | undefined> {
  const page = await readPage(link, ctx, signal);
  if (!page) return undefined;
  const direct = parseFeed(page.text, page.url);
  if (direct) return { feed: direct, url: page.url };
  if (!/html/i.test(page.type) && !/<html[\s>]|<!doctype html/i.test(page.text.slice(0, 1024))) return undefined;
  const [feedUrl] = discoverLinks(page.text, page.url).feeds;
  if (!feedUrl) return undefined;
  const next = await readPage(asTarget(feedUrl, link) as Resolved, ctx, signal);
  const feed = next && parseFeed(next.text, next.url);
  return feed ? { feed, url: next!.url } : undefined;
}

async function httpInspect(link: Resolved, ctx: Context, { signal }: AsyncOptions): Promise<Resolved> {
  if (!link.download) return link;
  const page = await readPage(link, ctx, signal);
  if (!page) return link;
  const feed = parseFeed(page.text, page.url);
  if (feed) return { ...link, kind: 'feed', name: feed.title ?? link.name, play: undefined, reason: `A feed of ${feed.items.length} item${feed.items.length === 1 ? '' : 's'}: list it for the files it carries.` };
  let json: unknown;
  if (/json/i.test(page.type)) { try { json = JSON.parse(page.text); } catch { /* not JSON after all */ } }
  else if (/html/i.test(page.type) || /<html[\s>]|<!doctype html/i.test(page.text.slice(0, 1024))) {
    const found = discoverLinks(page.text, page.url);
    if (found.oembed[0]) {
      const answer = await readPage(asTarget(found.oembed[0], link) as Resolved, ctx, signal);
      if (answer) { try { json = JSON.parse(answer.text); } catch { /* ignore */ } }
    }
    if (json === undefined && found.feeds[0]) return { ...link, kind: 'feed', reason: 'This page advertises a feed: list it for the files it carries.' };
  }
  const embed = json === undefined ? undefined : parseOembed(json, page.url);
  if (!embed) return link;
  if (embed.type === 'photo' && embed.url) return { ...link, kind: 'file', name: embed.title ?? link.name, play: embed.url, download: embed.url, embed };
  return { ...link, kind: 'embed', name: embed.title ?? link.name, play: undefined, download: undefined, read: 'none', embed, reason: 'An embeddable player, not a file: show `embed.iframeSrc` in a sandboxed iframe (never inject `embed.html`).' };
}

async function httpList(link: Resolved, ctx: Context, { signal }: ListOptions): Promise<Entry[]> {
  const found = link.download ? await findFeed(link, ctx, signal) : undefined;
  if (!found) throw new DeshareError('unsupported', link.reason ?? 'This address is not a folder or a feed this version can list.', { provider: 'http' });
  const entries: Entry[] = [];
  const taken = new Set<string>();
  for (const item of found.feed.items) {
    for (const e of item.enclosures) {
      let name = enclosureName(e, item.title);
      if (taken.has(name)) name = `${(item.published ?? '').slice(0, 10) || 'item'}-${name}`;
      for (let n = 2; taken.has(name); n++) name = `${n}-${name}`;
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
