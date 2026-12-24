import { describe, expect, it } from 'vitest';
import { createDeshare, discoverLinks, parseFeed, parseOembed, proxyVia } from '../src';
import { enclosureName } from '../src/feed';

const RSS = `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Field &amp; Stream</title>
<item><title><![CDATA[Ep 1: "Dawn"]]></title><link>https://ex.test/1</link><pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://cdn.test/a/ep1.mp3?x=1" length="1234" type="audio/mpeg"/></item>
<item><title>Ep 2</title><enclosure url="https://cdn.test/b/ep1.mp3" type="audio/mpeg"/><media:content url="https://cdn.test/b/ep2.ogg" type="audio/ogg"/></item>
<item><title>No file</title></item></channel></rss>`;
const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom pod</title><entry><title>One</title><link rel="alternate" href="/one"/><link rel="enclosure" type="audio/mpeg" length="9" href="/f/one.mp3"/><published>2026-12-01T00:00:00Z</published></entry></feed>`;
const PAGE = `<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"><link rel='alternate' type='application/json+oembed' href='/oembed?u=1'></head><body>hi</body></html>`;
const OEMBED = { version: '1.0', type: 'video', title: 'A talk', author_name: 'X', provider_name: 'Tube', html: '<iframe width="560" src="https://tube.test/embed/abc" allowfullscreen></iframe>', thumbnail_url: '/t.jpg', width: 560, height: 315 };

const reply = (body: string, type: string, status = 200) => () => new Response(body, { status, headers: { 'content-type': type } });
function site(table: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const f = table[url];
    if (!f) return new Response('nope', { status: 404 });
    return f();
  }) as typeof globalThis.fetch;
  return { calls, ds: createDeshare({ fetch, browser: false }) };
}

describe('parseFeed', () => {
  it('RSS: enclosures (incl. media:content), CDATA, entities, dates; items without a file are kept empty', () => {
    const f = parseFeed(RSS, 'https://ex.test/feed')!;
    expect(f.title).toBe('Field & Stream');
    expect(f.items.map((i) => i.title)).toEqual(['Ep 1: "Dawn"', 'Ep 2', 'No file']);
    expect(f.items[0]).toMatchObject({ link: 'https://ex.test/1', published: '2026-12-01T10:00:00.000Z', enclosures: [{ url: 'https://cdn.test/a/ep1.mp3?x=1', type: 'audio/mpeg', length: 1234 }] });
    expect(f.items[1]!.enclosures.map((e) => e.url)).toEqual(['https://cdn.test/b/ep1.mp3', 'https://cdn.test/b/ep2.ogg']);
    expect(f.items[2]!.enclosures).toEqual([]);
  });
  it('Atom: relative enclosure links resolve against the base', () => {
    const f = parseFeed(ATOM, 'https://ex.test/atom')!;
    expect(f.title).toBe('Atom pod');
    expect(f.items[0]).toMatchObject({ link: 'https://ex.test/one', published: '2026-12-01T00:00:00.000Z', enclosures: [{ url: 'https://ex.test/f/one.mp3', length: 9 }] });
  });
  it('not a feed: undefined; hostile enclosure schemes are dropped; never throws', () => {
    expect(parseFeed('<html><body>x</body></html>')).toBeUndefined();
    expect(parseFeed('')).toBeUndefined();
    const f = parseFeed('<rss><channel><item><enclosure url="javascript:alert(1)"/><enclosure url="file:///etc/passwd"/></item></channel></rss>')!;
    expect(f.items[0]!.enclosures).toEqual([]);
    expect(() => parseFeed('<rss><channel><item><title>unterminated')).not.toThrow();
  });
});

describe('parseOembed / discoverLinks', () => {
  it('reads a video answer; takes the iframe src, never trusts html', () => {
    expect(parseOembed(OEMBED, 'https://tube.test/w')).toMatchObject({ type: 'video', title: 'A talk', iframeSrc: 'https://tube.test/embed/abc', thumbnail: 'https://tube.test/t.jpg', width: 560 });
    expect(parseOembed({ ...OEMBED, html: '<iframe src="javascript:alert(1)">' })!.iframeSrc).toBeUndefined();
    expect(parseOembed({ version: '2.0', type: 'video' })).toBeUndefined();
    expect(parseOembed([1, 2])).toBeUndefined();
    expect(parseOembed({ foo: 1 })).toBeUndefined();
  });
  it('finds feeds and oEmbed endpoints a page advertises', () => {
    expect(discoverLinks(PAGE, 'https://ex.test/p/')).toEqual({ oembed: ['https://ex.test/oembed?u=1'], feeds: ['https://ex.test/feed.xml'] });
  });
});

