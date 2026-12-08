import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { createDeshare, DeshareError, memoryArchiveStore } from '../src';
import { safeMemberPath } from '../src/zip';

const FOLDER = 'https://www.dropbox.com/scl/fo/abc/def?rlkey=SECRETKEY&dl=0';
const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
const HTML = strToU8('<!DOCTYPE html><html><body>Sign in</body></html>');

const zip = () => zipSync({ 'live/': new Uint8Array(0), 'live/b.mp3': ID3, 'a.mp3': ID3, 'notes.html': HTML, '../evil.mp3': ID3, '/abs.mp3': ID3 });

/** A proxy that serves the zip and counts downloads. */
function setup(body: () => Uint8Array = zip, status = 200) {
  const hits: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    hits.push(String(input));
    return new Response(body() as BodyInit, { status });
  }) as typeof globalThis.fetch;
  const proxy = (url: string, init: RequestInit, f: typeof globalThis.fetch) => f(url, init);
  return { hits, ds: createDeshare({ fetch, proxy, browser: true }) };
}

describe('list (a folder that downloads as one zip)', () => {
  it('expands the zip once; fetchMedia(entry) reads the held member with no second download', async () => {
    const { hits, ds } = setup();
    const files = await ds.list(FOLDER);
    expect(files.map((f) => f.path)).toEqual(['a.mp3', 'abs.mp3', 'live/b.mp3', 'notes.html']); // dirs and climbing paths dropped
    expect(files[2]).toMatchObject({ name: 'b.mp3', size: ID3.length, read: 'direct' });
    expect(JSON.stringify(files)).not.toContain('SECRETKEY');
    expect(hits).toHaveLength(1);
    const got = await ds.fetchMedia(files[2]!);
    expect(got).toMatchObject({ family: 'audio', type: 'audio/mpeg', name: 'b.mp3', size: ID3.length });
    expect(new Uint8Array(await got.blob.arrayBuffer())).toEqual(ID3);
    await expect(ds.fetchMedia(files[3]!)).rejects.toMatchObject({ code: 'not-media' }); // a page is not audio
    expect(hits).toHaveLength(1);
  });

  it('recursive: false stays at the top', async () => {
    expect((await setup().ds.list(FOLDER, { recursive: false })).map((f) => f.path)).toEqual(['a.mp3', 'abs.mp3', 'notes.html']);
  });

  it('without a proxy in a page: needs-proxy', async () => {
    const err = await createDeshare({ fetch: (async () => new Response('')) as typeof fetch, browser: true }).list(FOLDER).catch((e) => e);
    expect(err.code).toBe('needs-proxy');
  });

  it('a zip that expands past maxArchiveBytes is too-large', async () => {
    const big = () => zipSync({ 'x.bin': new Uint8Array(100_000) });
    const ds = createDeshare({ fetch: (async () => new Response(big() as BodyInit)) as typeof fetch, proxy: (u, i, f) => f(u, i), browser: true, maxArchiveBytes: 1000 });
    expect(await ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'too-large' });
  });

  it('a body that is not a zip is bad-response; a refusal is refused', async () => {
    expect(await setup(() => strToU8('not a zip at all, just text')).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'bad-response' });
    expect(await setup(() => new Uint8Array(), 403).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'refused' });
  });

  it('a dropped expansion says to list again', async () => {
    const store = memoryArchiveStore(10); // smaller than one expansion: only the newest is kept
    const { fetch } = { fetch: (async () => new Response(zip() as BodyInit)) as typeof globalThis.fetch };
    const ds = createDeshare({ fetch, proxy: (u, i, f) => f(u, i), browser: true, archives: store });
    const first = await ds.list(FOLDER);
    await ds.list(FOLDER); // keep=1: the first is evicted
    expect(await ds.fetchMedia(first[0]!).catch((e) => e)).toMatchObject({ code: 'not-found' });
  });
});

