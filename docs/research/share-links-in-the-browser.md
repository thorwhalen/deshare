# Share links in the browser: what a page can play, read and list (2026-11-28)

## Summary and recommendation

A share link is not a download URL, and in a browser there are two different "direct URLs": one a media element can **play** (media elements follow redirects and need no CORS) and one `fetch()` can **read** (which needs the host's CORS permission at every redirect hop). Measured today: Dropbox's share links can be played but not read from a page (the first hop, `www.dropbox.com`, answers `302` with no `Access-Control-Allow-Origin`), while the content host they redirect to allows any origin. Google Drive's API answers CORS for any origin, so a page with a referrer-restricted browser key lists a folder shared "anyone with the link" and reads its files directly. No existing npm package covers share links with folder semantics and honest CORS answers, so deshare is new code, composing small dependencies (fflate for zip folders, later) rather than wrapping a resolver.

Recommendation, as built in v0.1: resolution is pure and offline (`resolve`), every result says what plays, what reads and what reading needs (`direct`, `proxy`, `key`, `none`), with a reason whenever something is missing; reading through a proxy is a strategy the caller passes (`proxy`), defaulting to none and an honest `needs-proxy` error.

## Measurements

Method: `curl` with `Origin: https://example-app.test`-style headers against live links, recording status, `Access-Control-*`, `Location`, `Content-Type`, `Content-Disposition`, `Content-Length` (values redacted here). A preflight (`OPTIONS` with `Access-Control-Request-Method`) where relevant.

| Request | Answer |
|---|---|
| Dropbox folder link `www.dropbox.com/scl/fo/…?rlkey=…&dl=1` | `302` to `https://<id>.dl.dropboxusercontent.com/zip_download_get/…`, no `Access-Control-Allow-Origin`. Preflight: `405`. |
| that redirect target, `Range: bytes=0-0` | `200` (Range ignored), `Content-Type: application/zip`, `Access-Control-Allow-Origin: *`, exposes `Content-Disposition`, `Content-Length`, `Content-Range`, `Accept-Ranges`; `Content-Disposition: attachment; filename="<folder>.zip"`. |
| host swap `dl.dropboxusercontent.com/scl/fo/…` (folder) | `404` (with `Access-Control-Allow-Origin: *`). |
| Dropbox file link `www.dropbox.com/scl/fi/…?rlkey=…&dl=1` (2026-12-04, a small public PDF) | `302` to the content host, no `Access-Control-Allow-Origin`. |
| host swap `dl.dropboxusercontent.com/scl/fi/…?rlkey=…` (file), `Origin` + `Range: bytes=0-0`, with `dl=0` and `dl=1` | `206`, `Access-Control-Allow-Origin: *`, exposes `Content-Disposition`, `Content-Range`, `Accept-Ranges: bytes`; `Content-Disposition: attachment; filename=…`. Preflight (`Access-Control-Request-Headers: range`): `200`, allows `Range`, `max-age 600`. |
| legacy Dropbox `www.dropbox.com/s/<id>/<name>?dl=1` (2026-12-04, public links) | `302` to `www.dropbox.com/scl/fi/…`, `302` to `*.dl.dropboxusercontent.com/…`, `302` (relative, same host) to `/cd/0/inline2/…/file?dl=1`: three hops before the bytes. |
| host swap `dl.dropboxusercontent.com/s/<id>/<name>`, `Origin` + `Range: bytes=0-0` (2026-12-04, with and without a query) | `206`, `Access-Control-Allow-Origin: *`, `Content-Range`: legacy `/s/` links read directly too. |
| iCloud Drive `POST ckdatabasews.icloud.com/database/1/com.apple.cloudkit/production/public/records/resolve` with `{"shortGUIDs":[{"value":"<id>"}]}`, `Content-Type: text/plain`, `Origin` set (2026-12-04, five public links) | `200`, `Access-Control-Allow-Origin: *`. A file's `rootRecord.fields` has `fileContent.value.downloadURL` (a `${f}` placeholder for the name), `encryptedBasename` (base64 of the UTF-8 name), `extension`, `size`; a folder's record has no `fileContent`; an unknown id is `200` with `serverErrorCode: NOT_FOUND`. The `ckjs*` query parameters are not needed. Preflight for `content-type` allowed (`*`, max-age 86400). |
| iCloud download URL `*.icloud-content.com/…`, `Origin` + `Range: bytes=0-0` | `206`, `Access-Control-Allow-Origin` echoes the origin, `Access-Control-Allow-Headers` allows `Range` on a preflight (`200`), `Accept-Ranges: bytes`, `Content-Range`, `Content-Disposition: attachment; filename="<the ${f} value>"`, `Cache-Control: max-age=2592000`; no `Access-Control-Expose-Headers`, so a page cannot read `Content-Disposition` or `Content-Range`. The URL's `e` query parameter is an epoch expiry about 15 minutes after the lookup. |
| Drive API `www.googleapis.com/drive/v3/files?q=…` (no key) | `403 PERMISSION_DENIED`, `Access-Control-Allow-Origin` echoing the origin. |
| Drive API preflight with `Access-Control-Request-Headers: x-goog-api-key` | `200`, allows the header, `max-age 3600`. |
| `drive.usercontent.google.com/download?id=…`, `drive.google.com/uc?…` | no CORS header seen. |

Consequences, as encoded in the adapters:

- Dropbox file (`/scl/fi/`): `play` = the link with `raw=1`; `download` = the link with the host swapped for `dl.dropboxusercontent.com` and `dl=1`; `read: direct`, no proxy (measured 2026-12-04). Legacy `/s/` file links the same (measured 2026-12-04). A redirect-only proxy is needed only for folders and `dl.dropbox.com`. Folder: `kind: archive` (one zip of the whole folder; its files have no links of their own), `read: proxy`; its name is the zip's `Content-Disposition`, read from the headers only (the request is aborted).
- Drive file: with a key, `download` is `files/<id>?alt=media` with the key in the `X-Goog-Api-Key` header (`read: key`), and `play` carries `key=` in the URL (a media element cannot send headers; a browser key is public by design). Without a key, `play` is the usercontent download endpoint and `read: proxy`. Folder: `files.list` with `'<id>' in parents`, paged, recursive with a cycle guard.
- iCloud Drive file: `locate` (called by `play`, `fetchMedia`; `name` too) POSTs the lookup and builds `download` from the record (name from `encryptedBasename`), `read: direct`; a record of type `structure` (a folder: two of the five public links measured; no `fileContent`) is refused, as needs a signed-in account (unmeasured beyond that). The URL expires in about 15 minutes, so a `Resolved` never holds it. A media element playing it (not run in a browser here: the same GET as measured) needs no CORS.
- OneDrive's anonymous `https://api.onedrive.com/v1.0/shares/u!<base64url(link)>/root/content` (measured 2026-12-05, error answers only: no live public file or folder link was available, and the one public link found in a forum post is dead). A well-formed token for a link that does not exist answers `400` (`invalidResourceId`) or `404` (`itemNotFound`, "Requested sharing link could not be found"); both carry `Access-Control-Allow-Origin` (the page's origin, or `*`) and expose `Content-Range`, `Location`, `Content-Disposition`. The preflight (`OPTIONS`, `Access-Control-Request-Headers: range`) answers `200`, allows `GET`, `Range`, `Authorization` and `Prefer`, `max-age 30 days`. So the endpoint speaks CORS to any page. The success path for a personal file link was measured on 2026-12-08 (next bullet); the folder path (`/children`) remains unmeasured.
- The success path, measured 2026-12-08 against two live public personal `1drv.ms/u/s!…` file links that open-source READMEs cite: the anonymous `api.onedrive.com/v1.0/shares/u!<base64url(link)>/root/content` answers **401** (`unauthenticated`) for both, so the candidate rule no longer yields the file. The short link itself redirects to `onedrive.live.com/:u:/g/personal/…?…&migratedtospo=true&redeem=…` (personal OneDrive shares have moved to SharePoint), and that page answers **403** to a non-browser client, with or without `download=1`. For personal OneDrive, no pure rewrite of a share link reaches the bytes any more: a download needs a signed-in browser session or an authenticated Microsoft Graph call. Business SharePoint "Anyone" links (`*.sharepoint.com`, often said to download anonymously with `?download=1`) were not measured. **Decision: personal OneDrive links stay recognised and refused, now as measured; business SharePoint links stay refused, unmeasured.** An authenticated Graph resolver would be a strategy the caller passes (like `proxy`), not a rule in `resolve`.

