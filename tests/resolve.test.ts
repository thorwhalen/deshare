import { describe, expect, it } from 'vitest';
import { createDeshare, redact, resolve } from '../src';
import { setQueryParam } from '../src/urls';

describe('resolve: Dropbox', () => {
  it('a folder link is an archive, read through a proxy, rlkey kept byte for byte', () => {
    const r = resolve('  https://www.dropbox.com/scl/fo/q7abc/zzhash?rlkey=a%2Bb&st=t1&dl=0 ');
    expect(r).toMatchObject({ provider: 'dropbox', kind: 'archive', read: 'proxy', downloadEndpoint: true });
    expect(r.download).toBe('https://www.dropbox.com/scl/fo/q7abc/zzhash?rlkey=a%2Bb&st=t1&dl=1');
    expect(r.play).toBeUndefined();
    expect(r.reason).toMatch(/zip/);
  });
  it('a file link plays with raw=1 and downloads with dl=1, named from its path', () => {
    const r = resolve('https://www.dropbox.com/scl/fi/a1b2/My%20Song.mp3?rlkey=zz&dl=0');
    expect(r).toMatchObject({ kind: 'file', name: 'My Song.mp3', read: 'direct' });
    expect(r.play).toBe('https://www.dropbox.com/scl/fi/a1b2/My%20Song.mp3?rlkey=zz&dl=0&raw=1');
    expect(r.download).toBe('https://dl.dropboxusercontent.com/scl/fi/a1b2/My%20Song.mp3?rlkey=zz&dl=1');
  });
  it('the content-host download drops port, userinfo, fragment and raw from the pasted link', () => {
    const r = resolve('http://u:p@dropbox.com:8443/scl/fi/a1b2/x.mp3?rlkey=zz&raw=1&dl=0#top');
    expect(r.read).toBe('direct');
    expect(r.download).toBe('https://dl.dropboxusercontent.com/scl/fi/a1b2/x.mp3?rlkey=zz&dl=1');
  });
  it('legacy /s/ and /sh/ forms', () => {
    expect(resolve('https://www.dropbox.com/s/a1/data.csv?dl=0')).toMatchObject({ kind: 'file', read: 'direct', download: 'https://dl.dropboxusercontent.com/s/a1/data.csv?dl=1' });
    expect(resolve('https://www.dropbox.com/sh/a1/b2?dl=0').kind).toBe('archive');
  });
  it('the content host passes through, readable directly', () => {
    const u = 'https://uc4a.dl.dropboxusercontent.com/cd/0/get/Ab/file';
    expect(resolve(u)).toMatchObject({ kind: 'file', read: 'direct', download: u, downloadEndpoint: true });
    expect(resolve('https://uc4a.dl.dropboxusercontent.com/cd/0/inline2/Ab/file').downloadEndpoint).toBe(false);
  });
  it('dl.dropbox.com and the content host\'s folder zip', () => {
    expect(resolve('https://dl.dropbox.com/s/a1/x.mp3')).toMatchObject({ provider: 'dropbox', kind: 'file', read: 'proxy' });
    expect(resolve('https://uc1.dl.dropboxusercontent.com/zip_download_get/Ab')).toMatchObject({ kind: 'archive', read: 'direct' });
  });
  it('a folder link with preview= is still the folder, and says so', () => {
    expect(resolve('https://www.dropbox.com/scl/fo/a/b?rlkey=x&preview=song.mp3')).toMatchObject({ kind: 'archive' });
    expect(resolve('https://www.dropbox.com/scl/fo/a/b?rlkey=x&preview=song.mp3').reason).toMatch(/one file \(song.mp3\)/);
  });
  it('input is the pasted text, never re-encoded', () => {
    const pasted = "https://WWW.dropbox.com:443/scl/fi/a/it's mine.mp3?rlkey=x";
    expect(resolve(`  ${pasted} `).input).toBe(pasted);
  });
  it('an unknown share form, or another page of Dropbox, says it is not a share link', () => {
    expect(resolve('https://www.dropbox.com/scl/xx/a')).toMatchObject({ provider: 'dropbox', kind: 'unknown', read: 'none' });
    for (const page of ['https://www.dropbox.com/home', 'https://dropbox.com/', 'https://www.dropbox.com/request/abc']) {
      const r = resolve(page);
      expect(r).toMatchObject({ provider: 'dropbox', kind: 'unknown', read: 'none', reason: expect.stringContaining('share link') });
      expect(r.play ?? r.download).toBeUndefined();
    }
    expect(resolve('https://www.dropbox.com/download?plat=lnx.x86_64')).toMatchObject({ provider: 'http', read: 'direct' });
  });
});

