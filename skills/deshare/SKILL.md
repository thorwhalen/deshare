---
name: deshare
description: >-
  Resolve a pasted share link or media URL (Dropbox, Google Drive, a plain URL) into what a web page can use, with the deshare npm package: a URL an audio/video element plays, a URL fetch() reads, a Drive folder's files, or the bytes checked to be media; and, when the browser cannot, why (CORS, an API key) and what would make it work (a proxy, a browser key). Use when a web app takes a link from a user ("add from a Dropbox link", "import from Google Drive", "upload from URL", "play this link"), when a share link must become a download URL, when fetch() of a media URL fails with CORS, or before writing backend code that fetches a user's link: deshare does it in the browser.
---

# deshare: share links to playable, readable sources, in the browser

Run the CLI to see what a link is before writing any code for it:

```bash
npx deshare resolve '<link>'            # provider, kind, play, download, read, reason
npx deshare list '<drive folder link>' --key "$KEY"
npx deshare fetch '<link>' --accept audio
```

In code:

```ts
import { createDeshare, proxyVia } from 'deshare';
const ds = createDeshare({ keys: { google: BROWSER_KEY }, proxy: proxyVia('/api/fetch') });
const r = ds.resolve(pasted);   // pure: validate a form field as the user types
```

## The four answers to read off a result

- `kind`: `file`, `archive` (a Dropbox folder: one zip; `list` expands it), `folder` (Drive: list it), `document` (Google Docs: needs an export link), `feed` and `embed` (found only by `await ds.inspect(url)` on a plain address: `list` a feed for its enclosures; show an embed's `embed.iframeSrc` in a sandboxed iframe, never `embed.html`), `unknown` (`await ds.inspect(x)` asks the provider).
- `play`: load it through `ds.playUrl(x)` (which adds a Drive key at use: results never hold keys). No CORS needed, so this works even where `read` is `proxy`.
- `read`: what `fetch()` of `download` needs from a page: `direct`, `proxy` (Dropbox, Drive without a key), `key` (Drive API), `none`.
- `reason`: the sentence to show the user whenever something is missing.

## Decisions this settles

- **Playing a user's link needs no server.** Use `play`. Only reading the bytes (to upload, to analyse, to cache) may need the proxy.
- **Listing a Drive folder needs no server**, given a Google browser key (Drive API enabled, restricted to the site's address). The key is meant to ship in the page.
- **A Dropbox folder needs a proxy**: it downloads as one zip whose first hop refuses other pages. With a `proxy`, `await ds.list(folderLink)` expands the zip in the page and `ds.fetchMedia(entry)` reads a member from the held expansion (list again if it says the expansion was dropped). The whole expansion is held in memory (entries work only in the instance that listed them) unless you pass `archives` (an `ArchiveStore`) and is capped by `maxArchiveBytes`.
- **Never keep bytes without `fetchMedia`'s checks**: a share host answers a bad link with its own HTML page, with a `200`.

Errors are `DeshareError` with a `code`; branch on the code, show the message. Measurements and sources: `docs/research/share-links-in-the-browser.md` in the package.
