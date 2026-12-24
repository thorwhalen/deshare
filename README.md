# deshare

Turn a pasted share link (Dropbox, Google Drive, iCloud Drive, or a plain media URL) into what a web page can actually use: a URL an `<audio>` or `<video>` element plays, a URL `fetch()` may read, a folder's files, or the bytes, checked to be media. When the browser cannot do it, deshare says why, and what would make it work: a proxy, or an API key.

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

The bytes decide: a file is accepted by its magic numbers, and the declared type only settles what the bytes cannot (an audio-or-video container such as WebM or MP4, or bytes with no known signature, which pass on the declaration alone). Unless you pass a `sink`, the whole body is held in memory, so the default ceiling is 512 MB in a browser and 2 GiB elsewhere.

### Feeds and oEmbed

A plain address is known by its content, so `await ds.inspect(url)` reads it (through the proxy in a page: most feeds refuse CORS) and says what it is: `kind: 'feed'` for an RSS or Atom feed, or a page that advertises one; `kind: 'embed'` with `embed.iframeSrc` for an oEmbed player (show it in a sandboxed iframe, never inject `embed.html`); a plain file for an oEmbed photo. `await ds.list(feedUrl)` yields the feed's enclosures as entries (`play`, `download`, `type`, `size`, `modified`), which `playUrl` and `fetchMedia` take like any other. An address that is none of these comes back unchanged, and a media body is never read for this. Text is read in the character set its header or the document declares, unless it is valid UTF-8. A feed is read up to 16 MB; listing a longer one is `too-large`, never a part of it.

### Large files and richer sniffing

`fetchMedia` holds the body in memory (`maxBytes` caps it) and sniffs its first 64 bytes with a small built-in table. Two options change that, with no change for callers who do not pass them:

```ts
// Stream to a WritableStream (an OPFS file, an upload): nothing is held in memory,
// nothing is written before the head is checked, the sink is aborted (and unlocked) on any failure, with code `sink` when it was the sink that failed.
const dir = await navigator.storage.getDirectory();
const handle = await dir.getFileHandle('song', { create: true });
const { name, type, size } = await ds.fetchMedia(pasted, { sink: await handle.createWritable() }) // no `blob`
  .catch(async (e) => { await dir.removeEntry('song'); throw e; }); // an aborted sink leaves no bytes, but the empty entry is yours to remove

// A richer sniffer, such as file-type (reads about 4 KB):
import { fileTypeFromBuffer } from 'file-type';
import { sniff, sniffedFromMime } from 'deshare';
await ds.fetchMedia(pasted, {
  sniffBytes: 4100,
  sniff: async (head) => { const t = await fileTypeFromBuffer(head); return t ? sniffedFromMime(t.mime) : sniff(head); },
});
```

Every failure is a `DeshareError` with a `code` (`needs-proxy`, `needs-key`, `not-found`, `refused`, `too-large`, `not-media`, `network`, `unsupported`, `bad-response`, `sink`) and a message meant for the person who pasted the link. No message carries a key, an `rlkey` or a temporary download token.

## What the browser can do, and what needs a proxy

Measured on 2026-11-28 and 2026-12-04 (details and method: [docs/research/share-links-in-the-browser.md](docs/research/share-links-in-the-browser.md)).

| Link | Play in a media element | Read with `fetch()` from a page | List |
|---|---|---|---|
| Dropbox file (`/scl/fi/`, `/s/`) | yes (`raw=1`) | **direct**: deshare reads it from `dl.dropboxusercontent.com`, which allows any origin and `Range` (measured 2026-12-04, also for legacy `/s/`) | n/a |
| Dropbox folder (`/scl/fo/`, `/sh/`) | no (one zip) | **proxy**, same redirect; the zip host itself allows any origin | yes, by expanding the zip once in the page (fflate); `fetchMedia(entry)` reads the held member, no second download. Needs the proxy; the expansion is capped by `maxArchiveBytes` and held by `archives` (default: in memory, up to that cap; entries work only in the instance that listed them; `recursive: false` still downloads the whole zip) |
| iCloud Drive file (`icloud.com/iclouddrive/…`) | yes, after one request that finds the URL | **direct**: Apple's lookup and its download host both allow other pages and `Range` (measured 2026-12-04). The download URL expires after about 15 minutes, so `play` / `fetchMedia` look it up each time they are called and no result ever holds it | n/a |
| iCloud Drive folder | no | refused: Apple lists a shared folder only to a signed-in account | no |
| Google Drive file | yes | with a **key**: directly through the Drive API; without: proxy | n/a |
| Google Drive folder | n/a | n/a | with a **key**, directly (the Drive API answers CORS) |
| Google Docs / Sheets | export links only | proxy | n/a |
| OneDrive, SharePoint | recognised, refused (personal OneDrive measured: anonymous download needs sign-in; SharePoint unmeasured) | | |
| Any other URL | yes | directly if its host allows other pages; else the proxy, when one is set | n/a |

A **proxy** is any endpoint that fetches a URL server-side and answers with CORS headers, passing `Range` on. `proxyVia(endpoint)` reads `https://x/y` as `endpoint?url=https%3A%2F%2Fx%2Fy`. The `proxy` option is a transport, `(url, init, fetch) => Promise<Response>`, so other shapes fit too: `proxyRedirect(endpoint)` is a redirect-only proxy (see below). Without a proxy (the default), a read that needs one fails with `needs-proxy` before any request is made. A key-signed read never goes through the proxy. In Node (the CLI, a server) there is no CORS, so nothing needs a proxy.

