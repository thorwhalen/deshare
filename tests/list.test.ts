import { describe, expect, it } from 'vitest';
import { createDeshare } from '../src';

const FOLDER = 'https://drive.google.com/drive/folders/1RootFolderId?usp=sharing';

function driveFetch(pages: Record<string, unknown>, calls: string[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(String(input));
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('K');
    expect(url.searchParams.has('key')).toBe(false); // the key travels in a header for reads
    const q = url.searchParams.get('q') ?? url.pathname;
    const token = url.searchParams.get('pageToken') ?? '';
    const body = pages[`${q}|${token}`];
    if (!body) return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', errors: [{ reason: 'notFound' }] } }), { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const inParents = (id: string) => `'${id}' in parents and trashed = false`;

describe('list (Google Drive)', () => {
  it('walks subfolders, follows page tokens; entries are key-free and playUrl signs them', async () => {
    const fetch = driveFetch({
      [`${inParents('1RootFolderId')}|`]: { files: [{ id: '1SubFolderIdX', name: 'live', mimeType: 'application/vnd.google-apps.folder' }, { id: '1FileAaaaaaa', name: 'b.mp3', mimeType: 'audio/mpeg', size: '123' }], nextPageToken: 'P2' },
      [`${inParents('1RootFolderId')}|P2`]: { files: [{ id: '1FileBbbbbbb', name: 'a/slash.mp3', mimeType: 'audio/mpeg', modifiedTime: '2026-01-01T00:00:00Z' }] },
      [`${inParents('1SubFolderIdX')}|`]: { files: [{ id: '1FileCcccccc', name: 'c.ogg', mimeType: 'audio/ogg' }] },
    });
    const ds = createDeshare({ fetch, keys: { google: 'K' } });
    const files = await ds.list(FOLDER);
    expect(files.map((f) => f.path)).toEqual(['a_slash.mp3', 'b.mp3', 'live/c.ogg']);
    expect(files[1]).toMatchObject({ id: '1FileAaaaaaa', size: 123, type: 'audio/mpeg' });
    expect(JSON.stringify(files)).not.toContain('K"');
    expect(ds.playUrl(files[1]!)).toBe('https://www.googleapis.com/drive/v3/files/1FileAaaaaaa?alt=media&supportsAllDrives=true&key=K');
  });

  it('recursive: false stays at the top', async () => {
    const fetch = driveFetch({ [`${inParents('1RootFolderId')}|`]: { files: [{ id: '1SubFolderIdX', name: 'live', mimeType: 'application/vnd.google-apps.folder' }, { id: '1FileAaaaaaa', name: 'b.mp3' }] } });
    expect((await createDeshare({ fetch, keys: { google: 'K' } }).list(FOLDER, { recursive: false })).map((f) => f.path)).toEqual(['b.mp3']);
  });

  it('without a key: needs-key, and no request', async () => {
    const calls: string[] = [];
    const err = await createDeshare({ fetch: driveFetch({}, calls) }).list(FOLDER).catch((e) => e);
    expect(err.code).toBe('needs-key');
    expect(calls).toEqual([]);
  });

  it('Google’s reasons become sentences a person can act on, never naming the key', async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] } }), { status: 403 })) as typeof globalThis.fetch;
    const err = await createDeshare({ fetch: fetchFn, keys: { google: 'SECRETKEY' } }).list(FOLDER).catch((e) => e);
    expect(err.code).toBe('refused');
    expect(err.message).toMatch(/website restrictions/);
    expect(err.message).not.toContain('SECRETKEY');
  });

  it('name asks files.get for the folder name', async () => {
    const fetch = driveFetch({ '/drive/v3/files/1RootFolderId|': { name: 'Field recordings' } });
    expect(await createDeshare({ fetch, keys: { google: 'K' } }).name(FOLDER)).toBe('Field recordings');
  });

  it('a plain media file is not a folder: unsupported', async () => {
    const err = await createDeshare({ fetch: (async () => new Response('x', { headers: { 'content-type': 'audio/mpeg' } })) as typeof fetch }).list('https://example.com/a.mp3').catch((e) => e);
    expect(err.code).toBe('unsupported');
  });
});

