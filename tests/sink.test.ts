import { describe, expect, it } from 'vitest';
import { createDeshare, DeshareError, sniff, sniffedFromMime } from '../src';

const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
const HTML = new TextEncoder().encode('<!DOCTYPE html><html><body>Sign in</body></html>');
const URL_ = 'https://example.com/a';

/** A fetch answering with `body` cut into `size`-byte chunks. */
const chunked = (body: Uint8Array, size: number, headers: Record<string, string> = {}) =>
  (async () => {
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (at >= body.length) return c.close();
        c.enqueue(body.slice(at, at + size));
        at += size;
      },
    });
    return new Response(stream, { status: 200, headers });
  }) as unknown as typeof fetch;

/** A sink recording what it was given, and how it ended. */
function recordingSink() {
  const got: Uint8Array[] = [];
  const state = { closed: false, aborted: undefined as unknown };
  const stream = new WritableStream<Uint8Array>({
    write: (c) => void got.push(c),
    close: () => void (state.closed = true),
    abort: (e) => void (state.aborted = e ?? 'aborted'),
  });
  const bytes = () => Uint8Array.from(got.flatMap((c) => [...c]));
  return { stream, state, bytes, got };
}

describe('fetchMedia sink', () => {
  it('streams the bytes to the sink, closes it, and returns no blob', async () => {
    const body = new Uint8Array([...ID3, ...new Uint8Array(500).fill(7)]);
    const s = recordingSink();
    const got = await createDeshare({ fetch: chunked(body, 50), browser: false }).fetchMedia(URL_, { sink: s.stream });
    expect(got).toMatchObject({ family: 'audio', type: 'audio/mpeg', size: body.length });
    expect('blob' in got).toBe(false);
    expect(s.bytes()).toEqual(body);
    expect(s.state.closed).toBe(true);
  });

  it('writes nothing, and aborts the sink, when the head says it is a web page', async () => {
    const s = recordingSink();
    const err = await createDeshare({ fetch: chunked(HTML, 10), browser: false }).fetchMedia(URL_, { sink: s.stream }).catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
    expect(err.code).toBe('not-media');
    expect(s.got).toHaveLength(0);
    expect(s.state.aborted).toBeDefined();
    expect(s.state.closed).toBe(false);
  });

  it('stops past maxBytes mid-stream and aborts the sink', async () => {
    const body = new Uint8Array([...ID3, ...new Uint8Array(1000)]);
    const s = recordingSink();
    const err = await createDeshare({ fetch: chunked(body, 100), browser: false }).fetchMedia(URL_, { sink: s.stream, maxBytes: 300 }).catch((e) => e);
    expect(err.code).toBe('too-large');
    expect(s.state.aborted).toBeDefined();
  });

  it('refuses a sink that is already locked', async () => {
    const s = recordingSink();
    s.stream.getWriter();
    const err = await createDeshare({ fetch: chunked(ID3, 50), browser: false }).fetchMedia(URL_, { sink: s.stream }).catch((e) => e);
    expect(err.code).toBe('unsupported');
  });

  it('without a sink the blob is still returned', async () => {
    const got = await createDeshare({ fetch: chunked(ID3, 5), browser: false }).fetchMedia(URL_);
    expect(got.blob.size).toBe(ID3.length);
  });
});

describe('fetchMedia sniff', () => {
  it('hands a custom sniffer sniffBytes bytes (or the whole short body), awaits it, and trusts its verdict', async () => {
    const body = new Uint8Array(300).fill(1);
    const seen: number[] = [];
    const sniffer = async (head: Uint8Array) => (seen.push(head.length), sniffedFromMime('audio/x-weird'));
    const got = await createDeshare({ fetch: chunked(body, 40), browser: false }).fetchMedia(URL_, { sniff: sniffer, sniffBytes: 128 });
    expect(seen).toEqual([128]);
    expect(got).toMatchObject({ family: 'audio', type: 'audio/x-weird' });
    const short: number[] = [];
    await createDeshare({ fetch: chunked(ID3, 5), browser: false }).fetchMedia(URL_, { sniff: (h) => (short.push(h.length), sniff(h)), sniffBytes: 4096 });
    expect(short).toEqual([ID3.length]);
  });

  it('a custom sniffer can fall back to the built-in one', async () => {
    const got = await createDeshare({ fetch: chunked(ID3, 50), browser: false }).fetchMedia(URL_, { sniff: async (b) => sniff(b) });
    expect(got.family).toBe('audio');
  });

  it('rejects a bad sniffBytes', async () => {
    const err = await createDeshare({ fetch: chunked(ID3, 50), browser: false }).fetchMedia(URL_, { sniffBytes: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(DeshareError);
  });

  it('sniffedFromMime maps a MIME type to a family', () => {
    expect(sniffedFromMime('Video/MP4; codecs=x')).toEqual({ family: 'video', type: 'video/mp4' });
    expect(sniffedFromMime('application/x-foo')).toEqual({ family: 'unknown', type: 'application/x-foo' });
  });
});
