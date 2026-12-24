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

/** Decode the XML entities (named and numeric); anything else is left as written. */
function decode(raw: string): string {
  return raw.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

type Token =
  | { t: 'open'; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { t: 'close'; name: string }
  | { t: 'text'; text: string };

/** The longest attribute name or value the scanner keeps; a longer one is cut (the scan itself stays linear). */
const MAX_ATTR = 4096;

/** `prefix:local` lower-cased, with the Atom prefix dropped (`atom:link` is `link`). */
const tagName = (raw: string): string => {
  const n = raw.toLowerCase();
  return n.startsWith('atom:') ? n.slice(5) : n;
};

/** The attributes of a tag's inside text (after its name), one pass, names lower-cased. */
function attrsOf(inside: string): Record<string, string> {
  const out: Record<string, string> = {};
  const n = inside.length;
  let i = 0;
  while (i < n) {
    while (i < n && /[\s/]/.test(inside[i]!)) i++;
    let j = i;
    while (j < n && !/[\s=/>]/.test(inside[j]!)) j++;
    const name = inside.slice(i, j).toLowerCase();
    i = j;
    while (i < n && /\s/.test(inside[i]!)) i++;
    if (inside[i] !== '=') { if (i === j) i++; continue; }
    i++;
    while (i < n && /\s/.test(inside[i]!)) i++;
    const q = inside[i];
    let value: string;
    if (q === '"' || q === "'") {
      const close = inside.indexOf(q, i + 1);
      value = inside.slice(i + 1, close < 0 ? n : close);
      i = close < 0 ? n : close + 1;
    } else {
      let k = i;
      while (k < n && !/\s/.test(inside[k]!)) k++;
      value = inside.slice(i, k);
      i = k;
    }
    if (name && name.length <= MAX_ATTR && !(name in out)) out[name] = decode(value.slice(0, MAX_ATTR));
  }
  return out;
}

/**
 * One linear pass over markup: tags, text and CDATA as tokens; comments, processing instructions and
 * the doctype are skipped. Every position is visited a bounded number of times, so hostile input
 * (unterminated tags, long attribute runs) costs time proportional to its length.
 */
function* scan(src: string): Generator<Token> {
  const n = src.length;
  let i = 0;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { yield { t: 'text', text: decode(src.slice(i)) }; return; }
    if (lt > i) yield { t: 'text', text: decode(src.slice(i, lt)) };
    if (src.startsWith('<!--', lt)) { const e = src.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (src.startsWith('<![CDATA[', lt)) { const e = src.indexOf(']]>', lt + 9); yield { t: 'text', text: src.slice(lt + 9, e < 0 ? n : e) }; i = e < 0 ? n : e + 3; continue; }
    if (src[lt + 1] === '?' || src[lt + 1] === '!') { const e = src.indexOf('>', lt + 2); i = e < 0 ? n : e + 1; continue; }
    // find the tag's end: the first `>` outside quotes
    let j = lt + 1;
    let q = '';
    while (j < n && (q || src[j] !== '>')) {
      const c = src[j]!;
      if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c;
      j++;
    }
    const inside = src.slice(lt + 1, j);
    i = j + 1;
    if (inside[0] === '/') { yield { t: 'close', name: tagName(inside.slice(1).trim().split(/\s/, 1)[0] ?? '') }; continue; }
    const m = /^[^\s/>]+/.exec(inside);
    if (!m) continue;
    yield { t: 'open', name: tagName(m[0]), attrs: attrsOf(inside.slice(m[0].length)), selfClosing: inside.trimEnd().endsWith('/') };
  }
}

const isoDate = (s?: string): string | undefined => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

const httpUrl = (s: string | undefined, base?: string): string | undefined => {
  if (!s) return undefined;
  try {
    const u = new URL(s.trim(), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
};

/** The longest title or date text kept. */
const MAX_TEXT = 2048;

/** An RSS 2.0, RSS 1.0 or Atom feed, or `undefined` when the text is not one. `base` resolves relative URLs. */
export function parseFeed(body: string, base?: string): Feed | undefined {
  const feed: Feed = { items: [] };
  let root = '';
  let item: FeedItem | undefined;
  let urls = new Set<string>(); // the item's enclosures so far
  // the element whose text is being collected
  let want: { key: 'title' | 'link' | 'date' | 'chTitle'; buf: string; depth: number } | undefined;
  let depth = 0;
  let itemDepth = 0;
  const finish = () => {
    if (!want) return;
    const text = want.buf.trim().slice(0, MAX_TEXT);
    if (text) {
      if (want.key === 'chTitle') feed.title ??= text;
      else if (item && want.key === 'title') item.title ??= text;
      else if (item && want.key === 'link') item.link ??= httpUrl(text, base);
      else if (item && want.key === 'date') item.published ??= isoDate(text);
    }
    want = undefined;
  };
  const addEnclosure = (a: Record<string, string>, urlKey: string) => {
    if (!item) return;
    const url = httpUrl(a[urlKey], base);
    if (!url || urls.has(url)) return;
    urls.add(url);
    item.enclosures.push({ url, type: a.type || undefined, length: a.length && Number(a.length) > 0 ? Number(a.length) : undefined });
  };
  for (const tok of scan(body)) {
    if (!root) {
      if (tok.t !== 'open') continue;
      root = tok.name;
      if (root !== 'rss' && root !== 'rdf:rdf' && root !== 'feed') return undefined;
    }
    if (tok.t === 'text') {
      if (want && want.buf.length < MAX_TEXT) want.buf += tok.text;
      continue;
    }
    if (tok.t === 'close') {
      depth--;
      if (want && depth < want.depth) finish();
      if (item && depth < itemDepth) { feed.items.push(item); item = undefined; }
      continue;
    }
    const { name, attrs } = tok;
    const here = ++depth;
    if (tok.selfClosing) depth--;
    if (name === 'item' || name === 'entry') {
      finish();
      if (!item) { item = { enclosures: [] }; urls = new Set(); itemDepth = here; }
      if (tok.selfClosing && item && here === itemDepth) { feed.items.push(item); item = undefined; }
      continue;
    }
    if (item) {
      if (name === 'enclosure') addEnclosure(attrs, 'url');
      else if (name === 'media:content' && attrs.medium !== 'image') addEnclosure(attrs, 'url');
      else if (name === 'link' && root === 'feed') {
        const rel = (attrs.rel ?? '').toLowerCase();
        if (rel === 'enclosure') addEnclosure(attrs, 'href');
        else if (!rel || rel === 'alternate') item.link ??= httpUrl(attrs.href, base);
      } else if (!want && !tok.selfClosing) {
        const key = name === 'title' ? 'title' : name === 'link' && root !== 'feed' ? 'link' : ['pubdate', 'published', 'updated', 'dc:date'].includes(name) ? 'date' : undefined;
        if (key) want = { key, buf: '', depth: here };
      }
    } else if (name === 'title' && !feed.title && !want && !tok.selfClosing && depth <= 3) want = { key: 'chTitle', buf: '', depth: here };
  }
  if (!root) return undefined;
  finish();
  if (item) feed.items.push(item);
  return feed;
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
  const iframe = html ? firstIframeSrc(html) : undefined;
  return {
    type, title: str(o.title), author: str(o.author_name), providerName: str(o.provider_name),
    thumbnail: httpUrl(str(o.thumbnail_url), base), url: httpUrl(str(o.url), base), html,
    iframeSrc: httpUrl(iframe, base), width: num(o.width), height: num(o.height),
  };
}

/** The `src` attribute of the first `<iframe>` in a snippet (not `data-src`). */
function firstIframeSrc(html: string): string | undefined {
  for (const tok of scan(html.slice(0, 65536))) if (tok.t === 'open' && tok.name === 'iframe') return tok.attrs.src;
  return undefined;
}

/** The most of a page read for discovery (256 KiB). */
const DISCOVER_BYTES = 262144;

/** What an HTML page points at: oEmbed endpoints and feeds, as absolute URLs in page order. */
export function discoverLinks(html: string, base: string): { oembed: string[]; feeds: string[] } {
  const oembed: string[] = [];
  const feeds: string[] = [];
  for (const tok of scan(html.slice(0, DISCOVER_BYTES))) {
    if (tok.t !== 'open' || tok.name !== 'link') continue;
    const a = tok.attrs;
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/);
    const type = (a.type ?? '').toLowerCase().split(';')[0]!.trim();
    const href = httpUrl(a.href, base);
    if (!href || !rel.includes('alternate')) continue;
    if (type === 'application/json+oembed') oembed.push(href);
    else if (type === 'application/rss+xml' || type === 'application/atom+xml') feeds.push(href);
  }
  return { oembed, feeds };
}

/** An enclosure's file name: the last path segment of its URL, decoded, else the item's title; never a path (no `/`, `\\` or control character). */
export function enclosureName(e: Enclosure, title?: string): string {
  let name = '';
  try {
    const seg = new URL(e.url).pathname.split('/').filter(Boolean).pop();
    if (seg) name = decodeURIComponent(seg);
  } catch { /* fall through */ }
  // eslint-disable-next-line no-control-regex
  const clean = (name || title || 'enclosure').replace(/[\u0000-\u001f\u007f/\\]/g, '_').replace(/^\.+/, '').trim();
  return (clean || 'enclosure').slice(0, 255);
}