## Existing libraries (npm), with licences

| Package | Licence | What it is | Verdict |
|---|---|---|---|
| [nurlresolver](https://www.npmjs.com/package/nurlresolver) [1] | MIT | "url resolver for node": scrapes file-hosting pages with `got`, `scrape-it`, `tough-cookie` | avoid: Node-only, scraping, no folders |
| [drive-url](https://www.npmjs.com/package/drive-url) [2], [dg-url](https://www.npmjs.com/package/dg-url) [3] | MIT | string rewrites of a Drive (and Dropbox) link to a download link; last released 2023 and 2022 | study only: no folders, no CORS, no checks |
| [onedrive-link](https://www.npmjs.com/package/onedrive-link) [4] | MIT | a CLI generating OneDrive download links | measure its rule before adopting it |
| [fflate](https://github.com/101arrowz/fflate) [5] | MIT, 0 dependencies | streaming zip/deflate in the browser | depended on (deshare 0.2): Dropbox folders are expanded in the page |
| [@zip.js/zip.js](https://www.npmjs.com/package/@zip.js/zip.js) [6] | BSD-3-Clause | zip reading with Web Streams | alternative to fflate |
| [file-type](https://www.npmjs.com/package/file-type) [7] | MIT | magic-number detection of hundreds of binary formats, browser build, Web streams | seam candidate for a richer sniffer; v0.1 ships a small built-in table |
| [music-metadata](https://www.npmjs.com/package/music-metadata) [8] | MIT | audio tags and durations, browser | later: titles and durations of listed files |
| [@extractus/oembed-extractor](https://www.npmjs.com/package/@extractus/oembed-extractor) [9] | MIT | oEmbed discovery | later: podcast and media pages |

Inspiration: [graze](https://github.com/thorwhalen/graze) (Python) `share_links` and `fetch_media` [10]. Ideas taken: resolution as a pure mapping that refuses with a reason rather than guessing; a folder link as an *archive*; query parameters kept verbatim because `rlkey` and `resourcekey` are bearer secrets; *download endpoint* versus host page (an HTML body on a raw-download endpoint is the host's sign-in or preview page); providers as adapters. Left behind: a module-level mutable registry (deshare takes `adapters` as an option), and a single `direct_url` (a page needs `play` and `download` apart, with what reading needs).

## Terminology

*Share link* (what a person copies), *direct download URL* (whose body is the content), *CORS* (Cross-Origin Resource Sharing: a host's permission for other pages to read its answers [11]), *no-CORS media request* (media elements load cross-origin resources without that permission [12]), *browser API key* (a Google key restricted by HTTP referrer, meant to be public [13]).

## REFERENCES

1. [nurlresolver on npm](https://www.npmjs.com/package/nurlresolver)
2. [drive-url on npm](https://npmjs.org/package/drive-url)
3. [dg-url on libraries.io](https://libraries.io/npm/dg-url)
4. [onedrive-link on npm](https://www.npmjs.com/package/onedrive-link)
5. [fflate (GitHub)](https://github.com/101arrowz/fflate), and its [buildless guide](https://github.com/101arrowz/fflate/wiki/Guide:-Modern-(Buildless))
6. [@zip.js/zip.js on npm](https://www.npmjs.com/package/@zip.js/zip.js)
7. [file-type on npm](https://www.npmjs.com/package/file-type)
8. [music-metadata on npm](https://www.npmjs.com/package/music-metadata)
9. [@extractus/oembed-extractor on npm](https://www.npmjs.com/package/@extractus/oembed-extractor)
10. [graze (GitHub)](https://github.com/thorwhalen/graze)
11. [MDN: Cross-Origin Resource Sharing](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS)
12. [WHATWG HTML: media elements fetch in no-cors mode unless `crossorigin` is set](https://html.spec.whatwg.org/multipage/media.html#concept-media-load-resource)
13. [Google Cloud: API key restrictions (HTTP referrers)](https://cloud.google.com/docs/authentication/api-keys#adding-application-restrictions)
