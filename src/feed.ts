/**
 * Reading what a plain address turns out to be, from its content: an RSS or Atom feed (its enclosures are
 * files), an oEmbed answer (a title, a thumbnail, an embeddable player), or an HTML page that points at
 * either (`<link rel="alternate">`, oEmbed discovery). Pure functions over text: no socket, no DOM, so the
 * same code runs in a page, a worker and Node (there is no `DOMParser` in Node).
 *
 * The XML reader is a small tolerant scanner, not a validating parser: feeds in the wild are often
 * slightly broken, and only a few elements matter. It never throws and never evaluates anything.
 */

/** One file a feed item carries. */
export interface Enclosure {
  url: string;
  type?: string;
  length?: number;
}

export interface FeedItem {
  title?: string;
  /** The item's page (`<link>`). */
  link?: string;
  /** ISO 8601, when the feed's date parses. */
  published?: string;
  enclosures: Enclosure[];
}

export interface Feed {
  title?: string;
  items: FeedItem[];
}

/** An oEmbed answer, reduced to what a page uses. `html` is untrusted markup: show `iframeSrc` in a sandboxed iframe, never inject `html`. */
export interface Embed {
  /** `video`, `photo`, `rich` or `link` (the oEmbed `type`). */
  type: string;
  title?: string;
  author?: string;
  providerName?: string;
  thumbnail?: string;
  /** A `photo`'s image URL. */
  url?: string;
  html?: string;
  /** The `src` of the first `<iframe>` in `html`, an http(s) URL. */
  iframeSrc?: string;
  width?: number;
  height?: number;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decode CDATA and the XML entities (named and numeric); anything else is left as written. */
function text(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  if (cdata) return cdata[1]!.trim();
  return raw
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(code); } catch { return m; }
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .trim();
}

/** The attributes of a tag's opening text (`url="…" type='…'`), names lower-cased. */
function attrs(open: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of open.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!.toLowerCase()] = text(m[2] ?? m[3] ?? '');
  return out;
}

/** The opening tags `<name …>` (self-closing or not) of a block, as attribute maps. `name` may carry a namespace prefix. */
function tags(block: string, name: string): Record<string, string>[] {
  const re = new RegExp(`<${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s[^>]*)?/?>`, 'gi');
  return [...block.matchAll(re)].map((m) => attrs(m[1] ?? ''));
}

/** The text of the first `<name>…</name>` in a block, or `undefined`. */
function inner(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m ? text(m[1]!) : undefined;
}

const isoDate = (s?: string): string | undefined => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

const httpUrl = (s: string | undefined, base?: string): string | undefined => {
  if (!s) return undefined;
  try {
    const u = new URL(s, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
};

/** An RSS 2.0 or Atom feed, or `undefined` when the text is not one. `base` resolves relative URLs. */
export function parseFeed(body: string, base?: string): Feed | undefined {
  const head = body.slice(0, 2048);
  const rss = /<rss[\s>]|<rdf:RDF[\s>]/i.test(head) || /<channel[\s>]/i.test(body.slice(0, 8192));
  const atom = /<feed[\s>]/i.test(head);
  if (!rss && !atom) return undefined;
  const itemTag = rss ? 'item' : 'entry';
  const blocks = [...body.matchAll(new RegExp(`<${itemTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${itemTag}>`, 'gi'))];
  const firstItem = blocks[0]?.index ?? body.length;
  const items: FeedItem[] = blocks.map((m) => {
    const b = m[1]!;
    const found: Enclosure[] = [];
    const add = (a: Record<string, string>, urlKey: string) => {
      const url = httpUrl(a[urlKey], base);
      if (url && !found.some((e) => e.url === url)) found.push({ url, type: a.type || undefined, length: a.length && Number(a.length) > 0 ? Number(a.length) : undefined });
    };
    if (rss) {
      for (const a of tags(b, 'enclosure')) add(a, 'url');
      for (const a of tags(b, 'media:content')) add(a, 'url');
    } else {
      for (const a of tags(b, 'link')) if ((a.rel ?? '').toLowerCase() === 'enclosure') add(a, 'href');
    }
    const link = rss ? inner(b, 'link') : tags(b, 'link').find((a) => !a.rel || a.rel === 'alternate')?.href;
    return { title: inner(b, 'title'), link: httpUrl(link, base), published: isoDate(inner(b, rss ? 'pubDate' : 'published') ?? inner(b, 'updated') ?? inner(b, 'dc:date')), enclosures: found };
  });
  return { title: inner(body.slice(0, firstItem), 'title'), items };
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 ? v : typeof v === 'string' && Number(v) > 0 ? Number(v) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** An oEmbed JSON answer (version 1.0), or `undefined` when the value is not one. */
export function parseOembed(json: unknown, base?: string): Embed | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const o = json as Record<string, unknown>;
  const type = str(o.type);
  if (!type || !['video', 'photo', 'rich', 'link'].includes(type) || (o.version !== undefined && String(o.version) !== '1.0')) return undefined;
  const html = str(o.html);
  const iframe = html ? /<iframe\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(html) : null;
  return {
    type, title: str(o.title), author: str(o.author_name), providerName: str(o.provider_name),
    thumbnail: httpUrl(str(o.thumbnail_url), base), url: httpUrl(str(o.url), base), html,
    iframeSrc: httpUrl(text(iframe?.[1] ?? iframe?.[2] ?? ''), base), width: num(o.width), height: num(o.height),
  };
}

/** What an HTML page points at: oEmbed endpoints and feeds, as absolute URLs in page order. */
export function discoverLinks(html: string, base: string): { oembed: string[]; feeds: string[] } {
  const oembed: string[] = [];
  const feeds: string[] = [];
  for (const a of tags(html.slice(0, 262144), 'link')) {
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/);
    const type = (a.type ?? '').toLowerCase().split(';')[0]!.trim();
    const href = httpUrl(a.href, base);
    if (!href || !rel.includes('alternate')) continue;
    if (type === 'application/json+oembed') oembed.push(href);
    else if (type === 'application/rss+xml' || type === 'application/atom+xml') feeds.push(href);
  }
  return { oembed, feeds };
}

/** An enclosure's file name: the last path segment of its URL, decoded, else the item's title. */
export function enclosureName(e: Enclosure, title?: string): string {
  try {
    const seg = new URL(e.url).pathname.split('/').filter(Boolean).pop();
    if (seg) return decodeURIComponent(seg);
  } catch { /* fall through */ }
  return title || 'enclosure';
}
