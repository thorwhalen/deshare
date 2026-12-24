/**
 * Google Drive and Google Workspace links: files, folders, documents, and Drive API media URLs.
 *
 * Measured 2026-11-28: the Drive API (`www.googleapis.com/drive/v3`) answers CORS for any origin and
 * allows the `X-Goog-Api-Key` header, so a page lists a folder shared "anyone with the link" and
 * reads its files directly, given an API key. That key should be a **browser key**: restricted by
 * HTTP referrer to the app's origin and to the Drive API, which is how Google means a key that
 * ships in a page to be protected. The plain download endpoints (`drive.google.com/uc`,
 * `drive.usercontent.google.com/download`) send no CORS header: without a key, a file can be
 * played by a media element but read only through a proxy.
 *
 * The key is applied at use (`sign`): in the query for `play` (a media element cannot send headers),
 * in the `X-Goog-Api-Key` header for `read`. Resource keys (links shared before 2021) travel in the
 * documented `X-Goog-Drive-Resource-Keys: <id>/<key>` header for reads (not yet measured live); a
 * `play` URL cannot carry a header, so such a file plays from the usercontent endpoint instead.
 *
 * Folders have no download URL: listing one is `files.list` with `'<id>' in parents`, following
 * shortcuts and skipping native Google files (Docs, Sheets: not downloadable as they are).
 */
import type { Adapter, Context, Entry, Keys, ListOptions, Resolved, Use } from '../types';
import { DeshareError } from '../types';
import { setQueryParam } from '../urls';

export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const NATIVE_MIME = 'application/vnd.google-apps.';
const DRIVE_HOSTS = ['drive.google.com', 'drive.usercontent.google.com'];
const WORKSPACE_HOST = 'docs.google.com';
const API_HOST = 'www.googleapis.com';
const ID = /^[\w-]{10,}$/;

/** The account's domain that older links of an organisation carry in front: `/a/example.com/file/d/...`. */
const DOMAIN_PREFIX = /^\/a\/[^/]+(?=\/)/;
/** The one form that is neither a share link nor a page: a file's picture, served as an image. */
const THUMBNAIL_PATH = /^\/(?:u\/\d+\/)?thumbnail\/?$/;
const FILE_PATH = /^\/(?:u\/\d+\/)?file\/d\/([\w-]+)/;
const FOLDER_PATH = /^\/drive\/(?:u\/\d+\/)?(?:mobile\/)?folders\/([\w-]+)/;
/** The folder forms that carry the id in the query, old and embedded. */
const FOLDER_VIEW = /\/(?:embedded)?folderview\/?$/;
const OPEN_PATH = /^\/(?:u\/\d+\/)?open\/?$/;
const DIRECT_PATH = /^\/(?:u\/\d+\/)?(?:uc|download)\/?$/;
const API_FILE_PATH = /^\/drive\/v3\/files\/([\w-]+)$/;
const WORKSPACE_APP = /^\/(document|spreadsheets|presentation|forms|drawings)\/(?:u\/\d+\/)?d\/(e\/)?([\w-]+)/;
const WORKSPACE_DIRECT = /\/(?:export|pub[a-z]*|gviz)(?:\/|$)/;

const NEEDS_KEY = 'Google Drive lets other web pages read a file or list a folder only through its API, which needs a Google API key.';

/** A Drive file's bytes through the API, key-free (`sign` adds the key at use). */
export function driveMediaUrl(fileId: string): string {
  return `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
}

/** The plain download endpoint of a file: plays in a media element; no CORS. */
function usercontentUrl(fileId: string, resourceKey?: string): string {
  const url = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download`;
  return resourceKey ? setQueryParam(url, 'resourcekey', resourceKey) : url;
}

function fileLink(input: string, id: string, keys: Keys, resourceKey?: string): Resolved {
  const base = { input, provider: 'gdrive', kind: 'file', id, resourceKey, downloadEndpoint: true } as const;
  const play = keys.google && !resourceKey ? driveMediaUrl(id) : usercontentUrl(id, resourceKey);
  return keys.google
    ? { ...base, play, download: driveMediaUrl(id), read: 'key' }
    : { ...base, play, download: usercontentUrl(id, resourceKey), read: 'proxy', reason: `${NEEDS_KEY} Without one, only a proxy can read it.` };
}