describe('http adapter: inspect and list', () => {
  it('inspect: a feed URL becomes kind feed; list yields enclosures as entries that play and fetch', async () => {
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
    const { ds, calls } = site({ 'https://ex.test/feed': reply(RSS, 'application/rss+xml'), 'https://cdn.test/a/ep1.mp3?x=1': () => new Response(mp3 as BodyInit) });
    expect(await ds.inspect('https://ex.test/feed')).toMatchObject({ kind: 'feed', name: 'Field & Stream' });
    const files = await ds.list('https://ex.test/feed');
    expect(files.map((f) => f.path)).toEqual(['ep1.mp3', 'item-ep1.mp3', 'ep2.ogg']);
    expect(new Set(files.map((f) => f.path)).size).toBe(files.length); // two ep1.mp3 never collide
    expect(files[0]).toMatchObject({ size: 1234, type: 'audio/mpeg', modified: '2026-12-01T10:00:00.000Z', read: 'direct' });
    expect(ds.playUrl(files[0]!)).toBe('https://cdn.test/a/ep1.mp3?x=1');
    expect(await ds.fetchMedia(files[0]!)).toMatchObject({ family: 'audio' });
    expect(calls.filter((c) => c.endsWith('/feed'))).toHaveLength(2);
  });
  it('a page that advertises a feed lists through it; one with oEmbed inspects as embed', async () => {
    const { ds } = site({ 'https://ex.test/p/': reply(PAGE, 'text/html'), 'https://ex.test/feed.xml': reply(ATOM, 'application/atom+xml'), 'https://ex.test/oembed?u=1': reply(JSON.stringify(OEMBED), 'application/json') });
    expect((await ds.list('https://ex.test/p/')).map((f) => f.path)).toEqual(['one.mp3']);
    const r = await ds.inspect('https://ex.test/p/');
    expect(r).toMatchObject({ kind: 'embed', read: 'none', name: 'A talk', embed: { iframeSrc: 'https://tube.test/embed/abc' } });
    expect(r.play).toBeUndefined();
    expect(await ds.fetchMedia(r).catch((e) => e)).toMatchObject({ code: 'unsupported' });
  });
  it('an oEmbed photo is a file; a plain page and a media file come back unchanged', async () => {
    const { ds, calls } = site({
      'https://ex.test/o': reply(JSON.stringify({ version: '1.0', type: 'photo', url: 'https://img.test/p.jpg', title: 'Pic' }), 'application/json'),
      'https://ex.test/plain': reply('<html><body>hello</body></html>', 'text/html'),
      'https://ex.test/a.mp3': () => new Response(new Uint8Array(10), { headers: { 'content-type': 'audio/mpeg' } }),
    });
    expect(await ds.inspect('https://ex.test/o')).toMatchObject({ kind: 'file', download: 'https://img.test/p.jpg', name: 'Pic' });
    expect((await ds.inspect('https://ex.test/plain')).kind).toBe('file');
    expect((await ds.inspect('https://ex.test/a.mp3')).kind).toBe('file');
    expect(calls).toEqual(['https://ex.test/o', 'https://ex.test/plain']); // a media extension is never fetched to ask
  });
  it('list of a non-feed is unsupported; an HTTP error is not-found; a media body is never read', async () => {
    const { ds } = site({ 'https://ex.test/plain': reply('<html></html>', 'text/html'), 'https://ex.test/a.mp3': () => new Response('x', { headers: { 'content-type': 'audio/mpeg' } }) });
    expect(await ds.list('https://ex.test/plain').catch((e) => e)).toMatchObject({ code: 'unsupported' });
    expect(await ds.list('https://ex.test/a.mp3').catch((e) => e)).toMatchObject({ code: 'unsupported' });
    expect(await ds.list('https://ex.test/missing').catch((e) => e)).toMatchObject({ code: 'not-found' });
  });
  it('list of a feed that refuses CORS, in a page without a proxy, says network', async () => {
    const ds = createDeshare({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch, browser: true });
    expect(await ds.list('https://ex.test/feed').catch((e) => e)).toMatchObject({ code: 'network' });
  });
});

