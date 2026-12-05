/**
 * deshare: turn a pasted share link (Dropbox, Google Drive, a plain media URL) into what a web page
 * can actually use: a URL a media element plays, a URL `fetch()` reads, a folder's files, or the
 * checked bytes, and, when the browser cannot, the reason and what would make it work (a proxy, a key).
 *
 * ```ts
 * import { resolve } from 'deshare';
 * resolve('https://www.dropbox.com/scl/fo/…?rlkey=…&dl=0').kind   // 'archive'
 * ```
 *
 * Configure once with `createDeshare({ fetch, proxy, keys, adapters })`.
 */
import { createDeshare } from './deshare';

export { createDeshare, DFLT_MAX_BYTES } from './deshare';
export type { Deshare, DeshareOptions, FetchMediaOptions, FetchedMedia, FetchedToSink, Target } from './deshare';
export { defaultAdapters, dropbox, gdrive, icloud, onedrive, http, driveMediaUrl, DRIVE_API } from './adapters';
export { proxyVia, proxyRedirect } from './proxy';
export { sniff, sniffedFromMime } from './sniff';
export type { MediaFamily, Sniffed } from './sniff';
export { memoryArchiveStore } from './zip';
export type { ArchiveStore, Member } from './zip';
export { parseFeed, parseOembed, discoverLinks } from './feed';
export type { Embed, Enclosure, Feed, FeedItem } from './feed';
export { redact } from './urls';
export { DeshareError } from './types';
export type { Adapter, AsyncOptions, Context, DeshareErrorCode, Entry, Keys, LinkKind, ListOptions, Proxy, ReadAccess, Resolved, Use } from './types';

const plain = createDeshare();

/** `resolve` on a default instance (no keys, no proxy): pure, needs no configuration. */
export const resolve = (link: string) => plain.resolve(link);
