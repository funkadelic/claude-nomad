import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import type { PathMap } from '../core/config.ts';
import {
  FOLDERS,
  recordPath,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  w,
} from '../test-support/synced-files.ts';
import { applyFiles } from '../test-support/synced.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
beforeEach(setUpSynced);
afterEach(tearDownSynced);

const map: PathMap = { projects: {} };
const forget = async (): Promise<string[]> =>
  (await import('./forget-missing.ts')).forgetMissing(map);
const entry = { size: 1, mtime: 1, hash: 'x' };
/** Write a record that is not about the synced files. */
const plant = async (name: 'manifestPath' | 'sharedBaselinePath', keys: string[]) => {
  const path = (await import('../core/config.ts'))[name]();
  const { buildManifest, writeManifest } = await import('./manifest.ts');
  writeManifest(path, buildManifest(Object.fromEntries(keys.map((k) => [k, entry])), 'v', 'c'));
  return (): string[] =>
    Object.keys((JSON.parse(readFileSync(path, 'utf8')) as { files: object }).files);
};

it.each(FOLDERS)('keeps in the sync repo what a stopped pull did not bring: $name', async (f) => {
  const { theirs, mine, copy, send } = syncedSteps(f);
  mine({ 'x/a.md': 'a\n', 'x/b.md': 'b\n', 'y/c.md': 'c\n', 'y/d.md': 'd\n' });
  await send();
  mine({ 'x/a.md': null, 'y/d.md': null });
  theirs({ 'y/d.md': null });
  w.rebase();
  await forget();
  await copy();
  await send();
  expect(Object.keys(w.inOrigin(f.repo)).sort()).toEqual(['x/a.md', 'x/b.md', 'y/c.md']);
  // Only this machine's own deletion counts, and those entries are still there.
  mine({ 'y/c.md': null });
  await send();
  expect(Object.keys(w.inOrigin(f.repo)).sort()).toEqual(['x/a.md', 'x/b.md']);
});

it('keeps the entry of a file the sync repo lacks too, which a pull does not bring', async () => {
  const { theirs, mine, send } = syncedSteps(FOLDERS[1]);
  mine({ 'a.md': '1\n' });
  await send();
  rmSync(join(w.proj, '.claude'), { recursive: true });
  theirs({ 'a.md': null });
  w.rebase();
  await forget();
  mine({ 'a.md': '1\n' });
  await send();
  expect(w.inOrigin(FOLDERS[1].repo)).toEqual({});
});

it.skipIf(process.platform === 'win32')('counts files behind a link as missing', async () => {
  const { inRepo, mine, send } = syncedSteps(FOLDERS[0]);
  mine({ 'x/a.md': 'a\n' });
  await send();
  rmSync(FOLDERS[0].local(), { recursive: true });
  symlinkSync(inRepo(''), FOLDERS[0].local());
  await forget();
  expect(readFileSync(recordPath(), 'utf8')).not.toContain('a.md');
});

it('forgets sessions and shared names, and returns the sessions', async () => {
  const claude = join(w.home, '.claude');
  const session = (name: string): string => join(claude, 'projects', 'p', name);
  applyFiles(claude, { 'projects/p/a.jsonl': '1\n', 'rules/a.md': 'a\n' });
  applyFiles(join(w.repo, 'shared'), { 'rules/a.md': 'a\n', 'rules/b.md': 'b\n' });
  const sessions = await plant('manifestPath', [session('a.jsonl'), session('b.jsonl')]);
  const names = await plant('sharedBaselinePath', ['rules/a.md', 'rules/b.md', 'rules/c.md']);
  expect(await forget()).toEqual([session('b.jsonl')]);
  expect(sessions()).toEqual([session('a.jsonl')]);
  expect(names()).toEqual(['rules/a.md', 'rules/c.md']);
  expect(await forget()).toEqual([]);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'forgets nothing in a folder it cannot read, and leaves the message to the pull',
  async () => {
    const claude = join(w.home, '.claude');
    const session = (name: string): string => join(claude, 'projects', 'p', name);
    applyFiles(claude, { 'projects/p/s/a.jsonl': '1\n', 'projects/q/a.jsonl': '1\n' });
    const gone = join(claude, 'projects', 'q', 'gone.jsonl');
    const sessions = await plant('manifestPath', [session('s/a.jsonl'), session('b.jsonl'), gone]);
    chmodSync(session('s'), 0);
    try {
      expect(await forget()).toEqual([gone]);
    } finally {
      chmodSync(session('s'), 0o755);
    }
    expect(sessions()).toEqual([session('s/a.jsonl'), session('b.jsonl')]);
  },
);

it('stops the pull when it cannot write', async () => {
  const { mine, send } = syncedSteps(FOLDERS[0]);
  mine({ 'x/a.md': 'a\n' });
  await send();
  mine({ 'x/a.md': null });
  // In the way of the temporary file the record is written through.
  mkdirSync(`${recordPath()}.tmp.${process.pid}`);
  await expect(forget()).rejects.toThrow('Check the free disk space');
});