function folderLink(input: string, id: string, keys: Keys, resourceKey?: string): Resolved {
  return {
    input, provider: 'gdrive', kind: 'folder', id, resourceKey, read: keys.google ? 'key' : 'none', downloadEndpoint: false,
    reason: keys.google ? 'A Drive folder has no download of its own: list it, then read its files.' : `A Drive folder has no download of its own; ${NEEDS_KEY}`,
  };
}

function resolveDrive(url: URL, { keys, input }: { keys: Keys; input: string }): Resolved | undefined {
  const host = url.hostname.toLowerCase();
  const q = url.searchParams;
  const resourceKey = q.get('resourcekey') ?? undefined;

  if (host === API_HOST) {
    const id = API_FILE_PATH.exec(url.pathname)?.[1];
    if (!id || q.get('alt') !== 'media') return undefined;
    // A Drive API media URL (what a listing's entries play from): key-free; `sign` adds the key.
    return { input, provider: 'gdrive', kind: 'file', id, play: url.href, download: url.href, read: keys.google ? 'key' : 'none', downloadEndpoint: true, reason: keys.google ? undefined : NEEDS_KEY };
  }
  if (host === WORKSPACE_HOST) {
    if (DIRECT_PATH.test(url.pathname) && q.get('id')) return fileLink(input, q.get('id')!, keys, resourceKey);
    const app = WORKSPACE_APP.exec(url.pathname);
    if (!app) return undefined;
    const published = Boolean(app[2]); // /d/e/<publish id>/pub: a published page, not a file id
    if (published || WORKSPACE_DIRECT.test(url.pathname)) {
      return { input, provider: 'gdrive', kind: 'file', id: published ? undefined : app[3], play: url.href, download: url.href, read: 'proxy', downloadEndpoint: false, reason: 'Google serves exports and published documents without CORS headers: a page reads one only through a proxy.' };
    }
    return {
      input, provider: 'gdrive', kind: 'document', id: app[3], read: 'none', downloadEndpoint: false,
      reason: `Google ${app[1]} documents are not files: they must be exported, and the format is yours to choose (paste the …/export?format=<fmt> or …/pub link instead).`,
    };
  }
  if (!DRIVE_HOSTS.includes(host)) return undefined;

  const path = url.pathname.replace(DOMAIN_PREFIX, '');
  const folder = FOLDER_PATH.exec(path)?.[1] ?? (FOLDER_VIEW.test(path) ? q.get('id') : null);
  if (folder) {
    if (!ID.test(folder)) return { input, provider: 'gdrive', kind: 'unknown', read: 'none', downloadEndpoint: false, reason: 'This Google Drive link does not name a folder.' };
    return folderLink(input, folder, keys, resourceKey);
  }
  const fileId = FILE_PATH.exec(path)?.[1] ?? (DIRECT_PATH.test(path) ? q.get('id') : null);
  if (fileId && ID.test(fileId)) return fileLink(input, fileId, keys, resourceKey);
  const openId = OPEN_PATH.test(path) ? q.get('id') : null;
  if (openId && ID.test(openId)) {
    // `open?id=` names a file or a folder alike: only Drive can say which (`inspect`).
    return { input, provider: 'gdrive', kind: 'unknown', id: openId, resourceKey, read: keys.google ? 'key' : 'none', downloadEndpoint: false, reason: 'This Google Drive link may be a file or a folder: Drive says which when asked (inspect).' };
  }
  if (THUMBNAIL_PATH.test(path)) return undefined;
  // Anything else on these hosts (My Drive, a search, a sign-in) is a web page, not a file.
  return { input, provider: 'gdrive', kind: 'unknown', read: 'none', downloadEndpoint: false, reason: 'This Google Drive address is a web page, not a share link to a file (/file/d/…) or a folder (/drive/folders/…).' };
}

