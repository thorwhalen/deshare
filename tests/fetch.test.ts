import { describe, expect, it } from 'vitest';
import { createDeshare, DeshareError, proxyVia, sniff } from '../src';

const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const HTML = new TextEncoder().encode('<!DOCTYPE html><html><body>Sign in</body></html>');

type Call = { url: string; headers: Record<string, string> };

/** A fetch answering from a table of `url prefix -> Response`; records each call. */
function fakeFetch(table: Record<string, () => Response>) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const hit = Object.keys(table).find((k) => url.startsWith(k));
    if (!hit) throw new TypeError('Failed to fetch'); // what a CORS refusal looks like to a page
    return table[hit]!();
  }) as typeof fetch;
  return { fn, calls };
}

const bytes = (b: Uint8Array, headers: Record<string, string> = {}) => () => new Response(b as BodyInit, { status: 200, headers });

describe('fetchMedia', () => {
  it('reads a plain URL directly, sniffs the bytes, names it from Content-Disposition', async () => {
    const { fn } = fakeFetch({ 'https://example.com/a': bytes(ID3, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename*=UTF-8\'\'S%C3%A9ance.mp3' }) });
    const got = await createDeshare({ fetch: fn, browser: true }).fetchMedia('https://example.com/a');
    expect(got).toMatchObject({ family: 'audio', type: 'audio/mpeg', name: 'Séance.mp3', size: ID3.length });
  });

  it('in a browser, a Dropbox link without a proxy fails with needs-proxy, before any request', async () => {
    const { fn, calls } = fakeFetch({});
    const err = await createDeshare({ fetch: fn, browser: true }).fetchMedia('https://dl.dropbox.com/s/a/x.mp3?rlkey=S&dl=0').catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('needs-proxy');
    expect(err.message).not.toContain('rlkey=S');
    expect(calls).toHaveLength(0);
  });

  it('in a browser, a Dropbox file link is read directly from the content host, no proxy', async () => {
    const { fn, calls } = fakeFetch({ 'https://dl.dropboxusercontent.com/': bytes(ID3) });
    const got = await createDeshare({ fetch: fn, browser: true }).fetchMedia('https://www.dropbox.com/scl/fi/a/x.mp3?rlkey=S&dl=0');
    expect(got.name).toBe('x.mp3');
    expect(calls[0]!.url).toBe('https://dl.dropboxusercontent.com/scl/fi/a/x.mp3?rlkey=S&dl=1');
  });

  it('in Node, a Dropbox file link is also read from the content host', async () => {
    const { fn, calls } = fakeFetch({ 'https://dl.dropboxusercontent.com/': bytes(ID3) });
    await createDeshare({ fetch: fn, browser: false }).fetchMedia('https://www.dropbox.com/scl/fi/a/x.mp3?rlkey=S&dl=0');
    expect(calls[0]!.url).toBe('https://dl.dropboxusercontent.com/scl/fi/a/x.mp3?rlkey=S&dl=1');
  });

  it('in a browser, a legacy Dropbox dl.dropbox.com link goes through the proxy', async () => {
    const { fn, calls } = fakeFetch({ '/api/fetch?url=': bytes(ID3) });
    const ds = createDeshare({ fetch: fn, browser: true, proxy: proxyVia('/api/fetch') });
    const got = await ds.fetchMedia('https://dl.dropbox.com/s/a/x.mp3?rlkey=S&dl=0');
    expect(got.name).toBe('x.mp3');
    expect(decodeURIComponent(calls[0]!.url)).toBe('/api/fetch?url=https://dl.dropbox.com/s/a/x.mp3?rlkey=S&dl=0');
  });

  it('in Node (no CORS), a Dropbox link is read directly', async () => {
    const { fn, calls } = fakeFetch({ 'https://dl.dropbox.com/': bytes(ID3) });
    await createDeshare({ fetch: fn, browser: false }).fetchMedia('https://dl.dropbox.com/s/a/x.mp3?rlkey=S&dl=0');
    expect(calls[0]!.url).toContain('rlkey=S');
  });

  it('a direct read refused by CORS falls back to the proxy when there is one', async () => {
    const { fn, calls } = fakeFetch({ '/p?url=': bytes(ID3) });
    await createDeshare({ fetch: fn, browser: true, proxy: proxyVia('/p') }).fetchMedia('https://no-cors.example/x.mp3');
    expect(calls.map((c) => c.url.slice(0, 8))).toEqual(['https://', '/p?url=h']);
  });

  it('the host’s own HTML page is never kept as media', async () => {
    const { fn } = fakeFetch({ 'https://drive.usercontent.google.com/': bytes(HTML, { 'content-type': 'text/html' }) });
    const err = await createDeshare({ fetch: fn, browser: false }).fetchMedia('https://drive.google.com/file/d/1AbCdEfGhIjK/view').catch((e) => e);
    expect(err.code).toBe('not-media');
    expect(err.message).toMatch(/web page/);
  });

  it('a folder zip is refused as media, with the reason', async () => {
    const { fn } = fakeFetch({ 'https://www.dropbox.com/': bytes(ZIP, { 'content-type': 'application/zip' }) });
    const err = await createDeshare({ fetch: fn, browser: false }).fetchMedia('https://www.dropbox.com/scl/fo/a/b?rlkey=x').catch((e) => e);
    expect(err.code).toBe('not-media');
    expect(err.message).toMatch(/zip/);
  });

  it('accept narrows the families; any keeps all but a host page', async () => {
    const { fn } = fakeFetch({ 'https://example.com/': bytes(ZIP) });
    const ds = createDeshare({ fetch: fn, browser: false });
    expect((await ds.fetchMedia('https://example.com/a.zip').catch((e) => e)).code).toBe('not-media');
    expect((await ds.fetchMedia('https://example.com/a.zip', { accept: 'any' })).family).toBe('archive');
  });

  it('too-large: by the declared length, and while reading when the length lies', async () => {
    const big = () => new Response(new Uint8Array(100) as BodyInit, { headers: { 'content-length': '100' } });
    const liar = () => new Response(new Uint8Array(100) as BodyInit);
    const ds = (f: () => Response) => createDeshare({ fetch: fakeFetch({ 'https://example.com/': f }).fn, browser: false });
    expect((await ds(big).fetchMedia('https://example.com/x', { maxBytes: 10 }).catch((e) => e)).code).toBe('too-large');
    expect((await ds(liar).fetchMedia('https://example.com/x', { maxBytes: 10 }).catch((e) => e)).code).toBe('too-large');
  });

  it('a provider refusal comes back as refused / not-found, with the status', async () => {
    const ds = createDeshare({ fetch: fakeFetch({ 'https://example.com/': () => new Response('no', { status: 403 }) }).fn, browser: false });
    const err = await ds.fetchMedia('https://example.com/x').catch((e) => e);
    expect(err).toMatchObject({ code: 'refused', status: 403 });
  });

  it('folders and documents are not fetched', async () => {
    const ds = createDeshare({ fetch: fakeFetch({}).fn });
    expect((await ds.fetchMedia('https://drive.google.com/drive/folders/1FoLdErIdXyZ').catch((e) => e)).code).toBe('unsupported');
  });
});

