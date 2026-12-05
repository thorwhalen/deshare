/**
 * The vocabulary of deshare: what a pasted link denotes, how a page may reach it, and the error
 * every failure comes back as.
 *
 * A link has two different "direct URLs" in a browser, and confusing them is the commonest bug:
 *
 * - `play`: a URL a media element (`<audio>`, `<video>`, `<img>`) can load. Media elements follow
 *   redirects and load cross-origin in no-cors mode, so a share host that refuses `fetch()` can
 *   still be played. (The price of no-cors: Web Audio's `createMediaElementSource` hears silence and
 *   a canvas drawing it is tainted, unless the host does answer CORS and the element sets `crossorigin`.)
 * - `download`: a URL whose response body is the content, for `fetch()`. Reading it from a page
 *   needs the host's permission (CORS) at every redirect, and `read` says what that takes.
 *
 * Results are plain, key-free data: credentials are applied when a URL is used (`playUrl`, `fetchMedia`),
 * never stored in a `Resolved` or an `Entry`, so saving one never saves a key.
 *
 * The string unions are open (`| (string & {})`): new kinds and codes may appear in minor releases,
 * so a `switch` over them needs a `default`.
 */

/** What a link denotes. */
export type LinkKind =
  /** One blob: a file. */
  | 'file'
  /** One blob that is a zip of many files (a Dropbox folder link downloads this way). */
  | 'archive'
  /** An RSS or Atom feed (or a page that advertises one): `list` yields the files its items carry. Found by `inspect`. */
  | 'feed'
  /** An oEmbed player (`Resolved.embed`): something to show in a sandboxed iframe, with no file behind it. Found by `inspect`. */
  | 'embed'
  /** A folder the provider lists only through its API (Google Drive). */
  | 'folder'
  /** A provider document with no file behind it until an export format is chosen (Google Docs). */
  | 'document'
  /** Not known from the link alone (`inspect` may tell, with a request). */
  | 'unknown'
  | (string & {});

/**
 * What a page needs to read `download` with `fetch()`:
 *
 * - `direct`: try it as is (a plain URL: whether its host allows other pages is only known by trying).
 * - `proxy`: the host's answer carries no CORS header (measured), so only a proxy can read it.
 * - `key`: a provider API key (Google Drive's API); with one, the read is direct.
 * - `none`: there is nothing to read (see `reason`).
 */
export type ReadAccess = 'direct' | 'proxy' | 'key' | 'none' | (string & {});

import type { Embed } from './feed';

/** What a link resolves to. Pure, key-free data: resolving never opens a socket. */
export interface Resolved {
  /** The link as pasted, trimmed (never re-encoded). */
  input: string;
  /** `dropbox`, `gdrive`, `onedrive`, `http` (a plain URL that is nobody's share link), `unknown`, or an added adapter's id. */
  provider: string;
  kind: LinkKind;
  /** The provider's id for the file or folder, when the link carries one (a Drive id). */
  id?: string;
  /** A Drive resource key (links shared before 2021 need it), kept apart from the URLs. */
  resourceKey?: string;
  /** The file or folder name the link itself carries, decoded; absent when it carries none. */
  name?: string;
  /** A URL a media element can load (no CORS needed). Use it through `playUrl`, which adds credentials. */
  play?: string;
  /** A URL whose body is the content, for `fetch()`. Use it through `fetchMedia`. */
  download?: string;
  read: ReadAccess;
  /** An oEmbed answer (`kind: 'embed'`, or a `photo`'s `kind: 'file'`); `html` in it is untrusted markup, use `iframeSrc` in a sandboxed iframe. */
  embed?: Embed;
  /**
   * `download` is a provider's raw-download endpoint, not a page it serves on purpose: an HTML body
   * there is the host's own page (sign-in, preview, virus scan), never the content.
   */
  downloadEndpoint: boolean;
  /** Why something is missing (no `play`, no `download`, `read` not `direct`, `kind` unknown). Always set when `read` is `none`. */
  reason?: string;
}

/** One file of a listed folder. Key-free, like `Resolved`: pass it to `playUrl` / `fetchMedia`. */
export interface Entry {
  provider: string;
  /** The file's path inside the folder, `/`-separated (`sub/name.mp3`). */
  path: string;
  name: string;
  /** The provider's id of the file (a Drive file id). */
  id?: string;
  resourceKey?: string;
  /** Set on a file of an expanded archive (a Dropbox folder's zip): the instance's handle on the held expansion. `fetchMedia(entry)` reads it from there, with no request. */
  archive?: string;
  size?: number;
  /** ISO 8601. */
  modified?: string;
  /** The type the provider reports (`audio/mpeg`). */
  type?: string;
  play?: string;
  download?: string;
  read: ReadAccess;
}