describe('expandZip hardening', () => {
  it('thousands of small files in one chunk do not overflow the stack', async () => {
    const files = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`d/f${i}.mp3`, ID3]));
    const got = await setup(() => zipSync(files)).ds.list(FOLDER);
    expect(got).toHaveLength(5000);
  });
  it('a truncated zip is bad-response, never a partial listing', async () => {
    const full = zipSync({ 'a.mp3': ID3, 'b.mp3': ID3 }, { level: 0 });
    for (const cut of [60, 80, full.length - 5]) {
      expect(await setup(() => full.slice(0, cut)).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'bad-response' });
    }
  });
  it('a body cut short inside a stored inner zip is bad-response, not that zip\'s end record (review of #14)', async () => {
    const inner = zipSync({ 'x.mp3': ID3 }, { level: 0 });
    const outer = zipSync({ 'a.mp3': ID3, 'inner.zip': inner, 'b.mp3': new Uint8Array(400) }, { level: 0 });
    // cut 10 bytes past the inner zip's end record: that record sits in the last 64 KB, but not at the end
    const innerEnd = outer.findIndex((_, i) => outer[i] === 0x50 && outer[i + 1] === 0x4b && outer[i + 2] === 5 && outer[i + 3] === 6);
    expect(innerEnd).toBeLessThan(outer.length - 22);
    for (const cut of [outer.slice(0, innerEnd + 22 + 10), outer.slice(0, innerEnd + 22)]) { // past it, and exactly at its end
      expect(await setup(() => cut).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'bad-response' });
    }
  });
  it('a body cut just after a stored inner zip64 archive is bad-response too', async () => {
    // Python's zipfile: a.mp3, inner.zip (stored, with zip64 end records), b.mp3
    const outer = Uint8Array.from(atob('UEsDBBQAAAAAALhxiF09HQ6QDgAAAA4AAAAFAAAAYS5tcDNJRDMEAAAAAAAAAAAAAFBLAwQUAAAAAAC4cYhdqMsKrMYAAADGAAAACQAAAGlubmVyLnppcFBLAwQUAAAAAAC4cYhdPR0OkA4AAAAOAAAABQAAAHgubXAzSUQzBAAAAAAAAAAAAABQSwECFAMUAAAAAAC4cYhdPR0OkA4AAAAOAAAABQAAAAAAAAAAAAAAgAEAAAAAeC5tcDNQSwYGLAAAAAAAAAAtAC0AAAAAAAAAAAABAAAAAAAAAAEAAAAAAAAAMwAAAAAAAAAxAAAAAAAAAFBLBgcAAAAAZAAAAAAAAAABAAAAUEsFBgAAAAABAAEAMwAAADEAAAAAAFBLAwQUAAAAAAC4cYhdrKZx0pQBAACUAQAABQAAAGIubXAzSUQzBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQSwECFAMUAAAAAAC4cYhdPR0OkA4AAAAOAAAABQAAAAAAAAAAAAAAgAEAAAAAYS5tcDNQSwECFAMUAAAAAAC4cYhdqMsKrMYAAADGAAAACQAAAAAAAAAAAAAAgAExAAAAaW5uZXIuemlwUEsBAhQDFAAAAAAAuHGIXaymcdKUAQAAlAEAAAUAAAAAAAAAAAAAAIABHgEAAGIubXAzUEsFBgAAAAADAAMAnQAAANUCAAAAAA=='), (c) => c.charCodeAt(0));
    const innerEnd = outer.findIndex((_, i) => outer[i] === 0x50 && outer[i + 1] === 0x4b && outer[i + 2] === 5 && outer[i + 3] === 6);
    expect(innerEnd).toBeLessThan(outer.length - 22);
    expect((await setup(() => outer).ds.list(FOLDER)).map((e) => e.name).sort()).toEqual(['a.mp3', 'b.mp3', 'inner.zip']);
    for (const cut of [outer.slice(0, innerEnd + 22), outer.slice(0, innerEnd + 22 + 10)]) {
      expect(await setup(() => cut).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'bad-response' });
    }
  });
  it('a whole zip64 archive lists, with or without the longest comment, and its cuts are bad-response', async () => {
    // Python's zipfile with ZIP_FILECOUNT_LIMIT = 0: a.mp3, zip64 end records
    const z64 = Uint8Array.from(atob('UEsDBBQAAAAAAAAAIQDsOXYHDgAAAA4AAAAFAAAAYS5tcDNJRDMEAAAAAAAAAQIDBFBLAQIUAxQAAAAAAAAAIQDsOXYHDgAAAA4AAAAFAAAAAAAAAAAAAACAAQAAAABhLm1wM1BLBgYsAAAAAAAAAC0ALQAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAAAzAAAAAAAAADEAAAAAAAAAUEsGBwAAAABkAAAAAAAAAAEAAABQSwUGAAAAAAEAAQAzAAAAMQAAAAAA'), (c) => c.charCodeAt(0));
    const commented = new Uint8Array(z64.length + 65_535); commented.set(z64);
    commented[z64.length - 2] = 0xff; commented[z64.length - 1] = 0xff; // comment length 65,535, then the comment
    for (const whole of [z64, commented]) {
      expect((await setup(() => whole).ds.list(FOLDER)).map((e) => e.name)).toEqual(['a.mp3']);
    }
    for (const cut of [z64.slice(0, z64.length - 1), z64.slice(0, z64.length - 22), z64.slice(0, z64.length - 42), commented.slice(0, -1)]) {
      expect(await setup(() => cut).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'bad-response' });
    }
  });
  it('a body cut after an inner zip64 whose locator lands on another inner zip64 record is bad-response', async () => {
    // Python's zipfile: a.mp3, inner1.zip and inner2.zip (stored, zip64; inner2 padded so its locator's
    // offset points at inner1's zip64 end record), b.mp3; cut right after inner2's end record
    const cut = Uint8Array.from(atob('UEsDBBQAAAAAAAAAISjsOXYHDgAAAA4AAAAFAAAAYS5tcDNJRDMEAAAAAAAAAQIDBFBLAwQUAAAAAAAAACEoawxC3sYAAADGAAAACgAAAGlubmVyMS56aXBQSwMEFAAAAAAAAAAhKOw5dgcOAAAADgAAAAUAAAB4Lm1wM0lEMwQAAAAAAAABAgMEUEsBAhQDFAAAAAAAAAAhKOw5dgcOAAAADgAAAAUAAAAAAAAAAAAAAIABAAAAAHgubXAzUEsGBiwAAAAAAAAALQAtAAAAAAAAAAAAAQAAAAAAAAABAAAAAAAAADMAAAAAAAAAMQAAAAAAAABQSwYHAAAAAGQAAAAAAAAAAQAAAFBLBQYAAAAAAQABADMAAAAxAAAAAABQSwMEFAAAAAAAAAAhKN8drYgfAQAAHwEAAAoAAABpbm5lcjIuemlwUEsDBBQAAAAAAAAAIShG92zKZwAAAGcAAAAFAAAAeS5tcDNJRDMEAAAAAAAAAQIDBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUEsBAhQDFAAAAAAAAAAhKEb3bMpnAAAAZwAAAAUAAAAAAAAAAAAAAIABAAAAAHkubXAzUEsGBiwAAAAAAAAALQAtAAAAAAAAAAAAAQAAAAAAAAABAAAAAAAAADMAAAAAAAAAigAAAAAAAABQSwYHAAAAAL0AAAAAAAAAAQAAAFBLBQYAAAAAAQABADMAAACKAAAAAAA='), (c) => c.charCodeAt(0));
    expect(await setup(() => cut).ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'bad-response' });
  });
  it('bytes after a zip\'s end record are allowed (as before #14)', async () => {
    const full = zipSync({ 'a.mp3': ID3 }, { level: 0 });
    const withTrailer = new Uint8Array(full.length + 3); withTrailer.set(full);
    expect((await setup(() => withTrailer).ds.list(FOLDER)).map((e) => e.name)).toEqual(['a.mp3']);
  });
  it('a repeated path keeps one entry (the last); a leading slash is dropped; an empty folder lists as none', async () => {
    const got = await setup(() => zipSync({ './a.mp3': new Uint8Array([1]), 'a.mp3': ID3, '/top.mp3': ID3 })).ds.list(FOLDER);
    expect(got.map((f) => [f.path, f.size])).toEqual([['a.mp3', ID3.length], ['top.mp3', ID3.length]]);
    expect(await setup(() => zipSync({ 'only/': new Uint8Array(0) })).ds.list(FOLDER)).toEqual([]);
  });
  it('a page inside the folder is refused as media with words about the file, not a URL; accept html allows it', async () => {
    const { ds } = setup();
    const page = (await ds.list(FOLDER)).find((f) => f.path === 'notes.html')!;
    const err = await ds.fetchMedia(page).catch((e) => e);
    expect(err.message).toContain('notes.html');
    expect(err.message).not.toContain('valid URL');
    expect(await ds.fetchMedia(page, { accept: ['html'] })).toMatchObject({ family: 'html' });
  });
  it('compressed bytes over the cap are too-large even when nothing expands', async () => {
    const ds = createDeshare({ fetch: (async () => new Response(zip() as BodyInit)) as typeof fetch, proxy: (u, i, f) => f(u, i), browser: true, maxArchiveBytes: 50 });
    expect(await ds.list(FOLDER).catch((e) => e)).toMatchObject({ code: 'too-large' });
  });
});

describe('safeMemberPath', () => {
  it('keeps plain paths; refuses directories, climbing, absolute and drive paths', () => {
    expect(safeMemberPath('a/b.mp3')).toBe('a/b.mp3');
    expect(safeMemberPath('a\\b.mp3')).toBe('a/b.mp3');
    expect(safeMemberPath('/x')).toBe('x');
    for (const bad of ['d/', '../x', 'a/../x', 'C:/x', 'a\u0000b']) expect(safeMemberPath(bad)).toBeUndefined();
  });
});
