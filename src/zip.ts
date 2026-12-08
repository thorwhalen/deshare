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

/** An in-memory store holding at most `maxBytes` of expanded members (default 512 MB), dropping the oldest archive first; the newest is always kept. */
export function memoryArchiveStore(maxBytes = 512 * 1024 ** 2): ArchiveStore {
  const held = new Map<string, { files: Map<string, Uint8Array>; bytes: number }>();
  const total = () => [...held.values()].reduce((n, h) => n + h.bytes, 0);
  return {
    put(id, members) {
      held.set(id, { files: new Map(members.map((m) => [m.path, m.bytes])), bytes: members.reduce((n, m) => n + m.bytes.length, 0) });
      while (held.size > 1 && total() > maxBytes) held.delete(held.keys().next().value as string);
    },
    get: (id, path) => held.get(id)?.files.get(path),
  };
}

/** A member path safe to keep, or `undefined` for a directory or a path that climbs out (a leading `/` is dropped: nothing is ever written to disk). */
export function safeMemberPath(name: string): string | undefined {
  const path = name.replace(/\\/g, '/');
  if (path.endsWith('/')) return undefined;
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  // eslint-disable-next-line no-control-regex
  if (!parts.length || parts.includes('..') || /^[a-z]:/i.test(parts[0]!) || /[\u0000-\u001f]/.test(path)) return undefined;
  return parts.join('/');
}

/** Feed fflate this many bytes at a time: it recurses once per member found in one push, so a big chunk of small files overflows the stack. */
const PUSH_BYTES = 32 * 1024;
/** The most files one zip may hold. */
const MAX_MEMBERS = 100_000;
/** The end-of-central-directory record is within this many bytes of the end. */
const EOCD_WINDOW = 65_535 + 22 + 20 + 56; // the longest comment, the end record, and a zip64 locator and end record before it

/**
 * Expand a zip body. Neither the expanded total nor the compressed bytes read may pass `maxBytes`
 * (`too-large`); a body cut short (no end-of-central-directory record) is `bad-response`, never a
 * partial listing. A path that repeats keeps its last file. Inflation runs on the calling thread: for
 * big folders call from a worker.
 */
export async function expandZip(
  res: Response,
  { maxBytes, provider, signal }: { maxBytes: number; provider: string; signal?: AbortSignal },
): Promise<Member[]> {
  const bad = (cause?: unknown) => new DeshareError('bad-response', 'The folder download is not a zip this version can read.', { provider, cause });
  const members: Member[] = [];
  let total = 0;
  let failure: unknown;
  let tail: Uint8Array = new Uint8Array(0);
  let read = 0;
  const unzip = new Unzip((file) => {
    const path = safeMemberPath(file.name);
    if (path === undefined) return;
    if (members.length >= MAX_MEMBERS) { failure ??= new DeshareError('too-large', `The folder holds more than ${MAX_MEMBERS} files.`, { provider }); return; } // directories and unsafe paths are skipped, never written anywhere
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
      const chunk = value ?? new Uint8Array(0);
      read += chunk.length;
      if (read > maxBytes) throw new DeshareError('too-large', `The folder download is more than ${Math.ceil(maxBytes / 1024 ** 2)} MB, the most that may be read.`, { provider });
      try {
        if (!chunk.length) unzip.push(chunk, done);
        for (let at = 0; at < chunk.length; at += PUSH_BYTES) unzip.push(chunk.subarray(at, at + PUSH_BYTES), done && at + PUSH_BYTES >= chunk.length);
      } catch (e) { throw failure ?? bad(e); }
      if (failure) throw failure;
      const merged = new Uint8Array(tail.length + chunk.length);
      merged.set(tail); merged.set(chunk, tail.length);
      tail = merged.length > EOCD_WINDOW ? merged.slice(merged.length - EOCD_WINDOW) : merged;
      if (done) break;
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  if (!hasEndRecord(tail, read)) throw new DeshareError('bad-response', 'The folder download ended early (the zip is cut short).', { provider });
  const last = new Map(members.map((m) => [m.path, m]));
  return [...last.values()];
}

/**
 * Whether `tail`, the last bytes of a body of `bodyLength` bytes, holds the zip's own
 * end-of-central-directory record (`PK\x05\x06`): one whose central directory ends right
 * where the record starts in the whole body. The record of a stored inner zip, inside a
 * body cut short, counts its offsets from the inner zip's start, so it never matches; bytes
 * after the real record (some servers add them) are allowed, as zip readers allow them. A zip
 * behind prefix bytes (a self-extractor) must have its offsets adjusted (`zip -A`); one that
 * does not is refused, as the price of telling a cut-short body from a whole one.
 */
function hasEndRecord(tail: Uint8Array, bodyLength: number): boolean {
  const u16 = (i: number) => tail[i]! | (tail[i + 1]! << 8);
  const u32 = (i: number) => u16(i) + u16(i + 2) * 0x10000;
  const sig = (i: number, a: number, b: number) => tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === a && tail[i + 3] === b;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (!sig(i, 5, 6) || i + 22 + u16(i + 20) > tail.length) continue; // its comment must fit
    const here = bodyLength - (tail.length - i); // where this record starts in the whole body
    if (i >= 20 && sig(i - 20, 6, 7)) {
      // zip64: the locator before it points at the zip64 end record, which must end right at the
      // locator (an inner zip's locator counts from the inner zip's start, so it never does)
      const at = u32(i - 12) + u32(i - 8) * 2 ** 32, j = i - 20 - (here - 20 - at);
      if (j >= 0 && j + 12 <= tail.length && sig(j, 6, 6) && at + 12 + u32(j + 4) + u32(j + 8) * 2 ** 32 === here - 20) return true;
      continue;
    }
    if (u32(i + 16) + u32(i + 12) === here) return true; // directory offset + size = here
  }
  return false;
}
