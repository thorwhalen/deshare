import { describe, expect, it } from 'vitest';
import { createDeshare, DeshareError, redact, resolve } from '../src';

const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
const LINK = 'https://www.icloud.com/iclouddrive/0abcDEF_ghi-JKLmnopqrstu#My_Song';
const CONTENT = 'https://cvws.icloud-content.com/B/AbCd/${f}?o=OO&e=1796421389&r=RR&s=SS';
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

const fileRecord = (name = 'Séance', ext = 'mp3') => ({
  results: [{ rootRecord: { fields: { encryptedBasename: { value: b64(name) }, extension: { value: ext }, fileContent: { value: { downloadURL: CONTENT, size: 14 } } } } }],
});
const folderRecord = { results: [{ rootRecord: { recordType: 'structure', fields: { encryptedBasename: { value: b64('stuff') } } } }] };

function fakeFetch(resolveBody: unknown, { bytes = ID3 }: { bytes?: Uint8Array } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url.startsWith('https://ckdatabasews.icloud.com/')) return new Response(JSON.stringify(resolveBody), { status: 200 });
    if (url.startsWith('https://cvws.icloud-content.com/')) return new Response(bytes as BodyInit, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;
  return { fn, calls };
}

describe('iCloud Drive: resolve (pure)', () => {
  it('recognises the link, keeps the share id, takes the fragment as a name hint', () => {
    expect(resolve(LINK)).toMatchObject({ provider: 'icloud', kind: 'unknown', id: '0abcDEF_ghi-JKLmnopqrstu', name: 'My_Song', read: 'direct' });
    expect(resolve('https://icloud.com/iclouddrive/abc123')).toMatchObject({ provider: 'icloud', name: undefined });
  });
  it('leaves other icloud.com pages to the plain URL adapter', () => {
    expect(resolve('https://www.icloud.com/photos/').provider).not.toBe('icloud');
  });
  it('redacts the share id', () => {
    expect(redact(LINK)).not.toContain('0abcDEF_ghi');
    expect(redact(LINK)).toContain('/iclouddrive/');
  });
});

describe('iCloud Drive: asking Apple', () => {
  it('inspect POSTs a simple (text/plain) request and finds the file, its name and a download URL', async () => {
    const { fn, calls } = fakeFetch(fileRecord());
    const r = await createDeshare({ fetch: fn, browser: true }).inspect(LINK);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe('POST');
    expect(new Headers(calls[0]!.init.headers).get('content-type')).toBe('text/plain');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ shortGUIDs: [{ value: '0abcDEF_ghi-JKLmnopqrstu' }] });
    expect(r).toMatchObject({ kind: 'file', name: 'Séance.mp3', read: 'direct' });
    expect(r.download).toBe('https://cvws.icloud-content.com/B/AbCd/S%C3%A9ance.mp3?o=OO&e=1796421389&r=RR&s=SS');
    expect(r.play).toBe(r.download);
  });

  it('does not double the extension', async () => {
    const { fn } = fakeFetch(fileRecord('take.MP3', 'mp3'));
    expect((await createDeshare({ fetch: fn, browser: true }).inspect(LINK)).name).toBe('take.MP3');
  });

  it('play asks Apple, then gives the URL; in a browser with no proxy', async () => {
    const { fn } = fakeFetch(fileRecord());
    expect(await createDeshare({ fetch: fn, browser: true }).play(LINK)).toContain('cvws.icloud-content.com/');
  });

  it('fetchMedia reads the content host directly (no proxy) and names the file from the record', async () => {
    const { fn, calls } = fakeFetch(fileRecord());
    const got = await createDeshare({ fetch: fn, browser: true }).fetchMedia(LINK);
    expect(got).toMatchObject({ family: 'audio', name: 'Séance.mp3', size: ID3.length });
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['ckdatabasews.icloud.com', 'cvws.icloud-content.com']);
  });

  it('name uses the fragment hint without a request, else asks', async () => {
    const a = fakeFetch(fileRecord());
    expect(await createDeshare({ fetch: a.fn }).name(LINK)).toBe('My_Song');
    expect(a.calls).toHaveLength(0);
    const b = fakeFetch(fileRecord());
    expect(await createDeshare({ fetch: b.fn }).name('https://www.icloud.com/iclouddrive/abc123')).toBe('Séance.mp3');
  });

  it('a folder is refused with the reason', async () => {
    const { fn } = fakeFetch(folderRecord);
    const ds = createDeshare({ fetch: fn });
    expect(await ds.inspect(LINK)).toMatchObject({ kind: 'folder', read: 'none' });
    const err = await ds.fetchMedia(LINK).catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/signed-in/);
  });

  it('an unshared or unknown link is not-found; one that needs a login is refused; no secret in messages', async () => {
    const nf = await createDeshare({ fetch: fakeFetch({ results: [{ serverErrorCode: 'NOT_FOUND', reason: 'Cannot resolve shortGUID' }] }).fn }).fetchMedia(LINK).catch((e) => e);
    expect(nf.code).toBe('not-found');
    const login = await createDeshare({ fetch: fakeFetch({ results: [{ requireAppleLogin: true }] }).fn }).fetchMedia(LINK).catch((e) => e);
    expect(login.code).toBe('refused');
    for (const e of [nf, login]) expect(e.message).not.toContain('0abcDEF');
  });

  it('a failed lookup is a DeshareError, never a raw TypeError', async () => {
    const err = await createDeshare({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch }).fetchMedia(LINK).catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('network');
  });
});
