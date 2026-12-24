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
  it('accepts any letter case and a trailing slash', () => {
    expect(resolve('https://www.icloud.com/iCloudDrive/abc123/').provider).toBe('icloud');
  });
  it('refuses other icloud.com pages, with a reason; a published calendar is a file', async () => {
    for (const page of ['https://www.icloud.com/photos/', 'https://share.icloud.com/photos/0abc']) {
      expect(resolve(page)).toMatchObject({ provider: 'icloud', kind: 'unknown', read: 'none', reason: expect.stringContaining('web page') });
      await expect(createDeshare().play(page)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('web page') });
    }
    expect(resolve('https://p01-caldav.icloud.com/published/2/abc').provider).toBe('http');
  });
  it('redacts the share id', () => {
    expect(redact(LINK)).not.toContain('0abcDEF_ghi');
    expect(redact(LINK)).toContain('/iclouddrive/');
  });
});

describe('iCloud Drive: asking Apple (at the moment of use, never stored)', () => {
  it('play POSTs a simple (text/plain) request and gives the download URL built from the record', async () => {
    const { fn, calls } = fakeFetch(fileRecord());
    const url = await createDeshare({ fetch: fn, browser: true }).play(LINK);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe('POST');
    expect(new Headers(calls[0]!.init.headers).get('content-type')).toBe('text/plain');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ shortGUIDs: [{ value: '0abcDEF_ghi-JKLmnopqrstu' }] });
    expect(url).toBe('https://cvws.icloud-content.com/B/AbCd/S%C3%A9ance.mp3?o=OO&e=1796421389&r=RR&s=SS');
  });

  it('every use asks again: a Resolved never holds the expiring URL', async () => {
    const { fn, calls } = fakeFetch(fileRecord());
    const ds = createDeshare({ fetch: fn, browser: true });
    const r = await ds.inspect(LINK);
    expect(r.download).toBeUndefined();
    expect(r.play).toBeUndefined();
    await ds.play(r);
    await ds.play(r);
    await ds.fetchMedia(r);
    expect(calls.filter((c) => c.url.startsWith('https://ckdatabasews')).length).toBe(3);
  });

  it('does not double the extension, and reads url-safe base64 names', async () => {
    const urlSafe = b64('Ünï?>>').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(urlSafe).toMatch(/[-_]/);
    const rec = fileRecord('take.MP3', 'mp3');
    expect(await createDeshare({ fetch: fakeFetch(rec).fn }).name('https://www.icloud.com/iclouddrive/abc1')).toBe('take.MP3');
    const rec2 = fileRecord();
    (rec2.results[0]!.rootRecord.fields.encryptedBasename as { value: string }).value = urlSafe;
    (rec2.results[0]!.rootRecord.fields.extension as { value: string }).value = '';
    expect(await createDeshare({ fetch: fakeFetch(rec2).fn }).name('https://www.icloud.com/iclouddrive/abc1')).toBe('Ünï?>>');
  });

  it('a name that is a dot segment cannot alter the download path', async () => {
    const rec = fileRecord('..', '');
    expect(await createDeshare({ fetch: fakeFetch(rec).fn }).play(LINK)).toContain('/B/AbCd/download?');
  });

  it('fetchMedia reads the content host directly (no proxy) and names the file from the record', async () => {
    const { fn, calls } = fakeFetch(fileRecord());
    const got = await createDeshare({ fetch: fn, browser: true }).fetchMedia(LINK);
    expect(got).toMatchObject({ family: 'audio', name: 'Séance.mp3', size: ID3.length });
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['ckdatabasews.icloud.com', 'cvws.icloud-content.com']);
  });

  it('name asks Apple for the real name; the lossy fragment is only the fallback when Apple cannot be reached', async () => {
    expect(await createDeshare({ fetch: fakeFetch(fileRecord()).fn }).name(LINK)).toBe('Séance.mp3');
    const offline = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
    expect(await createDeshare({ fetch: offline }).name(LINK)).toBe('My_Song');
    expect((await createDeshare({ fetch: offline }).name('https://www.icloud.com/iclouddrive/abc1').catch((e) => e)).code).toBe('network');
  });

  it('a folder (record type structure) is refused with the reason; any other record without a file says so honestly', async () => {
    const err = await createDeshare({ fetch: fakeFetch(folderRecord).fn }).fetchMedia(LINK).catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/signed-in/);
    const other = await createDeshare({ fetch: fakeFetch({ results: [{ rootRecord: { recordType: 'content', fields: {} } }] }).fn }).fetchMedia(LINK).catch((e) => e);
    expect(other.code).toBe('unsupported');
    expect(other.message).not.toMatch(/folder/);
  });

  it('Apple\'s answers map to codes, and its wording (which can echo the share id) is never copied', async () => {
    const code = async (body: unknown) => (await createDeshare({ fetch: fakeFetch(body).fn }).fetchMedia(LINK).catch((e) => e)) as DeshareError;
    const cases: [unknown, string][] = [
      [{ results: [{ serverErrorCode: 'NOT_FOUND', reason: 'Cannot resolve shortGUID 0abcDEF' }] }, 'not-found'],
      [{ results: [{ requireAppleLogin: true }] }, 'refused'],
      [{ results: [{ serverErrorCode: 'ACCESS_DENIED', reason: 'denied 0abcDEF' }] }, 'refused'],
      [{ results: [{ serverErrorCode: 'THROTTLED' }] }, 'refused'],
      [{ results: [] }, 'bad-response'],
      [{ nonsense: true }, 'bad-response'],
    ];
    for (const [body, want] of cases) {
      const e = await code(body);
      expect(e.code).toBe(want);
      expect(e.message).not.toContain('0abcDEF');
    }
  });

  it('an HTTP error from Apple: 429 is refused, others bad-response', async () => {
    const status = (n: number) => (async () => new Response('', { status: n })) as unknown as typeof fetch;
    expect((await createDeshare({ fetch: status(429) }).fetchMedia(LINK).catch((e) => e)).code).toBe('refused');
    expect((await createDeshare({ fetch: status(500) }).fetchMedia(LINK).catch((e) => e)).code).toBe('bad-response');
  });

  it('a failed lookup is a DeshareError, never a raw TypeError', async () => {
    const err = await createDeshare({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch }).fetchMedia(LINK).catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('network');
  });
});
