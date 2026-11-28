/**
 * Any http(s) address that is nobody's share link: it passes through as itself. Whether its host
 * lets other pages read it (CORS) is only known by trying, so `read` is `direct`, and the facade
 * falls back to the proxy, when one is configured, on a refusal. Registered last.
 */
import type { Adapter, Resolved } from '../types';
import { lastSegment } from '../urls';

function resolveHttp(url: URL, { input }: { input: string }): Resolved {
  return { input, provider: 'http', kind: 'file', name: lastSegment(url), play: url.href, download: url.href, read: 'direct', downloadEndpoint: false };
}

/** A plain URL's name: its last path segment, else its host (no request: `fetchMedia` reads the declared name). */
export const http: Adapter = {
  id: 'http',
  resolve: resolveHttp,
  async name(link) {
    return link.name ?? new URL(link.download ?? link.input).hostname;
  },
};