describe('hostile and awkward input', () => {
  it('2 MiB of hostile markup finishes fast (linear scan)', () => {
    const t0 = performance.now();
    parseFeed('<rss><channel>' + '<item>'.repeat(300_000), 'https://ex.test/');
    parseFeed('<rss><channel><item><enclosure ' + 'a'.repeat(2_000_000));
    discoverLinks('<link ' + 'a'.repeat(262_000) + '>', 'https://ex.test/');
    parseFeed('<rss>' + '<a b="'.repeat(300_000));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
  it('comments, CDATA holding closing tags, prefixes, image thumbnails', () => {
    const f = parseFeed(`<rss xmlns:media="m"><channel><title>T</title><!-- <item><enclosure url="https://evil.test/c.mp3"/></item> -->
<item><title><![CDATA[a </item> b]]></title><enclosure url="https://ex.test/a.mp3"/><media:content medium="image" url="https://ex.test/t.jpg"/></item></channel></rss>`)!;
    expect(f.items).toHaveLength(1);
    expect(f.items[0]).toMatchObject({ title: 'a </item> b', enclosures: [{ url: 'https://ex.test/a.mp3' }] });
    const a = parseFeed('<atom:feed xmlns:atom="x"><atom:title>A</atom:title><atom:entry><atom:link rel="enclosure" href="https://ex.test/e.mp3"/></atom:entry></atom:feed>')!;
    expect(a).toMatchObject({ title: 'A', items: [{ enclosures: [{ url: 'https://ex.test/e.mp3' }] }] });
  });
  it('an iframe data-src is not the src; an unquoted src is read', () => {
    expect(parseOembed({ version: '1.0', type: 'video', html: '<iframe data-src="https://a.test/x" src="https://b.test/y">' })!.iframeSrc).toBe('https://b.test/y');
    expect(parseOembed({ version: '1.0', type: 'video', html: '<iframe src=https://b.test/z></iframe>' })!.iframeSrc).toBe('https://b.test/z');
  });
  it('an enclosure name is never a path', () => {
    expect(enclosureName({ url: 'https://ex.test/..%2F..%2Fetc%2Fpasswd' })).not.toMatch(/[\\/]/);
    expect(enclosureName({ url: 'https://ex.test/' }, 'a/b\\c')).toBe('a_b_c');
  });
});

describe('http adapter: reading it right', () => {
  it('relative links resolve against the address asked for, not the proxy that answered', async () => {
    const page = '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>';
    const feed = '<rss><channel><item><enclosure url="/a.mp3" type="audio/mpeg"/></item></channel></rss>';
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const target = u.hostname === 'proxy.test' ? u.searchParams.get('url')! : String(input);
      void init;
      const body = target === 'https://ex.test/p' ? page : target === 'https://ex.test/feed.xml' ? feed : 'x';
      const r = new Response(body, { headers: { 'content-type': target.endsWith('.xml') ? 'application/rss+xml' : 'text/html' } });
      Object.defineProperty(r, 'url', { value: u.hostname === 'proxy.test' ? 'https://proxy.test/?url=' + encodeURIComponent(target) : target });
      return r;
    }) as typeof globalThis.fetch;
    const ds = createDeshare({ fetch, browser: true, proxy: proxyVia('https://proxy.test/') });
    const files = await ds.list('https://ex.test/p');
    expect(files.map((f) => f.download)).toEqual(['https://ex.test/a.mp3']);
  });
  it('inspect never makes a plain link worse: unreadable, an error answer and a refusal come back unchanged', async () => {
    const down = createDeshare({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch, browser: true });
    expect((await down.inspect('https://ex.test/x')).kind).toBe('file');
    const err = createDeshare({ fetch: (async () => new Response('no', { status: 500 })) as typeof fetch });
    expect((await err.inspect('https://ex.test/x')).kind).toBe('file');
  });
  it('an oEmbed endpoint that fails does not hide the feed the page advertises; https never leads to http', async () => {
    const page = '<html><head><link rel="alternate" type="application/json+oembed" href="/o"><link rel="alternate" type="application/rss+xml" href="/f.xml"><link rel="alternate" type="application/rss+xml" href="http://ex.test/plain.xml"></head></html>';
    const { ds, calls } = site({ 'https://ex.test/p': reply(page, 'text/html') });
    const r = await ds.inspect('https://ex.test/p');
    expect(r).toMatchObject({ kind: 'feed', download: 'https://ex.test/f.xml' });
    expect(calls.some((c) => c.startsWith('http://'))).toBe(false);
  });
  it('a media file mislabelled text/plain, or with no type, is recognised by its bytes and the body is cancelled', async () => {
    let cancelled = 0;
    const mp3 = () => {
      const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4])); }, cancel() { cancelled++; } });
      return new Response(body, { headers: { 'content-type': 'text/plain' } });
    };
    const { ds } = site({ 'https://ex.test/noext': mp3 });
    expect((await ds.inspect('https://ex.test/noext')).kind).toBe('file');
    expect(cancelled).toBe(1);
  });
  it('a feed served as octet-stream is still found', async () => {
    const { ds } = site({ 'https://ex.test/f': reply(RSS, 'application/octet-stream') });
    expect((await ds.inspect('https://ex.test/f')).kind).toBe('feed');
  });
  it('a media address is never requested to ask what it is', async () => {
    const { ds, calls } = site({});
    expect((await ds.inspect('https://ex.test/a.mp3')).kind).toBe('file');
    expect(await ds.list('https://ex.test/a.mp3').catch((e) => e)).toMatchObject({ code: 'unsupported' });
    expect(calls).toEqual([]);
  });
  it('an abort reaches inspect', async () => {
    const c = new AbortController();
    const ds = createDeshare({ fetch: (async (_u: RequestInfo | URL, init?: RequestInit) => { c.abort(); if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError'); return new Response(''); }) as typeof fetch, browser: false });
    await expect(ds.inspect('https://ex.test/x', { signal: c.signal })).rejects.toBeTruthy();
  });
});

describe('http adapter: long feeds', () => {
  const MB = 1024 ** 2;
  const item = (n: number, pad: string) => `<item><title>Ep ${n}</title><description>${pad}</description><enclosure url="https://cdn.test/ep${n}.mp3" type="audio/mpeg"/></item>`;
  /** A feed of `items` items of about 64 KB each, served in small chunks; `sent` counts the bytes handed out. */
  const longFeed = (items: number, sent = { bytes: 0 }) => () => {
    const pad = 'x'.repeat(64 * 1024);
    const enc = new TextEncoder();
    let n = -1;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        n++;
        if (n > items) { c.enqueue(enc.encode('</channel></rss>')); c.close(); return; }
        const bytes = enc.encode(n ? item(n, pad) : '<?xml version="1.0"?><rss><channel><title>Long</title>');
        sent.bytes += bytes.length;
        c.enqueue(bytes);
      },
    });
    return new Response(body, { headers: { 'content-type': 'application/rss+xml' } });
  };
  it('a feed past 2 MiB is read to its end', async () => {
    const { ds } = site({ 'https://ex.test/f': longFeed(50) });
    const files = await ds.list('https://ex.test/f');
    expect(files).toHaveLength(50);
    expect(files.at(-1)).toMatchObject({ path: 'ep50.mp3', download: 'https://cdn.test/ep50.mp3' });
    expect((await ds.inspect('https://ex.test/f')).reason).toContain('50 items');
  });
  it('a feed past the most that is read is too-large, not a part of it; inspect says so', async () => {
    const sent = { bytes: 0 };
    const page = '<html><head><link rel="alternate" type="application/rss+xml" href="/f"></head></html>';
    const { ds } = site({ 'https://ex.test/f': longFeed(400, sent), 'https://ex.test/p': reply(page, 'text/html') });
    await expect(ds.list('https://ex.test/f')).rejects.toMatchObject({ code: 'too-large', message: expect.stringContaining('16 MB') });
    expect(sent.bytes).toBeLessThan(18 * MB);
    await expect(ds.list('https://ex.test/p')).rejects.toMatchObject({ code: 'too-large' });
    expect(await ds.inspect('https://ex.test/f')).toMatchObject({ kind: 'feed', name: 'Long', reason: expect.stringContaining('16 MB') });
  });
  it('a long prolog before the root, or one huge chunk, changes nothing', async () => {
    const long = `<rss><!--${'c'.repeat(100_000)}--><channel>${Array.from({ length: 45 }, (_, i) => item(i, 'x'.repeat(64 * 1024))).join('')}</channel></rss>`;
    const chunked = (text: string, size: number) => () => {
      const bytes = new TextEncoder().encode(text);
      let at = 0;
      return new Response(new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(bytes.slice(at, (at += size))); if (at >= bytes.length) c.close(); } }), { headers: { 'content-type': 'text/xml' } });
    };
    const { ds } = site({
      'https://ex.test/f': chunked(`<!--${'c'.repeat(100_000)}-->${long}`, 64 * 1024),
      'https://ex.test/big': chunked(`<rss>${' '.repeat(17 * MB)}</rss>`, 20 * MB),
    });
    expect(await ds.list('https://ex.test/f')).toHaveLength(45);
    await expect(ds.list('https://ex.test/big')).rejects.toMatchObject({ code: 'too-large' });
  });
  it('is read by a runtime whose bodies do not stream', async () => {
    const { ds } = site({ 'https://ex.test/f': () => Object.defineProperty(new Response(RSS, { headers: { 'content-type': 'text/xml' } }), 'body', { value: null }) });
    expect(await ds.list('https://ex.test/f')).toHaveLength(3);
  });
  it('very many files in one item, or of one name, are read in a time that follows the length', async () => {
    const t0 = performance.now();
    const many = Array.from({ length: 100_000 }, (_, i) => `<enclosure url="${i}"/>`).join('');
    expect(parseFeed(`<rss><item>${many}</item></rss>`, 'https://ex.test/')!.items[0]!.enclosures).toHaveLength(100_000);
    const same = Array.from({ length: 30_000 }, (_, i) => `<item><enclosure url="/${i}/a.mp3"/></item>`).join('');
    const { ds } = site({ 'https://ex.test/f': reply(`<rss>${same}</rss>`, 'text/xml') });
    const files = await ds.list('https://ex.test/f');
    expect(new Set(files.map((f) => f.path)).size).toBe(30_000);
    expect(files.slice(0, 4).map((f) => f.path)).toEqual(['a.mp3', 'item-a.mp3', '2-a.mp3', '3-a.mp3']);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('a long page that is no feed is still left after 2 MiB', async () => {
    let sent = 0;
    const chunk = new TextEncoder().encode('<p>' + 'y'.repeat(64 * 1024));
    const page = () => new Response(new ReadableStream<Uint8Array>({ pull(c) { sent += chunk.length; c.enqueue(chunk); if (sent > 8 * MB) c.close(); } }), { headers: { 'content-type': 'text/html' } });
    const { ds } = site({ 'https://ex.test/p': page });
    expect((await ds.inspect('https://ex.test/p')).kind).toBe('file');
    expect(sent).toBeLessThan(3 * MB);
  });
});