function signDrive(url: string, use: Use, target: { id?: string; resourceKey?: string }, keys: Keys): { url: string; headers?: Record<string, string> } {
  if (!url.startsWith(`${DRIVE_API}/`)) return { url }; // the usercontent endpoint takes no key
  if (!keys.google) throw new DeshareError('needs-key', NEEDS_KEY, { provider: 'gdrive' });
  if (use === 'play') return { url: setQueryParam(url, 'key', keys.google) };
  const headers: Record<string, string> = { 'X-Goog-Api-Key': keys.google };
  if (target.id && target.resourceKey) headers['X-Goog-Drive-Resource-Keys'] = `${target.id}/${target.resourceKey}`;
  return { url, headers };
}

/** Google's error reasons, in words a person can act on (the key itself is never named). */
const REASONS: Record<string, string> = {
  SERVICE_DISABLED: 'the Drive API is not enabled for the key’s Google Cloud project (enable it, then wait a few minutes)',
  accessNotConfigured: 'the Drive API is not enabled for the key’s Google Cloud project (enable it, then wait a few minutes)',
  API_KEY_INVALID: 'the Google API key is not valid',
  keyInvalid: 'the Google API key is not valid',
  API_KEY_SERVICE_BLOCKED: 'the Google API key is restricted to other APIs (allow the Drive API on it)',
  API_KEY_HTTP_REFERRER_BLOCKED: 'the Google API key does not allow this web page (add its address to the key’s website restrictions)',
  API_KEY_IP_ADDRESS_BLOCKED: 'the Google API key does not allow this address',
  ACCESS_DENIED: 'the Google API key may not read Drive (enable the Drive API for its project, and allow it in the key’s API restrictions), or the item is not shared with anyone who has the link',
  notFound: 'nothing at this link, or it is not shared with anyone who has the link',
  downloadQuotaExceeded: 'this file was downloaded too often lately (Google’s download quota); try again later',
  fileNotDownloadable: 'this is a native Google document, which has to be exported, not downloaded',
  cannotDownloadFile: 'the owner does not allow downloading this file',
  rateLimitExceeded: 'Google Drive’s rate limit was reached; try again in a minute',
  userRateLimitExceeded: 'Google Drive’s rate limit was reached; try again in a minute',
};

/** The DeshareError a Drive error answer means: its reason codes only, never the request or the key. */
async function driveRefusal(res: Response): Promise<DeshareError> {
  let err: { status?: string; details?: { reason?: string }[]; errors?: { reason?: string }[] } = {};
  try {
    err = ((await res.json()) as { error?: typeof err }).error ?? {};
  } catch {
    /* not JSON */
  }
  const codes = [...(err.details ?? []).map((d) => d?.reason ?? ''), ...(err.errors ?? []).map((d) => d?.reason ?? ''), err.status ?? ''];
  const code = codes.find((c) => c in REASONS);
  const opts = { provider: 'gdrive', status: res.status };
  if (code) return new DeshareError(code === 'notFound' ? 'not-found' : 'refused', `Google Drive refused: ${REASONS[code]}.`, opts);
  if (res.status === 404 || res.status === 410) return new DeshareError('not-found', `Google Drive refused: ${REASONS.notFound}.`, opts);
  if ([400, 401, 403, 429].includes(res.status)) return new DeshareError('refused', 'Google Drive refused (is it shared with anyone who has the link, and may the key read Drive?).', opts);
  return new DeshareError('bad-response', `Google Drive answered ${res.status}.`, opts);
}

async function driveGet<T>(path: string, params: Record<string, string>, ctx: Context, target: { id?: string; resourceKey?: string }, signal?: AbortSignal): Promise<T> {
  const url = `${DRIVE_API}/${path}?${new URLSearchParams(params)}`;
  const res = await ctx.read({ provider: 'gdrive', download: url, read: 'key', ...target }, { signal });
  if (!res.ok) throw await driveRefusal(res);
  try {
    return (await res.json()) as T;
  } catch (e) {
    throw new DeshareError('bad-response', 'Google Drive sent an answer that is not JSON.', { provider: 'gdrive', cause: e });
  }
}

