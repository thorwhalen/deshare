/**
 * OneDrive and SharePoint share links: recognised, and refused on purpose.
 *
 * There is no measured contract for them yet, and a share link fetched as is answers with an HTML
 * page, so passing one through as a plain URL would store a web page as if it were the file.
 * Refusing says so. The candidate rule to measure (unverified) is the anonymous shares endpoint,
 * `https://api.onedrive.com/v1.0/shares/u!<base64url of the link>/root/content`.
 */
import type { Adapter, Resolved } from '../types';

const ONEDRIVE_HOSTS = ['1drv.ms', 'onedrive.live.com'];
const SHORT = /^\/([a-zA-Z])\//;
const SHAREPOINT = /^\/:([a-zA-Z]):\//;

const REASON = 'OneDrive and SharePoint share links are recognised but not resolved yet: fetched as is they answer with a web page, not the file.';

function resolveOneDrive(url: URL, { input }: { input: string }): Resolved | undefined {
  const host = url.hostname.toLowerCase();
  let marker: string | undefined;
  if (ONEDRIVE_HOSTS.includes(host)) marker = host === '1drv.ms' ? SHORT.exec(url.pathname)?.[1] : undefined;
  else if (host.endsWith('.sharepoint.com')) {
    const m = SHAREPOINT.exec(url.pathname);
    if (!m) return undefined;
    marker = m[1];
  } else return undefined;
  return { input, provider: 'onedrive', kind: marker?.toLowerCase() === 'f' ? 'folder' : 'unknown', read: 'none', downloadEndpoint: false, reason: REASON };
}

export const onedrive: Adapter = { id: 'onedrive', resolve: resolveOneDrive };
