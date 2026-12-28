import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PROJECT = 'shared/projects/p';
const ONLY = 'that only a .gitignore in the sync repo hides';

let tmp: string;
let w: SyncedWorld;
let out: string[];
let memory: string;

type Files = Record<string, string | null>;
const here = (files: Files): void => applyFiles(memory, files);
const inRepo = (files: Files): void => applyFiles(join(w.repo, PROJECT, 'memory'), files);
/** Repo paths of what it says the sync repo hides, after a push that copied nothing or would copy `changed`. */
const report = async (
  opts: { dryRun?: boolean; isPulledFirst?: boolean } = {},
  changed: string[] = [],
  unsent: string[] = [],
): Promise<string[]> => {
  out.length = 0;
  const { reportUnsent } = await import('./private-unsent.ts');
  const would = { selection: { changed: new Set(changed.map((rel) => join(memory, rel))) } };
  const files = unsent.map((rel) => ({ abs: join(memory, rel), path: `${PROJECT}/memory/${rel}` }));
  return reportUnsent(w.repo, files, would, opts);
};
const said = (): string => out.join('\n');

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-private-unsent-'));
  w = makeSyncedWorld(tmp);
  out = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void out.push(m));
  }
  memory = join(w.home, '.claude', 'projects', encodePath(w.proj), 'memory');
  inRepo({ 'shared.md': 'x\n' });
  w.commit();
  here({ 'shared.md': 'x\n', 'n.md': 'x\n', 'open.txt': 'x\n' });
  inRepo({ '.gitignore': '*.md\n' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

it('names the files only a .gitignore in the sync repo hides, and where to put one', async () => {
  expect(await report()).toEqual([`${PROJECT}/memory/n.md`]);
  expect(said()).toContain(`did not send 1 file ${ONLY}: ${join(memory, 'n.md')}.`);
  expect(said()).toContain(`put an empty or edited one here and push: ${memory}`);
  // One here that hides less counts the same.
  here({ '.gitignore': 'other\n' });
  expect(await report()).toEqual([`${PROJECT}/memory/n.md`]);
});

it('says nothing when a rule here hides them too, or the sync repo has none', async () => {
  here({ '.gitignore': '*.md\n' });
  expect(await report()).toEqual([]);
  here({ '.gitignore': 'n.md\n' });
  expect(await report()).toEqual([]);
  here({ '.gitignore': null });
  inRepo({ '.gitignore': null });
  expect(await report()).toEqual([]);
  expect(said()).toBe('');
});

it('goes by what a dry run would copy, and leaves the message to a pull that comes first', async () => {
  expect(await report({ dryRun: true, isPulledFirst: true })).toHaveLength(1);
  expect(said()).toBe('');
  expect(await report({ dryRun: true })).toHaveLength(1);
  expect(said()).toContain('would not send 1 file');
  here({ '.gitignore': '' });
  expect(await report({ dryRun: true }, ['.gitignore'])).toEqual([]);
  // Not copied, as the sync repo has a newer one.
  expect(await report({ dryRun: true })).toHaveLength(1);
});

it('names files that were never sent and that no rule explains', async () => {
  expect(await report({}, [], ['open.txt'])).not.toContain('open.txt');
  expect(said()).toContain('did not send 1 file that no push ever sent');
  expect(said()).toContain(`${join(memory, 'open.txt')}. To send them`);
});