describe('fetchMedia: what the review found', () => {
  it('refuses on the first bytes, without reading the rest of the body', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        c.enqueue(pulled === 1 ? new Uint8Array(HTML.length + 64).fill(32).map((x, i) => HTML[i] ?? x) : new Uint8Array(1 << 20));
        if (pulled > 50) c.close();
      },
    });
    const fetch = (async () => new Response(body, { headers: { 'content-type': 'text/html' } })) as typeof globalThis.fetch;
    const err = await createDeshare({ fetch, browser: false }).fetchMedia('https://example.com/x').catch((e) => e);
    expect(err.code).toBe('not-media');
    expect(pulled).toBeLessThan(5);
  });

  it('an audio-only container is audio when declared so, or when only audio is accepted', async () => {
    const webm = new Uint8Array(80); webm.set([0x1a, 0x45, 0xdf, 0xa3]);
    const m4a = new Uint8Array(80); m4a.set(new TextEncoder().encode('ftyp'), 4); m4a.set(new TextEncoder().encode('isom'), 8);
    const ds = (b: Uint8Array, type: string) => createDeshare({ fetch: fakeFetch({ 'https://example.com/': bytes(b, { 'content-type': type }) }).fn, browser: false });
    expect(await ds(webm, 'audio/webm').fetchMedia('https://example.com/a', { accept: ['audio'] })).toMatchObject({ family: 'audio', type: 'audio/webm' });
    expect(await ds(m4a, 'application/octet-stream').fetchMedia('https://example.com/a', { accept: ['audio'] })).toMatchObject({ family: 'audio', type: 'audio/mp4' });
    expect((await ds(m4a, '').fetchMedia('https://example.com/a')).family).toBe('video');
  });

  it('text declared as audio stays text; unknown bytes declared audio pass on the declaration', async () => {
    const ds = (b: Uint8Array) => createDeshare({ fetch: fakeFetch({ 'https://example.com/': bytes(b, { 'content-type': 'audio/mpeg' }) }).fn, browser: false });
    expect((await ds(new TextEncoder().encode('just some words here, nothing more to it at all, honestly.')).fetchMedia('https://example.com/a').catch((e) => e)).code).toBe('not-media');
    expect((await ds(new Uint8Array([0, 1, 2, 3, 4])).fetchMedia('https://example.com/a')).family).toBe('audio');
  });

  it('a cause never carries the URL; an aborted call never falls back to the proxy', async () => {
    const leaky = (async (u: RequestInfo | URL) => { throw new TypeError(`Failed to parse URL from ${String(u)}`); }) as typeof globalThis.fetch;
    const err = await createDeshare({ fetch: leaky, browser: false }).fetchMedia('https://www.dropbox.com/scl/fi/a/x.mp3?rlkey=SECRET').catch((e) => e);
    expect(err.code).toBe('network');
    expect(JSON.stringify({ m: err.message, c: String(err.cause?.name) })).not.toContain('SECRET');
    expect(err.cause).toEqual({ name: 'TypeError' });

    const { fn, calls } = fakeFetch({});
    const ctrl = new AbortController();
    ctrl.abort(new Error('user cancelled'));
    const aborted = await createDeshare({ fetch: fn, browser: true, proxy: proxyVia('/p') }).fetchMedia('https://no-cors.example/x.mp3', { signal: ctrl.signal }).catch((e) => e);
    expect(aborted.message).toBe('user cancelled');
    expect(calls).toHaveLength(0);
  });

  it('maxBytes must be a positive number', async () => {
    expect((await createDeshare({ fetch: fakeFetch({}).fn }).fetchMedia('https://example.com/a', { maxBytes: Number.NaN }).catch((e) => e)).code).toBe('bad-response');
  });
});