describe('http adapter: character sets', () => {
  const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const feed = (declaration = '') => `${declaration}<rss><channel><title>Caf\u00e9</title></channel></rss>`;
  const nameOf = async (body: Uint8Array, type: string) => (await site({ 'https://ex.test/f': () => new Response(body as BodyInit, { headers: { 'content-type': type } }) }).ds.inspect('https://ex.test/f')).name;
  it('reads the one the header or the document declares', async () => {
    expect(await nameOf(latin1(feed()), 'application/rss+xml; charset=ISO-8859-1')).toBe('Caf\u00e9');
    expect(await nameOf(latin1(feed()), 'text/xml; charset="windows-1252"')).toBe('Caf\u00e9');
    expect(await nameOf(latin1(feed('<?xml version="1.0" encoding="iso-8859-1"?>')), 'application/rss+xml')).toBe('Caf\u00e9');
    expect(await nameOf(latin1(feed("<?xml version='1.0' encoding='iso-8859-1'?>")), '')).toBe('Caf\u00e9');
  });
  it('a byte-order mark says more than the header', async () => {
    const utf16 = new Uint8Array([0xff, 0xfe, ...[...feed()].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8])]);
    expect(await nameOf(utf16, 'text/xml; charset=utf-8')).toBe('Caf\u00e9');
    expect(await nameOf(new TextEncoder().encode('\ufeff' + feed()), 'text/xml; charset=iso-8859-1')).toBe('Caf\u00e9');
  });
  it('is UTF-8 when none is declared, or the name is unknown or cannot be true', async () => {
    const utf8 = (s: string) => new TextEncoder().encode(s);
    expect(await nameOf(utf8(feed()), 'text/xml')).toBe('Caf\u00e9');
    expect(await nameOf(utf8(feed()), 'text/xml; charset=no-such-set')).toBe('Caf\u00e9');
    expect(await nameOf(utf8(feed('<?xml version="1.0" encoding="UTF-16"?>')), 'text/xml')).toBe('Caf\u00e9');
  });
  it('does not believe a label the bytes contradict', async () => {
    const utf8 = (s: string) => new TextEncoder().encode(s);
    for (const type of ['text/xml; charset=utf-16', 'text/xml; charset=ISO-8859-1', 'text/xml; charset=us-ascii', 'text/xml']) {
      expect(await nameOf(utf8(feed('<?xml version="1.0" encoding="us-ascii"?>')), type)).toBe('Caf\u00e9');
    }
    const bare = new Uint8Array([...feed()].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8]));
    expect(await nameOf(bare, 'text/xml; charset=utf-16le')).toBe('Caf\u00e9'); // UTF-16 without a mark, as labelled
    const jis = '<rss><channel><title>\x1b$B$"\x1b(B</title></channel></rss>'; // all ASCII bytes, so valid UTF-8 too
    expect(await nameOf(latin1(jis), 'text/xml; charset=iso-2022-jp')).toBe('\u3042');
  });
  it('reads a page in the set its meta tag names', async () => {
    const page = '<html><head><meta charset="iso-8859-1"><link rel="alternate" type="application/rss+xml" href="/caf\u00e9.xml"></head></html>';
    const { ds } = site({ 'https://ex.test/p': () => new Response(latin1(page) as BodyInit, { headers: { 'content-type': 'text/html' } }) });
    expect((await ds.inspect('https://ex.test/p')).download).toBe('https://ex.test/caf%C3%A9.xml');
  });
});

