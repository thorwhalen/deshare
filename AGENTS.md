# Agent notes for developing deshare

You are working on the package itself. Agents *using* deshare in an app read `skills/deshare/SKILL.md` instead.

- The vocabulary is `src/types.ts` (`Resolved`, `Entry`, `Adapter`, `DeshareError`). The facade is `src/deshare.ts` (`createDeshare`: `resolve`, `playUrl`, `name`, `list`, `fetchMedia`; `proxyVia`). Providers are `src/adapters/*.ts`, one per provider, in the order of `defaultAdapters()`; the plain URL is last.
- Seams (each one option, with a working default): `fetch`, `proxy` (default none: `needs-proxy`), `keys` (default none: `needs-key`), `adapters`. Not seams: the sniffer (`src/sniff.ts`), error wording, the CLI's parsing.
- **A provider's behaviour is measured, not assumed.** Before changing an adapter's `read`, `play` or `download`, measure the live answer (status, `Access-Control-*`, `Location`, `Content-Disposition`) with an `Origin` header, and record it in `docs/research/share-links-in-the-browser.md` with the date. Never paste a real link: `rlkey`, `st` and redirect tokens are bearer secrets.
- Resolving stays pure (no socket, never throws). Messages never carry a key or a bearer parameter: use `redact`.
- This repo is public: no private project, client or person names in code, tests, docs or issues.
- Commands: `npm run typecheck && npm run build && npm test` (the CLI test runs `dist/`, so build first). Definition of done: all green, and `node dist/cli/main.js resolve 'https://www.dropbox.com/scl/fo/a/b?rlkey=x&dl=0'` prints `kind: archive, read: proxy`.
- Publishing: CI publishes with npm trusted publishing (OIDC) when a push to `main` has `[publish-npm]` in its commit subject. Bump `version` in `package.json` in the same commit.
