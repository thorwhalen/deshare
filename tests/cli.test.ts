/** The one-command test: the built CLI resolves a pasted link, offline (run `npm run build` first). */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const run = (...args: string[]) => JSON.parse(execFileSync('node', [CLI, ...args], { encoding: 'utf8' }));

describe.skipIf(!existsSync(CLI))('cli', () => {
  it('resolve prints what a Dropbox folder link is, and what reading it needs', () => {
    expect(run('resolve', 'https://www.dropbox.com/scl/fo/q7/z?rlkey=abc&dl=0')).toMatchObject({ provider: 'dropbox', kind: 'archive', read: 'proxy' });
  });
  it('a failure is JSON with a code, exit 1', () => {
    let out = '';
    try {
      execFileSync('node', [CLI, 'list', 'https://www.dropbox.com/scl/fo/q7/z?rlkey=abc'], { encoding: 'utf8' });
    } catch (e) {
      out = (e as { stdout: string }).stdout;
    }
    expect(JSON.parse(out).error.code).toBe('unsupported');
  });
});
