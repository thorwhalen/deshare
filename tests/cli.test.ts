/** The one-command test: the built CLI resolves a pasted link, offline (run `npm run build` first). */
import { execFileSync, spawnSync } from 'node:child_process';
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
      execFileSync('node', [CLI, 'list', 'not a link'], { encoding: 'utf8' });
    } catch (e) {
      out = (e as { stdout: string }).stdout;
    }
    expect(JSON.parse(out).error.code).toBe('unsupported');
  });
  it('a missing link prints the usage and exits 2; asking for help exits 0', () => {
    const exit = (...args: string[]) => {
      const { status, stderr } = spawnSync('node', [CLI, ...args], { encoding: 'utf8' });
      expect(stderr).toContain('usage: deshare');
      return status;
    };
    expect([exit(), exit('fetch'), exit('resolve', '--key', 'K')]).toEqual([2, 2, 2]);
    expect([exit('--help'), exit('fetch', '--help'), exit('help'), exit('-h'), exit('fetch', '-h')]).toEqual([0, 0, 0, 0, 0]);
  });
});