interface DriveFile {
  id: string; name: string; mimeType?: string; size?: string; modifiedTime?: string; resourceKey?: string;
  shortcutDetails?: { targetId?: string; targetMimeType?: string; targetResourceKey?: string };
}

async function driveInspect(link: Resolved, ctx: Context, { signal }: { signal?: AbortSignal }): Promise<Resolved> {
  if (link.kind !== 'unknown' || !link.id) return link;
  const meta = await driveGet<DriveFile>(`files/${encodeURIComponent(link.id)}`, { fields: 'id, name, mimeType, resourceKey', supportsAllDrives: 'true' }, ctx, link, signal);
  const resourceKey = link.resourceKey ?? meta.resourceKey;
  const refined = meta.mimeType === FOLDER_MIME ? folderLink(link.input, link.id, ctx.keys, resourceKey) : fileLink(link.input, link.id, ctx.keys, resourceKey);
  return { ...refined, name: meta.name };
}

async function driveName(link: Resolved, ctx: Context, { signal }: { signal?: AbortSignal }): Promise<string> {
  if (!link.id) throw new DeshareError('unsupported', link.reason ?? 'This Google link names no file or folder.', { provider: 'gdrive' });
  const meta = await driveGet<{ name?: string }>(`files/${encodeURIComponent(link.id)}`, { fields: 'name', supportsAllDrives: 'true' }, ctx, link, signal);
  return meta.name || (link.kind === 'folder' ? 'Drive folder' : 'Drive file');
}

async function driveList(link: Resolved, ctx: Context, { recursive = true, signal }: ListOptions): Promise<Entry[]> {
  const folder = link.kind === 'unknown' ? await driveInspect(link, ctx, { signal }) : link;
  if (folder.kind !== 'folder' || !folder.id) throw new DeshareError('unsupported', (folder.kind === 'unknown' && folder.reason) || 'Only a Google Drive folder link can be listed.', { provider: 'gdrive' });
  const out: Entry[] = [];
  const seen = new Set<string>();
  const walk = async (folderId: string, resourceKey: string | undefined, prefix: string): Promise<void> => {
    if (seen.has(folderId) || !ID.test(folderId)) return; // a shortcut loop, or an odd id
    seen.add(folderId);
    let pageToken = '';
    do {
      const params: Record<string, string> = {
        q: `'${folderId}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, resourceKey, shortcutDetails)',
        pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      };
      if (pageToken) params.pageToken = pageToken;
      const page = await driveGet<{ files?: DriveFile[]; nextPageToken?: string }>('files', params, ctx, { id: folderId, resourceKey }, signal);
      for (const f of page.files ?? []) {
        const path = `${prefix}${f.name.replace(/\//g, '_')}`;
        const sc = f.mimeType === SHORTCUT_MIME ? f.shortcutDetails : undefined;
        const id = sc?.targetId ?? f.id;
        const mime = sc ? sc.targetMimeType : f.mimeType;
        const rk = sc ? sc.targetResourceKey : f.resourceKey;
        if (mime === FOLDER_MIME) {
          if (recursive) await walk(id, rk, `${path}/`);
        } else if (mime?.startsWith(NATIVE_MIME) || !ID.test(id ?? '')) {
          continue; // a native Google document (export only), or an odd id
        } else {
          out.push({
            provider: 'gdrive', path, name: f.name, id, resourceKey: rk, size: f.size ? Number(f.size) : undefined, modified: f.modifiedTime, type: mime,
            play: rk ? usercontentUrl(id, rk) : driveMediaUrl(id), download: driveMediaUrl(id), read: 'key',
          });
        }
      }
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);
  };
  await walk(folder.id, folder.resourceKey, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export const gdrive: Adapter = { id: 'gdrive', resolve: resolveDrive, inspect: driveInspect, sign: signDrive, refusal: driveRefusal, list: driveList, name: driveName };
