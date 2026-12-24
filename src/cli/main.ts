#!/usr/bin/env node
/**
 * The deshare CLI: the same facade, in Node (where CORS does not apply, so no proxy is needed).
 * Every command prints JSON on stdout; a failure prints `{ "error": { code, message } }` and exits 1.
 * A missing command or link prints the usage and exits 2.
 *
 *   deshare resolve <link>                    what the link is, what plays, what reads
 *   deshare name <link> [--key K]             the file's or folder's own name
 *   deshare list <folder-link> [--key K] [--flat]
 *   deshare fetch <link> [--out FILE] [--accept audio,video|any] [--max-bytes N]
 *
 * `--key` defaults to $DESHARE_GOOGLE_KEY, then $GOOGLE_API_KEY.
 */
import { writeFile } from 'node:fs/promises';
import { createDeshare, DeshareError, type MediaFamily } from '../index';

const USAGE = `usage: deshare <resolve|name|list|fetch> <link> [--key K] [--flat] [--out FILE] [--accept audio,video|any] [--max-bytes N]`;

function parse(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h') flags.help = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (['flat', 'help'].includes(k)) flags[k] = true;
      else flags[k] = argv[++i] ?? '';
    } else pos.push(a);
  }
  return { cmd: pos[0], link: pos[1], flags };
}

async function main(argv: string[]): Promise<number> {
  const { cmd, link, flags } = parse(argv);
  const help = Boolean(flags.help) || cmd === 'help';
  if (help || !cmd || !link) {
    process.stderr.write(`${USAGE}\n`);
    return help ? 0 : 2;
  }
  const key = (typeof flags.key === 'string' && flags.key) || process.env.DESHARE_GOOGLE_KEY || process.env.GOOGLE_API_KEY || undefined;
  const ds = createDeshare({ keys: { google: key }, browser: false });
  const out = (v: unknown) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
  try {
    if (cmd === 'resolve') out(ds.resolve(link));
    else if (cmd === 'name') out({ name: await ds.name(link) });
    else if (cmd === 'list') out(await ds.list(link, { recursive: !flags.flat }));
    else if (cmd === 'fetch') {
      const accept = flags.accept === 'any' ? 'any' : typeof flags.accept === 'string' ? (flags.accept.split(',') as MediaFamily[]) : undefined;
      const maxBytes = flags['max-bytes'] === undefined ? undefined : Number(flags['max-bytes']);
      const got = await ds.fetchMedia(link, { accept, maxBytes });
      if (typeof flags.out === 'string') await writeFile(flags.out, new Uint8Array(await got.blob.arrayBuffer()));
      out({ name: got.name, type: got.type, family: got.family, size: got.size, provider: got.link.provider, saved: typeof flags.out === 'string' ? flags.out : undefined });
    } else {
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
    return 0;
  } catch (e) {
    const err = e instanceof DeshareError ? { code: e.code, message: e.message, provider: e.provider, status: e.status } : { code: 'error', message: String((e as Error)?.message ?? e) };
    out({ error: err });
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }); // exitCode, not exit(): a large piped output is flushed first