describe('sniff', () => {
  it('tells the common media apart from pages and zips', () => {
    const t = (s: string, at = 0) => { const b = new Uint8Array(40); b.set(new TextEncoder().encode(s), at); return b; };
    expect(sniff(t('fLaC')).type).toBe('audio/flac');
    expect(sniff(t('OggS')).type).toBe('audio/ogg');
    const wav = t('RIFF'); wav.set(new TextEncoder().encode('WAVE'), 8);
    expect(sniff(wav).type).toBe('audio/wav');
    const m4a = t('ftyp', 4); m4a.set(new TextEncoder().encode('M4A '), 8);
    expect(sniff(m4a).type).toBe('audio/mp4');
    const mp4 = t('ftyp', 4); mp4.set(new TextEncoder().encode('isom'), 8);
    expect(sniff(mp4).family).toBe('video');
    expect(sniff(new Uint8Array([0xff, 0xfb, 0x90, 0])).type).toBe('audio/mpeg');
    expect(sniff(new Uint8Array([0xff, 0xf1, 0x50, 0])).type).toBe('audio/aac');
    expect(sniff(HTML).family).toBe('html');
    expect(sniff(ZIP).family).toBe('archive');
    expect(sniff(new Uint8Array([0, 1, 2, 3])).family).toBe('unknown');
    expect(sniff(new Uint8Array([0xff, 0xfe, 0x41, 0])).family).toBe('text'); // a UTF-16 BOM, not an MPEG frame
    expect(sniff(new Uint8Array([0xff, 0xff, 0xff, 0xff])).family).not.toBe('audio');
  });
});
