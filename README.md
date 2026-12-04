# deshare

Turn a pasted share link (Dropbox, Google Drive, or a plain media URL) into what a web page can actually use: a URL an `<audio>` or `<video>` element plays, a URL `fetch()` may read, a folder's files, or the bytes, checked to be media. When the browser cannot do it, deshare says why, and what would make it work: a proxy, or an API key.

```bash
npm install deshare
```

```ts
import { resolve } from 'deshare';

const link = resolve('https://www.dropbox.com/scl/fi/a1b2/song.mp3?rlkey=…&dl=0');
link.kind      // 'file'
link.play      // '…?rlkey=…&dl=0&raw=1': give it to an <audio> element, no CORS needed
link.read      // 'direct' for a Dropbox file; 'proxy' where fetch() from a page needs one (a Dropbox folder's redirect has no CORS header)
```

Resolving is pure: it never opens a socket, never throws (a half-typed link is fine), and keeps the link's bearer secrets (`rlkey`) byte for byte. Results are plain, key-free data: credentials are added only when a URL is used, so saving a result never saves a key.

## Listing, naming and fetching

```ts
import { createDeshare, proxyVia } from 'deshare';

const ds = createDeshare({
  keys: { google: GOOGLE_BROWSER_KEY },  // a browser key: restricted to your site and the Drive API
  proxy: proxyVia('/api/fetch'),         // only for hosts that refuse other pages (see below)
});

await ds.name('https://drive.google.com/drive/folders/1Abc…');   // 'Field recordings'
const files = await ds.list('https://drive.google.com/drive/folders/1Abc…');
audio.src = ds.playUrl(files[0]);                                // plays from Google, the key added here

const media = await ds.fetchMedia(pasted, { accept: ['audio'], maxBytes: 200e6 });
media.blob, media.name, media.type                               // checked by magic numbers before the rest is read
```

`playUrl(x)` and `fetchMedia(x)` take a pasted link, a resolved one, or a listed entry. `inspect(link)` refines a link the URL alone cannot classify (a Drive `open?id=` link is a file or a folder), and `play(link)` is the async `playUrl` for providers that need a request to find a URL.

The bytes decide: a file is accepted by its magic numbers, and the declared type only settles what the bytes cannot (an audio-or-video container such as WebM or MP4, or bytes with no known signature, which pass on the declaration alone). The whole body is held in memory, so the default ceiling is 512 MB in a browser and 2 GiB elsewhere.

Every failure is a `DeshareError` with a `code` (`needs-proxy`, `needs-key`, `not-found`, `refused`, `too-large`, `not-media`, `network`, `unsupported`, `bad-response`) and a message meant for the person who pasted the link. No message carries a key, an `rlkey` or a temporary download token.

## What the browser can do, and what needs a proxy

Measured on 2026-11-28 and 2026-12-04 (details and method: [docs/research/share-links-in-the-browser.md](docs/research/share-links-in-the-browser.md)).

| Link | Play in a media element | Read with `fetch()` from a page | List |
|---|---|---|---|
| Dropbox file (`/scl/fi/`) | yes (`raw=1`) | **direct**: deshare reads it from `dl.dropboxusercontent.com`, which allows any origin and `Range` (measured 2026-12-04) | n/a |
| Dropbox file, legacy `/s/` | yes (`raw=1`) | **proxy**: `www.dropbox.com` answers with a redirect carrying no CORS header (host swap unmeasured) | n/a |
| Dropbox folder (`/scl/fo/`, `/sh/`) | no (one zip) | **proxy**, same redirect; the zip host itself allows any origin | not yet (needs the zip expanded) |
| Google Drive file | yes | with a **key**: directly through the Drive API; without: proxy | n/a |
| Google Drive folder | n/a | n/a | with a **key**, directly (the Drive API answers CORS) |
| Google Docs / Sheets | export links only | proxy | n/a |
| OneDrive, SharePoint | recognised, refused (no measured rule yet) | | |
| Any other URL | yes | directly if its host allows other pages; else the proxy, when one is set | n/a |

A **proxy** is any endpoint that fetches a URL server-side and answers with CORS headers, passing `Range` on. `proxyVia(endpoint)` reads `https://x/y` as `endpoint?url=https%3A%2F%2Fx%2Fy`. The `proxy` option is a transport, `(url, init, fetch) => Promise<Response>`, so other shapes fit too, such as a redirect-only proxy that asks a server only for Dropbox's redirect target and then reads that host (which allows any origin) directly. Without a proxy (the default), a read that needs one fails with `needs-proxy` before any request is made. A key-signed read never goes through the proxy. In Node (the CLI, a server) there is no CORS, so nothing needs a proxy.

**No CORS has a price**: a media element plays a `play` URL in no-cors mode, so Web Audio's `createMediaElementSource` hears silence and a canvas drawing the media is tainted, unless the host answers CORS and the element sets `crossorigin` (the Drive API does; Dropbox's first hop does not).

A **Google browser key** is meant to ship in a page: create one in Google Cloud with the Drive API enabled, restrict it to the Drive API and to your site's address (HTTP referrer). It then reads only files and folders shared "anyone with the link".

## CLI

```bash
npx deshare resolve '<link>'                 # what it is, what plays, what reads, and why not
npx deshare name '<link>' --key "$KEY"
npx deshare list '<drive folder link>' --key "$KEY" [--flat]
npx deshare fetch '<link>' --out song.mp3 [--accept audio,video|any] [--max-bytes N]
```

Output is JSON; a failure is `{"error": {"code", "message"}}` with exit code 1. `--key` defaults to `$DESHARE_GOOGLE_KEY`, then `$GOOGLE_API_KEY`.

## Adding a provider

An adapter is data: `{ id, resolve(url, { keys, input }) }` plus optional `inspect`, `locate`, `sign`, `refusal`, `list` and `name`, where `resolve` is pure and returns `undefined` for "not mine". Adapters read through `ctx.read`, which applies `sign`, the CORS rule and the proxy, so an adapter never handles a key or a proxy itself. Put yours in front of the defaults:

```ts
createDeshare({ adapters: [myAdapter, ...defaultAdapters()] });
```

The string unions (`kind`, `read`, error `code`, media `family`) are open: new values may appear in minor releases, so give a `switch` over them a `default`.

## Design

Four seams, each one option with a working default: `fetch` (the transport), `proxy` (reaching hosts that refuse other pages), `keys` (provider credentials), `adapters` (providers). The roadmap (iCloud, zip folders, podcast pages, a redirect-only proxy) is in the [issues](https://github.com/thorwhalen/deshare/issues). The Python counterpart that inspired it is [graze](https://github.com/thorwhalen/graze)'s `share_links` and `fetch_media`. deshare takes its ideas (a reason for every refusal, folders as archives, secrets kept verbatim) and adds what a browser changes: playing and reading are different permissions.

## License

MIT
