/**
 * Small HTTP helpers every adapter shares: the file name a response declares, whether it came as an
 * attachment, and a `fetch` that turns a failure into a `DeshareError` without leaking the URL.
 */
import { DeshareError } from './types';
import { redact } from './urls';

/** The file name in `Content-Disposition` (RFC 6266 `filename*` first), or `''`. */
export function filenameOf(headers: Headers): string {
  const cd = headers.get('content-disposition') ?? '';
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(cd);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
  return plain?.[1]?.trim() ?? '';
}

/** Whether the response says its body is a file download (`Content-Disposition: attachment`). */
export const isAttachment = (headers: Headers): boolean => (headers.get('content-disposition') ?? '').trim().toLowerCase().startsWith('attachment');

/** Throw the abort reason when the signal fired: a cancelled call never turns into another request. */
export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/**
 * `fetchFn(url, init)`, with a failure to connect reported as `network` (a CORS refusal looks the same
 * to a page: a `TypeError` with no response). An abort is rethrown as the signal's reason.
 */
export async function request(fetchFn: typeof fetch, url: string, init: RequestInit = {}, provider?: string): Promise<Response> {
  throwIfAborted(init.signal);
  try {
    return await fetchFn(url, init);
  } catch (e) {
    throwIfAborted(init.signal);
    if ((e as { name?: string })?.name === 'AbortError') throw e;
    throw new DeshareError('network', `Could not read ${redact(url)} (offline, or its host does not let other pages read it).`, { provider, cause: e });
  }
}
