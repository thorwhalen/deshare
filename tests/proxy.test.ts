import { describe, expect, it } from 'vitest';
import { createDeshare, DeshareError, proxyRedirect } from '../src';

const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
const CONTENT = 'https://abc.dl.dropboxusercontent.com/cd/0/get/x/file';

type Call = { url: string; init: RequestInit };
function fakeFetch(table: Record<string, () => Response>) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const hit = Object.keys(table).find((k) => url.startsWith(k));
    if (!hit) throw new TypeError('Failed to fetch');
    return table[hit]!();
  }) as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('proxyRedirect', () => {
  it('asks the server only for the location, then reads that URL with the caller\'s init', async () => {
    const { fn, calls } = fakeFetch({ '/r?url=': json({ location: CONTENT }), [CONTENT]: () => new Response(ID3 as BodyInit) });
    const ctrl = new AbortController();
    const res = await proxyRedirect('/r')('https://dl.dropbox.com/s/a/x.mp3?dl=1', { headers: { range: 'bytes=0-9' }, signal: ctrl.signal }, fn);
    expect(res.status).toBe(200);
    expect(calls[0]!.url).toBe('/r?url=' + encodeURIComponent('https://dl.dropbox.com/s/a/x.mp3?dl=1'));
    expect(new Headers(calls[0]!.init.headers).has('range')).toBe(false); // the lookup carries no Range
    expect(calls[0]!.init.signal).toBe(ctrl.signal);
    expect(calls[1]!.url).toBe(CONTENT);
    expect(new Headers(calls[1]!.init.headers).get('range')).toBe('bytes=0-9');
  });

  it('an abort while the lookup body is read is the abort, not a bad answer', async () => {
    const ctrl = new AbortController();
    const fn = (async () => ({ ok: true, json: async () => { ctrl.abort(new Error('stop')); throw new SyntaxError('x'); } })) as unknown as typeof fetch;
    await expect(proxyRedirect('/r')('https://dl.dropbox.com/s/a/x', { signal: ctrl.signal }, fn)).rejects.toThrow();
  });

  it('a non-JSON 200 answer is a 502; the param and an endpoint with a query are honoured', async () => {
    const { fn, calls } = fakeFetch({ '/r?k=1&link=': () => new Response('<html>', { status: 200 }) });
    expect((await proxyRedirect('/r?k=1', { param: 'link' })('https://dl.dropbox.com/s/a/x', {}, fn)).status).toBe(502);
    expect(calls[0]!.url).toBe('/r?k=1&link=' + encodeURIComponent('https://dl.dropbox.com/s/a/x'));
  });

  it('a network failure of the lookup propagates', async () => {
    const { fn } = fakeFetch({});
    await expect(proxyRedirect('/r')('https://dl.dropbox.com/s/a/x', {}, fn)).rejects.toThrow(TypeError);
  });

  it('passes a refusal from the server on unchanged', async () => {
    const { fn, calls } = fakeFetch({ '/r?url=': () => new Response('no', { status: 403 }) });
    const res = await proxyRedirect('/r')('https://evil.example/x', {}, fn);
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it('answers 502 for a missing or non-https location, and never fetches it', async () => {
    for (const body of [{}, { location: 'http://x.test/a' }, { location: 'javascript:1' }]) {
      const { fn, calls } = fakeFetch({ '/r?url=': json(body) });
      expect((await proxyRedirect('/r')('https://dl.dropbox.com/s/a/x?dl=1', {}, fn)).status).toBe(502);
      expect(calls).toHaveLength(1);
    }
  });

  it('works as the proxy of fetchMedia for a legacy Dropbox link (and a refusal maps to an error code)', async () => {
    const { fn, calls } = fakeFetch({ '/r?url=': json({ location: CONTENT }), [CONTENT]: () => new Response(ID3 as BodyInit) });
    const ds = createDeshare({ fetch: fn, browser: true, proxy: proxyRedirect('/r') });
    const got = await ds.fetchMedia('https://dl.dropbox.com/s/a/x.mp3?rlkey=S&dl=0');
    expect(got).toMatchObject({ family: 'audio', name: 'x.mp3' });
    expect(calls.map((c) => c.url)[1]).toBe(CONTENT);
    const { fn: refuse } = fakeFetch({ '/r?url=': () => new Response('', { status: 404 }) });
    const err = await createDeshare({ fetch: refuse, browser: true, proxy: proxyRedirect('/r') }).fetchMedia('https://dl.dropbox.com/s/a/x.mp3?dl=0').catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('not-found');
  });
});