describe('resolve: Google Drive', () => {
  it('a file link: plays from the download endpoint, reads through a proxy without a key', () => {
    const r = resolve('https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing');
    expect(r).toMatchObject({ provider: 'gdrive', kind: 'file', id: '1AbCdEfGhIjK', read: 'proxy' });
    expect(r.play).toBe('https://drive.usercontent.google.com/download?id=1AbCdEfGhIjK&export=download');
  });
  it('with a key, a file reads through the API; the data stays key-free, playUrl adds the key', () => {
    const ds = createDeshare({ keys: { google: 'K123' } });
    const r = ds.resolve('https://drive.google.com/u/1/file/d/1AbCdEfGhIjK/view');
    expect(r.read).toBe('key');
    expect(r.download).toBe('https://www.googleapis.com/drive/v3/files/1AbCdEfGhIjK?alt=media&supportsAllDrives=true');
    expect(JSON.stringify(r)).not.toContain('K123');
    expect(ds.playUrl(r)).toBe(`${r.play}&key=K123`);
    expect(ds.playUrl(r.download!)).toContain('key=K123'); // an API media URL resolves as a Drive file too
  });
  it('a resource key stays out of the URLs; such a file plays from the usercontent endpoint', () => {
    const r = createDeshare({ keys: { google: 'K' } }).resolve('https://drive.google.com/file/d/1AbCdEfGhIjK/view?resourcekey=0-x');
    expect(r.resourceKey).toBe('0-x');
    expect(r.download).not.toContain('resourcekey');
    expect(r.play).toContain('drive.usercontent.google.com');
  });
  it('uc?id= is a file; open?id= may be a file or a folder (inspect says)', () => {
    expect(resolve('https://drive.google.com/open?id=1AbCdEfGhIjK')).toMatchObject({ kind: 'unknown', id: '1AbCdEfGhIjK' });
    expect(resolve('https://drive.google.com/uc?export=download&id=1AbCdEfGhIjK').kind).toBe('file');
  });
  it('account-indexed Workspace links and published pages', () => {
    expect(resolve('https://docs.google.com/document/u/0/d/1DoCiDxxxxxx/edit')).toMatchObject({ provider: 'gdrive', kind: 'document', id: '1DoCiDxxxxxx' });
    expect(resolve('https://docs.google.com/document/d/e/2PACX-1vAbCdEf/pub')).toMatchObject({ kind: 'file', id: undefined, downloadEndpoint: false });
  });
  it('a link that carries the account domain names the same file or folder', () => {
    expect(resolve('https://drive.google.com/a/example.com/file/d/1AbCdEfGhIjK/view')).toMatchObject({ kind: 'file', id: '1AbCdEfGhIjK' });
    expect(resolve('https://drive.google.com/a/example.com/uc?id=1AbCdEfGhIjK').kind).toBe('file');
    expect(resolve('https://drive.google.com/a/example.com/open?id=1AbCdEfGhIjK')).toMatchObject({ kind: 'unknown', id: '1AbCdEfGhIjK' });
    expect(resolve('https://drive.google.com/a/example.com/drive/folders/1FoLdErIdXyZ').kind).toBe('folder');
  });
  it('another page of Google Drive is refused, with a reason; a thumbnail is still an image', async () => {
    for (const page of ['https://drive.google.com/drive/my-drive', 'https://drive.google.com/', 'https://drive.google.com/file/d/short/view', 'https://drive.google.com/a/example.com/']) {
      expect(resolve(page)).toMatchObject({ provider: 'gdrive', kind: 'unknown', read: 'none', reason: expect.stringContaining('web page') });
      await expect(createDeshare({ keys: { google: 'K' } }).fetchMedia(page)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('web page') });
    }
    await expect(createDeshare().list('https://drive.google.com/drive/my-drive')).rejects.toMatchObject({ message: expect.stringContaining('web page') });
    await expect(createDeshare().list('https://docs.google.com/document/d/e/2PACX-abc/pub')).rejects.toMatchObject({ message: expect.stringContaining('folder link') });
    for (const path of ['thumbnail', 'thumbnail/', 'u/0/thumbnail']) expect(resolve(`https://drive.google.com/${path}?id=1AbCdEfGhIjK&sz=w400`)).toMatchObject({ provider: 'http', read: 'direct' });
    expect(resolve('https://drive.google.com/uc/?id=1AbCdEfGhIjK').kind).toBe('file');
    expect(resolve('https://drive.google.com/folderview?id=1FoLdErIdXyZ')).toMatchObject({ kind: 'folder', id: '1FoLdErIdXyZ' });
  });
  it('a folder: listable with a key, read none without', () => {
    const link = 'https://drive.google.com/drive/u/0/folders/1FoLdErIdXyZ?usp=sharing';
    expect(resolve(link)).toMatchObject({ kind: 'folder', id: '1FoLdErIdXyZ', read: 'none' });
    expect(createDeshare({ keys: { google: 'K' } }).resolve(link).read).toBe('key');
  });
  it('a Workspace document is refused until an export is chosen', () => {
    expect(resolve('https://docs.google.com/spreadsheets/d/1ShEeTiDxx/edit')).toMatchObject({ kind: 'document', read: 'none' });
    const exp = 'https://docs.google.com/spreadsheets/d/1ShEeTiDxx/export?format=csv';
    expect(resolve(exp)).toMatchObject({ kind: 'file', download: exp, downloadEndpoint: false });
  });
});

