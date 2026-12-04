/**
 * Dropbox share links: files (`/scl/fi/`, legacy `/s/`) and folders (`/scl/fo/`, legacy `/sh/`),
 * plus the direct hosts (`dl.dropbox.com`, `*.dl.dropboxusercontent.com`).
 *
 * Measured 2026-11-28 (see docs/research/share-links-in-the-browser.md):
 * - for folders and legacy `/s/` links, `www.dropbox.com/...?dl=1` answers `302` with **no** `Access-Control-Allow-Origin`, so `fetch()`
 *   from a page fails at the first hop: reading needs a proxy (`read: 'proxy'`).
 * - The redirect's target on `*.dl.dropboxusercontent.com` allows any origin and exposes
 *   `Content-Disposition`; a folder's answer is a zip of the whole folder, and ignores `Range`.
 * - A media element follows the redirect without CORS, so a file link with `raw=1` plays.
 * - Measured 2026-12-04: for a *file* link (`/scl/fi/`), swapping the host for `dl.dropboxusercontent.com`
 *   (same path and query) answers `200`/`206` directly with `Access-Control-Allow-Origin: *`, `Range`
 *   support and an exposed `Content-Disposition`, and its preflight allows `Range`. So a file link
 *   is `read: 'direct'` with no proxy. (Folder links and legacy `/s/` links are not covered: `/s/` is unmeasured.)
 *
 * Every query parameter but `dl`/`raw` is kept byte for byte: `rlkey` is the link's bearer secret.
 */
import type { Adapter, Context, Resolved } from '../types';
import { DeshareError } from '../types';
import { lastSegment, onHost, setQueryParam } from '../urls';
import { filenameOf } from '../http';

const DROPBOX_HOSTS = ['dropbox.com', 'www.dropbox.com'];
/** Hosts that serve the bytes themselves (and allow any origin). */
const CONTENT_HOSTS = ['dl.dropboxusercontent.com', 'www.dropboxusercontent.com'];
const FILE_PATHS = ['/scl/fi/', '/s/'];
const FOLDER_PATHS = ['/scl/fo/', '/sh/'];
const SHARE_NAMESPACES = ['/scl/', '/s/', '/sh/'];

const NEEDS_PROXY =
  'Dropbox answers a share link with a redirect that other web pages may not follow (no CORS header), so reading its bytes from a page needs a proxy.';

function resolveDropbox(url: URL, { input }: { input: string }): Resolved | undefined {
  const href = url.href;
  const host = url.hostname.toLowerCase();
  if (CONTENT_HOSTS.some((h) => onHost(host, h))) {
    // Already the content host (a link copied from a download): it allows other pages.
    const zip = url.pathname.startsWith('/zip_download_get/');
    return {
      input, provider: 'dropbox', kind: zip ? 'archive' : 'file', name: zip ? undefined : lastSegment(url), play: zip ? undefined : href, download: href,
      read: 'direct', downloadEndpoint: !url.pathname.startsWith('/cd/0/inline'),
      reason: zip ? 'A Dropbox folder download: one zip of the whole folder.' : undefined,
    };
  }
  if (host === 'dl.dropbox.com') {
    // The legacy direct form: the same redirect as dl=1 on www, so the same CORS answer.
    return { input, provider: 'dropbox', kind: 'file', name: lastSegment(url), play: href, download: href, read: 'proxy', downloadEndpoint: true, reason: NEEDS_PROXY };
  }
  if (!DROPBOX_HOSTS.includes(host)) return undefined;
  const path = url.pathname;
  if (path.startsWith('/scl/fi/')) {
    // The content host serves the same path directly and allows any origin (measured 2026-12-04).
    // Built explicitly: a port, userinfo, scheme or fragment of the pasted link must not carry over.
    const swapped = new URL(`https://dl.dropboxusercontent.com${url.pathname}${url.search}`);
    // Re-serialising the query could re-encode the bearer `rlkey`, so touch it only when `raw` is there.
    if (swapped.searchParams.has('raw')) swapped.searchParams.delete('raw');
    return {
      input, provider: 'dropbox', kind: 'file', name: lastSegment(url),
      play: setQueryParam(href, 'raw', '1'), download: setQueryParam(swapped.href, 'dl', '1'),
      read: 'direct', downloadEndpoint: true,
    };
  }
  if (FILE_PATHS.some((p) => path.startsWith(p))) {
    return {
      input, provider: 'dropbox', kind: 'file', name: lastSegment(url),
      play: setQueryParam(href, 'raw', '1'), download: setQueryParam(href, 'dl', '1'),
      read: 'proxy', downloadEndpoint: true, reason: NEEDS_PROXY,
    };
  }
  if (FOLDER_PATHS.some((p) => path.startsWith(p))) {
    const preview = url.searchParams.get('preview');
    // A folder link's path carries no name; the zip's Content-Disposition does (see `name`).
    return {
      input, provider: 'dropbox', kind: 'archive', download: setQueryParam(href, 'dl', '1'), read: 'proxy', downloadEndpoint: true,
      reason: preview
        ? `This link shows one file (${preview}) inside a shared folder; Dropbox gives such a file no link of its own, so it is the whole folder's zip. Share the file itself for a link to it. ${NEEDS_PROXY}`
        : `A Dropbox folder link downloads as one zip of the whole folder; its files have no links of their own. ${NEEDS_PROXY}`,
    };
  }
  if (SHARE_NAMESPACES.some((p) => path.startsWith(p))) {
    return {
      input, provider: 'dropbox', kind: 'unknown', read: 'none', downloadEndpoint: false,
      reason: 'This Dropbox link is not a file (/scl/fi/, /s/) or folder (/scl/fo/, /sh/) share link.',
    };
  }
  return undefined;
}

/** The shared file's or folder's name, from the download's `Content-Disposition` (only the headers are read). */
async function dropboxName(link: Resolved, ctx: Context, { signal }: { signal?: AbortSignal }): Promise<string> {
  const strip = (n: string) => (link.kind === 'archive' ? n.replace(/\.zip$/i, '') : n);
  if (link.name) return strip(link.name);
  if (!link.download) throw new DeshareError('unsupported', link.reason ?? 'This Dropbox link has nothing to download.', { provider: 'dropbox' });
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await ctx.read(link, { signal: controller.signal });
    controller.abort(); // the headers are all we need: never download the folder for its name
    if (!res.ok) throw new DeshareError(res.status === 404 ? 'not-found' : 'refused', `Dropbox answered ${res.status} for this link (is it shared with anyone who has it?).`, { provider: 'dropbox', status: res.status });
    const name = filenameOf(res.headers);
    return name ? strip(name) : link.kind === 'archive' ? 'Dropbox folder' : 'Dropbox file';
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export const dropbox: Adapter = { id: 'dropbox', resolve: resolveDropbox, name: dropboxName };