describe('Drive: shortcuts, native files, inspect, fetching an entry', () => {
  it('follows shortcuts, skips native Google files', async () => {
    const fetch = driveFetch({
      [`${inParents('1RootFolderId')}|`]: { files: [
        { id: '1ShortcutAaa', name: 'to-live', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: '1SubFolderIdX', targetMimeType: 'application/vnd.google-apps.folder' } },
        { id: '1ShortcutBbb', name: 'song.mp3', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: '1TargetFile1', targetMimeType: 'audio/mpeg' } },
        { id: '1DocIdxxxxxx', name: 'notes', mimeType: 'application/vnd.google-apps.document' },
        { id: '1RootFolderId', name: 'loop', mimeType: 'application/vnd.google-apps.folder' },
      ] },
      [`${inParents('1SubFolderIdX')}|`]: { files: [{ id: '1FileCcccccc', name: 'c.ogg', mimeType: 'audio/ogg' }] },
    });
    const files = await createDeshare({ fetch, keys: { google: 'K' } }).list(FOLDER);
    expect(files.map((f) => [f.path, f.id])).toEqual([['song.mp3', '1TargetFile1'], ['to-live/c.ogg', '1FileCcccccc']]);
  });

  it('inspect tells an open?id= folder from a file, and list accepts it', async () => {
    const fetch = driveFetch({
      '/drive/v3/files/1RootFolderId|': { id: '1RootFolderId', name: 'Tapes', mimeType: 'application/vnd.google-apps.folder' },
      [`${inParents('1RootFolderId')}|`]: { files: [{ id: '1FileAaaaaaa', name: 'b.mp3' }] },
    });
    const ds = createDeshare({ fetch, keys: { google: 'K' } });
    expect(await ds.inspect('https://drive.google.com/open?id=1RootFolderId')).toMatchObject({ kind: 'folder', name: 'Tapes' });
    expect((await ds.list('https://drive.google.com/open?id=1RootFolderId')).map((f) => f.path)).toEqual(['b.mp3']);
  });

  it('fetchMedia takes an entry: the key goes in a header, the name comes from the entry', async () => {
    const seen: Record<string, string>[] = [];
    const fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0]) as BodyInit, { headers: { 'content-type': 'audio/mpeg' } });
    }) as typeof globalThis.fetch;
    const ds = createDeshare({ fetch, keys: { google: 'K' }, browser: true });
    const entry = { provider: 'gdrive', path: 'a/b.mp3', name: 'b.mp3', id: '1FileAaaaaaa', play: 'https://www.googleapis.com/drive/v3/files/1FileAaaaaaa?alt=media&supportsAllDrives=true', download: 'https://www.googleapis.com/drive/v3/files/1FileAaaaaaa?alt=media&supportsAllDrives=true', read: 'key' };
    const got = await ds.fetchMedia(entry);
    expect(got).toMatchObject({ name: 'b.mp3', family: 'audio' });
    expect(seen[0]!['x-goog-api-key']).toBe('K');
  });

  it('a Drive refusal on a download says Google’s reason (the download quota)', async () => {
    const fetch = (async () => new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'downloadQuotaExceeded' }] } }), { status: 403 })) as typeof globalThis.fetch;
    const err = await createDeshare({ fetch, keys: { google: 'K' } }).fetchMedia('https://drive.google.com/file/d/1FileAaaaaaa/view').catch((e) => e);
    expect(err).toMatchObject({ code: 'refused', status: 403 });
    expect(err.message).toMatch(/download quota/);
  });
});

describe('name (Dropbox)', () => {
  it('reads the zip’s Content-Disposition and stops there', async () => {
    let aborted = false;
    const fetchFn = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; });
      return new Response('PK', { headers: { 'content-disposition': 'attachment; filename="field recordings.zip"' } });
    }) as typeof globalThis.fetch;
    expect(await createDeshare({ fetch: fetchFn, browser: false }).name('https://www.dropbox.com/scl/fo/a/b?rlkey=x&dl=0')).toBe('field recordings');
    expect(aborted).toBe(true);
  });
  it('in a browser without a proxy: needs-proxy', async () => {
    expect((await createDeshare({ browser: true }).name('https://www.dropbox.com/scl/fo/a/b?rlkey=x').catch((e) => e)).code).toBe('needs-proxy');
  });
});
