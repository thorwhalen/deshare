/**
 * iCloud Drive share links: `https://www.icloud.com/iclouddrive/<shareId>#<name>`.
 *
 * The link carries no download URL; Apple's CloudKit endpoint finds it. Measured 2026-12-04 (see
 * docs/research/share-links-in-the-browser.md):
 * - `POST ckdatabasews.icloud.com/.../public/records/resolve` with `{"shortGUIDs":[{"value":"<id>"}]}` and
 *   `Content-Type: text/plain` (a CORS "simple" request: no preflight) answers `200` with
 *   `Access-Control-Allow-Origin: *`. A file's record holds `fileContent.downloadURL` (with a `${f}` placeholder for the
 *   file name), its name (`encryptedBasename`, base64 of UTF-8, and `extension`); a folder's record has no `fileContent`;
 *   an unknown link is `200` with `serverErrorCode: NOT_FOUND`.
 * - The download URL (`*.icloud-content.com`) answers `Range` with `206` and echoes the page's origin; it
 *   does not expose `Content-Disposition`/`Content-Range` to a page, so the name comes from the record.
 * - **It expires about 15 minutes after it is issued** (its own `e` parameter): resolve at the moment of use
 *   (`play`, `fetchMedia`) and do not keep a resolved link's `download` around.
 *
 * So a file is `read: direct`, with no proxy. Folders need a signed-in account and are refused.
 */
import type { Adapter, Context, Resolved } from '../types';
import { DeshareError } from '../types';
import { request } from '../http';
import { onHost } from '../urls';

const HOSTS = ['icloud.com', 'www.icloud.com'];
const ROUTE = /^\/iclouddrive\/([A-Za-z0-9_-]+)\/?$/i;
const RESOLVE_URL = 'https://ckdatabasews.icloud.com/database/1/com.apple.cloudkit/production/public/records/resolve';
const FOLDER_REASON = 'This iCloud Drive link is a folder: Apple lists a shared folder only to a signed-in account, so its files cannot be reached from here. Share one file for a link to it.';

interface CloudKitResolved {
  serverErrorCode?: string;
  reason?: string;
  requireAppleLogin?: boolean;
  rootRecord?: { fields?: Record<string, { value?: unknown }> };
}

function resolveICloud(url: URL, { input }: { input: string }): Resolved | undefined {
  if (!HOSTS.some((h) => onHost(url.hostname.toLowerCase(), h))) return undefined;
  const id = ROUTE.exec(url.pathname)?.[1];
  if (!id) return undefined;
  const hint = url.hash.length > 1 ? safeDecode(url.hash.slice(1)) : undefined;
  return {
    input, provider: 'icloud', kind: 'unknown', id, name: hint, read: 'direct', downloadEndpoint: true,
    reason: 'An iCloud Drive link carries no download URL: Apple says where the file is when asked (inspect, play, fetchMedia).',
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
    const bin = atob(raw.padEnd(Math.ceil(raw.length / 4) * 4, '='));
    name = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
  const ext = fields.extension?.value;
  return typeof ext === 'string' && ext && !name.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${name}.${ext}` : name;
}

async function icloudInspect(link: Resolved, ctx: Context, { signal }: { signal?: AbortSignal }): Promise<Resolved> {
  if (!link.id) return link;
  const res = await request(
    ctx.fetch,
    RESOLVE_URL,
    { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ shortGUIDs: [{ value: link.id }] }), signal },
    'icloud',
  );
  if (!res.ok) throw new DeshareError('bad-response', `Apple answered ${res.status} when asked where this iCloud link points.`, { provider: 'icloud', status: res.status });
  const answer = (await res.json().catch(() => undefined)) as { results?: CloudKitResolved[] } | undefined;
  const r = answer?.results?.[0];
  if (!r) throw new DeshareError('bad-response', 'Apple gave no answer for this iCloud link.', { provider: 'icloud' });
  if (r.serverErrorCode === 'NOT_FOUND') throw new DeshareError('not-found', 'Apple says there is nothing at this iCloud link (it may have been unshared).', { provider: 'icloud', status: 404 });
  if (r.requireAppleLogin) throw new DeshareError('refused', 'This iCloud link needs an Apple sign-in.', { provider: 'icloud' });
  const fields = r.rootRecord?.fields ?? {};
  const content = fields.fileContent?.value as { downloadURL?: unknown } | undefined;
  const template = typeof content?.downloadURL === 'string' ? content.downloadURL : undefined;
  if (!template) {
    if (r.rootRecord) return { ...link, kind: 'folder', read: 'none', downloadEndpoint: false, reason: FOLDER_REASON };
    throw new DeshareError('bad-response', r.reason ?? 'Apple answered with something this version does not understand.', { provider: 'icloud' });
  }
  const name = recordName(fields) ?? link.name;
  const download = template.replace('${f}', () => encodeURIComponent(name ?? 'download'));
  return { ...link, kind: 'file', name, play: download, download, read: 'direct', downloadEndpoint: true, reason: undefined };
}

async function icloudName(link: Resolved, ctx: Context, opts: { signal?: AbortSignal }): Promise<string> {
  if (link.name) return link.name;
  const r = await icloudInspect(link, ctx, opts);
  if (r.kind === 'folder') throw new DeshareError('unsupported', FOLDER_REASON, { provider: 'icloud' });
  return r.name ?? 'iCloud file';
}

export const icloud: Adapter = { id: 'icloud', resolve: resolveICloud, inspect: icloudInspect, name: icloudName };
