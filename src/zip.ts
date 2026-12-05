/**
 * Expanding a zip a provider serves for a whole folder (a Dropbox folder link), in memory, with
 * fflate's streaming unzip: the body is read chunk by chunk, so a page never holds the zip and its
 * expansion at once, and the total expanded size is capped (a zip bomb stops at `maxBytes`).
 *
 * `ArchiveStore` is where the expanded members are kept between `list` and `fetchMedia`: the host of
 * such a zip ignores `Range`, so listing and then fetching a member must not download the zip twice.
 * The default holds a few archives in memory; a page that expects big folders passes a store of its
 * own (OPFS, IndexedDB) with the same four methods.
 */
import { Unzip, UnzipInflate } from 'fflate';
import { DeshareError } from './types';

/** One file of an expanded zip. */
export interface Member {
  /** `/`-separated, never absolute, never containing `..`. */
  path: string;
  bytes: Uint8Array;
}

/** Where expanded archives are kept, by an id the facade makes up. Every method may be async. */
export interface ArchiveStore {
  put(id: string, members: Member[]): void | Promise<void>;
  /** The member's bytes, or `undefined` when the archive or the path is not held. */
  get(id: string, path: string): Uint8Array | undefined | Promise<Uint8Array | undefined>;
}

/** An in-memory store that keeps the `keep` most recently put archives (default 4). */
export function memoryArchiveStore(keep = 4): ArchiveStore {
  const held = new Map<string, Map<string, Uint8Array>>();
  return {
    put(id, members) {
      held.set(id, new Map(members.map((m) => [m.path, m.bytes])));
      while (held.size > keep) held.delete(held.keys().next().value as string);
    },
    get: (id, path) => held.get(id)?.get(path),
  };
}

/** A member path safe to keep, or `undefined` for a directory, an absolute path or one that climbs out. */
export function safeMemberPath(name: string): string | undefined {
  const path = name.replace(/\\/g, '/');
  if (path.endsWith('/')) return undefined;
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  // eslint-disable-next-line no-control-regex
  if (!parts.length || path.startsWith('/') || parts.includes('..') || /^[a-z]:/i.test(parts[0]!) || /[\u0000-\u001f]/.test(path)) return undefined;
  return parts.join('/');
}

/** Expand a zip body. The total of the expanded sizes may not pass `maxBytes` (`too-large`). */
export async function expandZip(
  res: Response,
  { maxBytes, provider, signal }: { maxBytes: number; provider: string; signal?: AbortSignal },
): Promise<Member[]> {
  const bad = (cause?: unknown) => new DeshareError('bad-response', 'The folder download is not a zip this version can read.', { provider, cause });
  const members: Member[] = [];
  let total = 0;
  let failure: unknown;
  const unzip = new Unzip((file) => {
    const path = safeMemberPath(file.name);
    if (path === undefined) return; // directories and unsafe paths are skipped, never written anywhere
    const parts: Uint8Array[] = [];
    let size = 0;
    file.ondata = (err, chunk, final) => {
      if (err) { failure ??= bad(err); return; }
      size += chunk.length;
      total += chunk.length;
      if (total > maxBytes) { failure ??= new DeshareError('too-large', `The folder is more than ${Math.ceil(maxBytes / 1024 ** 2)} MB once expanded, the most that may be read.`, { provider }); file.terminate(); return; }
      parts.push(chunk);
      if (final) {
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const p of parts) { bytes.set(p, at); at += p.length; }
        members.push({ path, bytes });
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  const reader = (res.body ?? new Blob([await res.arrayBuffer()]).stream()).getReader();
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const { done, value } = await reader.read();
      try { unzip.push(value ?? new Uint8Array(0), done); } catch (e) { throw failure ?? bad(e); }
      if (failure) throw failure;
      if (done) break;
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  if (!members.length) throw new DeshareError('not-found', 'The folder download holds no files.', { provider });
  return members;
}
