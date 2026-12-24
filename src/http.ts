/**
 * Small HTTP helpers every adapter shares: the file name a response declares, whether it came as an
 * attachment, its character set, what its status means, and a `fetch` that turns a failure into a `DeshareError` without leaking the URL.
 */
import { DeshareError, type DeshareErrorCode } from './types';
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

/** The error code of a failed answer's HTTP status, for a provider that says nothing more precise. */
export const codeOfStatus = (status: number): DeshareErrorCode => (status === 404 || status === 410 ? 'not-found' : [401, 403, 429].includes(status) ? 'refused' : 'bad-response');

/** How much of a document may hold its own encoding declaration (what the HTML standard scans). */
const DECLARATION_BYTES = 1024;
/** `<?xml ... encoding="x"?>`, or an HTML `<meta charset="x">` / `<meta ... content="...; charset=x">`. */
const XML_ENCODING = /^\s*<\?xml[^>]*?\sencoding\s*=\s*["']([\w.:-]+)["']/i;
const META_CHARSET = /<meta\s[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i;

function decoderFor(label: string | undefined): TextDecoder | undefined {
  try {
    return label ? new TextDecoder(label) : undefined;
  } catch {
    return undefined; // a name this runtime does not know
  }
}

/**
 * The decoder of a text body, from its `Content-Type` and its first bytes. The order is the usual one:
 * a byte-order mark, the header's `charset`, the document's own declaration, else UTF-8.
 */
export function textDecoderOf(contentType: string, head: Uint8Array): TextDecoder {
  const [a, b, c] = head;
  if (a === 0xef && b === 0xbb && c === 0xbf) return new TextDecoder();
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le');
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be');
  const fromHeader = decoderFor(/;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType)?.[1]);
  if (fromHeader) return fromHeader;
  const start = new TextDecoder('windows-1252').decode(head.subarray(0, DECLARATION_BYTES));
  const declared = decoderFor((XML_ENCODING.exec(start) ?? META_CHARSET.exec(start))?.[1]);
  // a declaration readable byte by byte is not in UTF-16, whatever it says
  return declared && !declared.encoding.startsWith('utf-16') ? declared : new TextDecoder();
}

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