describe('what an HTTP status means', () => {
  const codes = async (ask: (ds: ReturnType<typeof createDeshare>) => Promise<unknown>) => {
    const out: Record<number, string> = {};
    for (const status of [401, 403, 404, 410, 429, 500, 503]) {
      const ds = createDeshare({ fetch: (async () => new Response('', { status })) as typeof fetch, browser: false });
      out[status] = await ask(ds).then(() => 'ok', (e: { code: string }) => e.code);
    }
    return out;
  };
  const expected = { 401: 'refused', 403: 'refused', 404: 'not-found', 410: 'not-found', 429: 'refused', 500: 'bad-response', 503: 'bad-response' };
  it('is the same for a file, a feed, a folder zip and a Dropbox name', async () => {
    const folder = 'https://www.dropbox.com/scl/fo/a/b?rlkey=x&dl=0';
    expect(await codes((ds) => ds.fetchMedia('https://ex.test/a.mp3'))).toEqual(expected);
    expect(await codes((ds) => ds.list('https://ex.test/feed'))).toEqual(expected);
    expect(await codes((ds) => ds.list(folder))).toEqual(expected);
    expect(await codes((ds) => ds.name(folder))).toEqual(expected);
    expect(await codes((ds) => ds.fetchMedia('https://drive.google.com/file/d/1AbCdEfGhIjK/view'))).toEqual(expected);
  });
  it('asks whether the link is shared only when that can be the reason', async () => {
    const message = (status: number) => createDeshare({ fetch: (async () => new Response('', { status })) as typeof fetch, browser: false }).name('https://www.dropbox.com/scl/fo/a/b?rlkey=x').catch((e: Error) => e.message);
    expect(await message(404)).toContain('is it shared');
    expect(await message(500)).not.toContain('is it shared');
  });
});