describe('resolve: others', () => {
  it('OneDrive is recognised and refused', () => {
    expect(resolve('https://1drv.ms/f/s!AbCd')).toMatchObject({ provider: 'onedrive', kind: 'folder', read: 'none' });
    expect(resolve('https://contoso-my.sharepoint.com/:v:/g/personal/x/EaB').provider).toBe('onedrive');
    expect(resolve('https://contoso.sharepoint.com/sites/x/clip.mp4').provider).toBe('http');
  });
  it('a plain URL passes through, named from its path', () => {
    expect(resolve('https://example.com/a/b%20c.ogg?x=1')).toMatchObject({ provider: 'http', kind: 'file', name: 'b c.ogg', read: 'direct', play: 'https://example.com/a/b%20c.ogg?x=1' });
  });
  it('never throws: not a web address, a half-typed escape, a throwing adapter', () => {
    expect(resolve('hello')).toMatchObject({ provider: 'unknown', read: 'none' });
    expect(resolve('ftp://x/y').reason).toMatch(/https/);
    expect(resolve('https://www.dropbox.com/scl/fi/a/x.mp3?%zz=1&%').kind).toBe('file');
    const ds = createDeshare({ adapters: [{ id: 'bad', resolve: () => { throw new Error('boom'); } }] });
    expect(ds.resolve('https://x.test/')).toMatchObject({ provider: 'bad', read: 'none' });
  });
  it('an added adapter is tried first', () => {
    const ds = createDeshare({
      adapters: [{ id: 'mine', resolve: (u) => (u.hostname === 'my.host' ? { input: u.href, provider: 'mine', kind: 'file', read: 'direct', downloadEndpoint: false, download: `${u.href}?raw=1` } : undefined) }],
    });
    expect(ds.resolve('https://my.host/x').download).toBe('https://my.host/x?raw=1');
    expect(ds.resolve('https://example.com/x').provider).toBe('unknown'); // only the adapters given
  });
});

describe('url helpers', () => {
  it('setQueryParam replaces in place and keeps the rest verbatim', () => {
    expect(setQueryParam('https://x/y?a=%2B&dl=0&b=1#h', 'dl', '1')).toBe('https://x/y?a=%2B&dl=1&b=1#h');
    expect(setQueryParam('https://x/y', 'dl', '1')).toBe('https://x/y?dl=1');
  });
  it('redact shows only known-harmless values and route words', () => {
    const s = redact('https://www.dropbox.com/scl/fo/abcdefghijklmnopqrstuvwxyz0123/k?rlkey=SECRET&st=T&authkey=A&X-Amz-Credential=C&dl=1');
    for (const secret of ['SECRET', '=T', '=A', '=C', 'abcdefghijklmnopqrstuvwxyz']) expect(s).not.toContain(secret);
    expect(s).toContain('dl=1');
    expect(redact('https://www.dropbox.com/s/q7w8e9r0t1y2u3i/x.mp3')).not.toContain('q7w8e9r0t1y2u3i');
  });
});