**No CORS has a price**: a media element plays a `play` URL in no-cors mode, so Web Audio's `createMediaElementSource` hears silence and a canvas drawing the media is tainted, unless the host answers CORS and the element sets `crossorigin` (the Drive API does; Dropbox's first hop does not).

A **Google browser key** is meant to ship in a page: create one in Google Cloud with the Drive API enabled, restrict it to the Drive API and to your site's address (HTTP referrer). It then reads only files and folders shared "anyone with the link".

## A redirect-only proxy (no bytes through your server)

Dropbox folders (and the legacy `dl.dropbox.com` host) answer a redirect with no CORS header, but the redirect's target on `*.dl.dropboxusercontent.com` allows any origin. `proxy: proxyRedirect('/api/redirect')` asks `GET /api/redirect?url=<share link>` for `{ "location": "https://…" }` and then reads that URL straight from the page (with `Range`, without cookies). The server must allow **only share hosts**, or it is an open redirector; it follows the share host's own redirects (Dropbox may hop within `www.dropbox.com` first) and stops at the first content-host target. The `url` parameter carries the link's `rlkey` and the `location` is a short-lived bearer URL: switch off or redact access logs for this route. A Cloudflare Worker:

```js
const SHARE = new Set(['www.dropbox.com', 'dropbox.com', 'dl.dropbox.com']);
const isContent = (u) => u.protocol === 'https:' && !u.port && u.hostname.endsWith('.dropboxusercontent.com');
export default {
  async fetch(request) {
    const cors = { 'access-control-allow-origin': 'https://your.app' }; // your page's origin
    const refuse = (status, why) => new Response(why, { status, headers: cors });
    let u; try { u = new URL(new URL(request.url).searchParams.get('url')); } catch { return refuse(400, 'bad url'); }
    for (let hop = 0; hop < 4; hop++) {
      if (u.protocol !== 'https:' || u.port || !SHARE.has(u.hostname)) return refuse(403, 'host not allowed');
      const r = await fetch(u, { redirect: 'manual' });
      const loc = r.headers.get('location');
      if (r.status < 300 || r.status > 399 || !loc) return refuse(502, 'no redirect');
      u = new URL(loc, u);
      if (isContent(u)) return Response.json({ location: u.href }, { headers: cors });
    }
    return refuse(502, 'too many redirects');
  },
};
```

The same in FastAPI:

```python
from urllib.parse import urljoin, urlparse
import httpx
from fastapi import FastAPI, HTTPException

app = FastAPI()  # add CORSMiddleware for your page's origin
SHARE = {"www.dropbox.com", "dropbox.com", "dl.dropbox.com"}

def is_content(url: str) -> bool:
    p = urlparse(url)
    return p.scheme == "https" and p.port is None and (p.hostname or "").endswith(".dropboxusercontent.com")

@app.get("/api/redirect")
async def redirect(url: str):
    async with httpx.AsyncClient(follow_redirects=False) as client:
        for _ in range(4):
            p = urlparse(url)
            if p.scheme != "https" or p.port is not None or p.hostname not in SHARE:
                raise HTTPException(403, "host not allowed")
            r = await client.get(url)
            loc = r.headers.get("location")
            if not (300 <= r.status_code < 400 and loc):
                raise HTTPException(502, "no redirect")
            url = urljoin(url, loc)
            if is_content(url):
                return {"location": url}
    raise HTTPException(502, "too many redirects")
```

These are sketches to adapt and test on your own deployment (the Dropbox hops were measured on 2026-12-04: a legacy link redirects within `www.dropbox.com`, then to the content host).

## CLI

```bash
npx deshare resolve '<link>'                 # what it is, what plays, what reads, and why not
npx deshare name '<link>' --key "$KEY"
npx deshare list '<drive folder link>' --key "$KEY" [--flat]
npx deshare fetch '<link>' --out song.mp3 [--accept audio,video|any] [--max-bytes N]
```

Output is JSON; a failure is `{"error": {"code", "message"}}` with exit code 1, and a missing command or link prints the usage with exit code 2. `--key` defaults to `$DESHARE_GOOGLE_KEY`, then `$GOOGLE_API_KEY`.

## Adding a provider

An adapter is data: `{ id, resolve(url, { keys, input }) }` plus optional `inspect`, `locate`, `sign`, `refusal`, `list` and `name`, where `resolve` is pure and returns `undefined` for "not mine". Adapters read through `ctx.read`, which applies `sign`, the CORS rule and the proxy, so an adapter never handles a key or a proxy itself. Put yours in front of the defaults:

```ts
createDeshare({ adapters: [myAdapter, ...defaultAdapters()] });
```

The string unions (`kind`, `read`, error `code`, media `family`) are open: new values may appear in minor releases, so give a `switch` over them a `default`.

## Design

Four seams, each one option with a working default: `fetch` (the transport), `proxy` (reaching hosts that refuse other pages), `keys` (provider credentials), `adapters` (providers). The roadmap (podcast pages, a redirect-only proxy, now `proxyRedirect`) is in the [issues](https://github.com/thorwhalen/deshare/issues). The Python counterpart that inspired it is [graze](https://github.com/thorwhalen/graze)'s `share_links` and `fetch_media`. deshare takes its ideas (a reason for every refusal, folders as archives, secrets kept verbatim) and adds what a browser changes: playing and reading are different permissions.

## License

MIT
