/**
 * iCloud Drive share links: `https://www.icloud.com/iclouddrive/<shareId>#<name>`.
 *
 * The link carries no download URL; Apple's CloudKit endpoint finds it (`Adapter.locate`, so every `play` and
 * `fetchMedia` asks afresh and a stored `Resolved` never holds an expired URL). Measured 2026-12-04 (see
 * docs/research/share-links-in-the-browser.md):
 * - `POST ckdatabasews.icloud.com/.../public/records/resolve` with `{"shortGUIDs":[{"value":"<id>"}]}` and
 *   `Content-Type: text/plain` (a CORS "simple" request: no preflight) answers `200` with
 *   `Access-Control-Allow-Origin: *`. A file's record holds `fileContent.downloadURL` (with a `${f}` placeholder for the
 *   file name), its name (`encryptedBasename`, base64 of UTF-8, and `extension`); a folder's record has no `fileContent`;
 *   an unknown link is `200` with `serverErrorCode: NOT_FOUND`.
 * - The download URL (`*.icloud-content.com`) answers `Range` with `206` and echoes the page's origin; it
 *   does not expose `Content-Disposition`/`Content-Range` to a page, so the name comes from the record.
 * - **It expires about 15 minutes after it is issued** (its own `e` parameter): resolve at the moment of use
 *   (`play`, `fetchMedia`): a resolved link never holds the URL, by design.
 *
 * So a file is `read: direct`, with no proxy. Folders need a signed-in account and are refused.
 */
import type { Adapter, Context, Resolved } from '../types';
import { DeshareError } from '../types';
import { request } from '../http';
import { onHost } from '../urls';

const HOSTS = ['icloud.com', 'www.icloud.com'];
/** Hosts whose every address is a web page (a published calendar, say, is a file on another subdomain). */
const PAGE_HOSTS = [...HOSTS, 'share.icloud.com'];
const ROUTE = /^\/iclouddrive\/([A-Za-z0-9_-]+)\/?$/i;
const RESOLVE_URL = 'https://ckdatabasews.icloud.com/database/1/com.apple.cloudkit/production/public/records/resolve';
const FOLDER_REASON = 'This iCloud Drive link is a folder: Apple lists a shared folder only to a signed-in account, so its files cannot be reached from here. Share one file for a link to it.';

interface CloudKitResolved {
  serverErrorCode?: string;
  reason?: string;
  requireAppleLogin?: boolean;
  rootRecord?: { recordType?: string; fields?: Record<string, { value?: unknown }> };
}

function resolveICloud(url: URL, { input }: { input: string }): Resolved | undefined {
  const host = url.hostname.toLowerCase();
  if (!HOSTS.some((h) => onHost(host, h))) return undefined;
  const id = ROUTE.exec(url.pathname)?.[1];
  if (!id) {
    if (!PAGE_HOSTS.includes(host)) return undefined;
    return { input, provider: 'icloud', kind: 'unknown', read: 'none', downloadEndpoint: false, reason: 'This iCloud address is a web page, not an iCloud Drive share link (/iclouddrive/…).' };
  }
  const hint = url.hash.length > 1 ? safeDecode(url.hash.slice(1)) : undefined;
  return {
    input, provider: 'icloud', kind: 'unknown', id, name: hint, read: 'direct', downloadEndpoint: true,
    reason: 'An iCloud Drive link carries no download URL: Apple says where the file is when asked (play, fetchMedia).',
  };
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The file name of a record: its base64 `encryptedBasename`, with the `extension` when the name lacks it. */
function recordName(fields: Record<string, { value?: unknown }>): string | undefined {
  const raw = fields.encryptedBasename?.value;
  if (typeof raw !== 'string') return undefined;
  let name: string;
  try {
    const std = raw.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(std.padEnd(Math.ceil(std.length / 4) * 4, '='));
    name = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
  const ext = fields.extension?.value;
  return typeof ext === 'string' && ext && !name.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${name}.${ext}` : name;
}

/** A name safe to put in the download URL's path: never empty, never a dot segment. */
const pathName = (name: string | undefined) => (!name || name === '.' || name === '..' ? 'download' : name);

/**
 * Ask Apple where the file is. Called at the moment of use and never stored in a `Resolved`: the answer
 * expires in about 15 minutes. A folder (or anything that is not one downloadable file) is refused.
 */
async function icloudLocate(link: Resolved, ctx: Context, { signal }: { signal?: AbortSignal }): Promise<{ play: string; download: string; name?: string; read: 'direct' }> {
  const provider = 'icloud';
  if (!link.id) throw new DeshareError('unsupported', link.reason ?? 'This iCloud link carries no share id.', { provider });
  const res = await request(
    ctx.fetch,
    RESOLVE_URL,
    { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ shortGUIDs: [{ value: link.id }] }), signal },
    provider,
  );
  if (!res.ok) {
    const code = res.status === 429 || res.status === 503 ? 'refused' : 'bad-response';
    throw new DeshareError(code, `Apple answered ${res.status} when asked where this iCloud link points.`, { provider, status: res.status });
  }
  const answer = (await res.json().catch(() => undefined)) as { results?: CloudKitResolved[] } | undefined;
  const r = answer?.results?.[0];
  if (!r || typeof r !== 'object') throw new DeshareError('bad-response', 'Apple gave no answer for this iCloud link.', { provider });
  // Apple's own wording is never copied into a message (it can echo the share id).
  const code = r.serverErrorCode;
  if (code === 'NOT_FOUND') throw new DeshareError('not-found', 'Apple says there is nothing at this iCloud link (it may have been unshared).', { provider, status: 404 });
  if (r.requireAppleLogin || code === 'ACCESS_DENIED' || code === 'AUTHENTICATION_REQUIRED') throw new DeshareError('refused', 'This iCloud link is not open to anyone with the link (it needs an Apple sign-in).', { provider });
  if (code === 'THROTTLED' || code === 'RETRY_LATER') throw new DeshareError('refused', 'Apple is limiting requests right now; try again in a moment.', { provider });
  const fields = r.rootRecord?.fields ?? {};
  const content = fields.fileContent?.value as { downloadURL?: unknown } | undefined;
  const template = typeof content?.downloadURL === 'string' ? content.downloadURL : undefined;
  if (!template) {
    if (r.rootRecord?.recordType === 'structure') throw new DeshareError('unsupported', FOLDER_REASON, { provider });
    throw new DeshareError('unsupported', 'This iCloud item has no single file to download (a package, or a file still uploading).', { provider });
  }
  const name = recordName(fields) ?? link.name;
  const download = template.replace('${f}', () => encodeURIComponent(pathName(name)));
  return { play: download, download, name, read: 'direct' };
}

/** The file's real name (Apple's record); the link's `#fragment`, which Apple makes lossy, only when Apple cannot be asked. */
async function icloudName(link: Resolved, ctx: Context, opts: { signal?: AbortSignal }): Promise<string> {
  try {
    return (await icloudLocate(link, ctx, opts)).name ?? link.name ?? 'iCloud file';
  } catch (e) {
    if (link.name && e instanceof DeshareError && e.code === 'network') return link.name;
    throw e;
  }
}

export const icloud: Adapter = { id: 'icloud', resolve: resolveICloud, locate: icloudLocate, name: icloudName };