/** Provider credentials, by provider. A Google key here should be a browser key (restricted by HTTP referrer). */
export interface Keys {
  google?: string;
}

/**
 * How to reach a URL whose host refuses other pages: a transport, given the instance's own `fetch`.
 * `proxyVia(endpoint)` builds the common one; `proxyRedirect(endpoint)` is a redirect-only one (ask a
 * server for the Location, then read the target directly), another function of the same shape.
 */
export type Proxy = (url: string, init: RequestInit, fetchFn: typeof fetch) => Promise<Response>;

/** What a URL is about to be used for, when an adapter applies credentials. */
export type Use = 'play' | 'read';

/** What every adapter's async function is handed. */
export interface Context {
  fetch: typeof fetch;
  keys: Keys;
  /** Whether this runtime enforces CORS (a page or a worker does; Node does not). */
  browser: boolean;
  /** Read a target the way its `read` says: signed, direct, or through the proxy (adapters never call the proxy themselves). */
  read(target: Pick<Resolved, 'provider' | 'download' | 'read' | 'reason' | 'id' | 'resourceKey'>, init?: RequestInit): Promise<Response>;
}

export interface AsyncOptions {
  signal?: AbortSignal;
}

export interface ListOptions extends AsyncOptions {
  /** Walk subfolders (default true). */
  recursive?: boolean;
}

/**
 * One provider, as data. `resolve` is pure and says `undefined` for "not mine". Every other member is
 * optional, and the facade says `unsupported` (with the link's reason) when a needed one is missing.
 */
export interface Adapter {
  id: string;
  resolve(url: URL, opts: { keys: Keys; input: string }): Resolved | undefined;
  /** Refine a link with a request (a Drive `open?id=` link: a file or a folder?). */
  inspect?(link: Resolved, ctx: Context, opts: AsyncOptions): Promise<Resolved>;
  /** URLs only a request can find (`play`, `download`, `name`), for providers whose links do not carry them. */
  locate?(link: Resolved, ctx: Context, opts: AsyncOptions): Promise<Partial<Pick<Resolved, 'play' | 'download' | 'name' | 'read'>>>;
  /** Apply credentials to a URL of this provider at the moment of use (a key in a query for `play`, a header for `read`). */
  sign?(url: string, use: Use, target: { id?: string; resourceKey?: string }, keys: Keys): { url: string; headers?: Record<string, string> };
  /** A refusal answer, in words the person can act on. */
  refusal?(res: Response): Promise<DeshareError>;
  list?(link: Resolved, ctx: Context, opts: ListOptions): Promise<Entry[]>;
  name?(link: Resolved, ctx: Context, opts: AsyncOptions): Promise<string>;
}

export type DeshareErrorCode =
  /** No adapter can do what was asked with this link. */
  | 'unsupported'
  /** The host refuses other pages (CORS) and no proxy is configured. */
  | 'needs-proxy'
  /** The provider's API needs a key and none is configured. */
  | 'needs-key'
  /** The provider says there is nothing at this link, or it is not shared. */
  | 'not-found'
  /** The provider refused (rate limit, quota, key restrictions, sign-in needed). */
  | 'refused'
  /** The `sink` of `fetchMedia` failed (a write was refused, the stream errored). */
  | 'sink'
  /** More bytes than allowed. */
  | 'too-large'
  /** The bytes are not the kind of media asked for (or are the host's own page). */
  | 'not-media'
  /** The request did not complete (offline, DNS, CORS without a proxy to fall back on). */
  | 'network'
  /** An answer this package does not understand, or an option it cannot use. */
  | 'bad-response'
  | (string & {});

/**
 * Every failure, with a message meant for the person who pasted the link. A message never carries
 * a key, a bearer query parameter (Dropbox's `rlkey`) or a provider's temporary download token, and
 * neither does `cause` (only the underlying error's name is kept).
 */
export class DeshareError extends Error {
  readonly code: DeshareErrorCode;
  readonly provider?: string;
  readonly status?: number;
  constructor(code: DeshareErrorCode, message: string, opts: { provider?: string; status?: number; cause?: unknown } = {}) {
    const cause = opts.cause === undefined ? undefined : { name: (opts.cause as { name?: string })?.name ?? typeof opts.cause };
    super(message, cause ? { cause } : undefined);
    this.name = 'DeshareError';
    this.code = code;
    this.provider = opts.provider;
    this.status = opts.status;
  }
}
