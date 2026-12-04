/**
 * What a blob is, from its first bytes (magic numbers): enough to tell audio, video and images from
 * the share host's own HTML page or a zip, which is the check that matters before keeping bytes as
 * media. Deliberately small and dependency-free; `file-type` (MIT) is the richer sniffer to plug in
 * if a caller ever needs hundreds of formats (it plugs in through the `sniff` option of `fetchMedia`).
 *
 * Containers that hold audio or video alike (WebM/Matroska, MP4 with a generic brand) are reported
 * as `video` with `container: true`: the caller decides with the declared type or what it accepts.
 */

export type MediaFamily = 'audio' | 'video' | 'image' | 'archive' | 'html' | 'text' | 'pdf' | 'unknown' | (string & {});

export interface Sniffed {
  family: MediaFamily;
  /** The MIME type the bytes say, or `''` when unknown. */
  type: string;
  /** An audio-or-video container: the bytes alone cannot say which (`.m4a` with an `isom` brand, `audio/webm`). */
  container?: boolean;
}

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

/** An MPEG audio frame header (sync, then valid version, layer, bitrate and sample-rate fields), or ADTS AAC. */
function mpegFrame(b: Uint8Array): Sniffed | undefined {
  if (b[0] !== 0xff || b[1] === undefined || b[2] === undefined || (b[1] & 0xe0) !== 0xe0) return undefined;
  const version = (b[1] >> 3) & 3;
  const layer = (b[1] >> 1) & 3;
  if ((b[1] & 0xf0) === 0xf0 && layer === 0) {
    const rate = (b[2] >> 2) & 0xf; // ADTS sampling-frequency index: 13-15 are reserved
    return rate <= 12 ? { family: 'audio', type: 'audio/aac' } : undefined;
  }
  const bitrate = b[2] >> 4;
  const sampleRate = (b[2] >> 2) & 3;
  return version !== 1 && layer !== 0 && bitrate !== 15 && sampleRate !== 3 ? { family: 'audio', type: 'audio/mpeg' } : undefined;
}

/** The family and type of a blob's first bytes (64 are enough). */
export function sniff(bytes: Uint8Array): Sniffed {
  const b = bytes;
  // A text byte-order mark first: FF FE would otherwise look like an MPEG frame sync.
  if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) return { family: 'text', type: 'text/plain' };
  if (ascii(b, 0, 'ID3')) return { family: 'audio', type: 'audio/mpeg' };
  const frame = mpegFrame(b);
  if (frame) return frame;
  if (ascii(b, 0, 'fLaC')) return { family: 'audio', type: 'audio/flac' };
  if (ascii(b, 0, 'OggS')) {
    if (ascii(b, 28, 'OpusHead')) return { family: 'audio', type: 'audio/opus' };
    if (ascii(b, 29, 'theora')) return { family: 'video', type: 'video/ogg' };
    return { family: 'audio', type: 'audio/ogg' };
  }
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return { family: 'audio', type: 'audio/wav' };
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return { family: 'image', type: 'image/webp' };
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'AVI ')) return { family: 'video', type: 'video/x-msvideo' };
  if (ascii(b, 0, 'FORM') && (ascii(b, 8, 'AIFF') || ascii(b, 8, 'AIFC'))) return { family: 'audio', type: 'audio/aiff' };
  if (ascii(b, 0, '#!AMR')) return { family: 'audio', type: 'audio/amr' };
  if (ascii(b, 4, 'ftyp')) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (/^(M4A |M4B |M4P |F4A |F4B )$/.test(brand)) return { family: 'audio', type: 'audio/mp4' };
    if (brand === 'qt  ') return { family: 'video', type: 'video/quicktime' };
    if (/^(heic|heix|mif1|avif)$/.test(brand)) return { family: 'image', type: brand === 'avif' ? 'image/avif' : 'image/heic' };
    return { family: 'video', type: 'video/mp4', container: true };
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { family: 'video', type: 'video/webm', container: true };
  if (b[0] === 0x89 && ascii(b, 1, 'PNG')) return { family: 'image', type: 'image/png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { family: 'image', type: 'image/jpeg' };
  if (ascii(b, 0, 'GIF8')) return { family: 'image', type: 'image/gif' };
  if (ascii(b, 0, '%PDF')) return { family: 'pdf', type: 'application/pdf' };
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05) && (b[3] === 0x04 || b[3] === 0x06)) return { family: 'archive', type: 'application/zip' };
  const head = new TextDecoder('utf-8', { fatal: false }).decode(b.slice(0, 64)).replace(/^﻿/, '').trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<body')) return { family: 'html', type: 'text/html' };
  const sample = b.slice(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0, 64);
  if (sample.length && [...sample].every((c) => c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127))) return { family: 'text', type: 'text/plain' };
  return { family: 'unknown', type: '' };
}

/** The family a MIME type names (`audio/mpeg` → `audio`). */
export function familyOf(type: string): MediaFamily {
  const t = (type.split(';')[0] ?? '').trim().toLowerCase();
  if (t === 'text/html' || t === 'application/xhtml+xml') return 'html';
  if (t === 'application/zip' || t === 'application/x-zip-compressed') return 'archive';
  if (t === 'application/pdf') return 'pdf';
  const top = t.split('/')[0];
  return top === 'audio' || top === 'video' || top === 'image' ? top : top === 'text' ? 'text' : 'unknown';
}

/**
 * A `Sniffed` from a MIME type: the bridge from a richer sniffer's answer into the `sniff` option of
 * `fetchMedia` (`file-type` returns `{ ext, mime }`: `sniffedFromMime(t.mime)`).
 */
export function sniffedFromMime(type: string): Sniffed {
  const t = (type.split(';')[0] ?? '').trim().toLowerCase();
  // Richer sniffers report an audio-only WebM/MP4/Matroska as video: like the built-in table, leave that call to the declared type.
  const container = t === 'video/webm' || t === 'video/mp4' || t === 'video/x-matroska';
  return container ? { family: 'video', type: t, container: true } : { family: familyOf(t), type: t };
}
