/** The built-in adapters, in the order they are tried: share hosts first, the plain URL last. */
import type { Adapter } from '../types';
import { dropbox } from './dropbox';
import { gdrive } from './gdrive';
import { http } from './http';
import { icloud } from './icloud';
import { onedrive } from './onedrive';

export { dropbox, gdrive, http, icloud, onedrive };
export { driveMediaUrl, DRIVE_API } from './gdrive';

/** A fresh array each call, so a caller may add to it (`[myAdapter, ...defaultAdapters()]`). */
export const defaultAdapters = (): Adapter[] => [dropbox, gdrive, icloud, onedrive, http];
