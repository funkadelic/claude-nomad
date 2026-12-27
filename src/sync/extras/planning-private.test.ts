// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { g } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';

const PLANNING = 'shared/extras/p/.planning';

let tmp: string;
let w: SyncedWorld;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-planning-'));
  w = makeSyncedWorld(tmp);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const here = (files: Record<string, string>): void => applyFiles(join(w.proj, '.planning'), files);
const inRepo = (files: Record<string, string>): void => applyFiles(join(w.repo, PLANNING), files);
/** What push leaves out, with `/`. */
const left = async (): Promise<string[]> => {
  const [{ planningRoot }, { privatePlanning }] = await Promise.all([
    import('./core.ts'),
    import('./planning-private.ts'),
  ]);
  return [...privatePlanning(planningRoot('p', w.proj), w.repo)]
    .map((rel) => rel.replaceAll('\\', '/'))
    .sort();
};

it('leaves out hidden files, and folders with nothing else in them', async () => {
  here({
    '.gitignore': 'own/\n*.private\n!shown.private\n',
    'a.private': 'x',
    'shown.private': 'x',
    'own/d/f': 'x',
    'mixed/b.private': 'x',
    'mixed/open.md': 'x',
    'n/.gitignore': 'f\n',
    'n/f': 'x',
  });
  expect(await left()).toEqual(['a.private', 'mixed/b.private', 'n/f', 'own', 'own/d', 'own/d/f']);
});

it('leaves out a hidden .gitignore, but not one that hides itself', async () => {
  here({ '.gitignore': 'own/\n', 'own/.gitignore': 'x\n', 'n/.gitignore': '*\n', 'n/a.md': 'x' });
  expect(await left()).toEqual(['n/a.md', 'own', 'own/.gitignore']);
});

it('goes by the rules here, and by those only the sync repo has', async () => {
  here({ '.gitignore': '*.mine\n', 'a.mine': 'x', 'b.old': 'x', 'd/c.theirs': 'x' });
  inRepo({ '.gitignore': '*.old\n', 'd/.gitignore': '*.theirs\n' });
  expect(await left()).toEqual(['a.mine', 'd', 'd/c.theirs']);
});

it('does not leave out a hidden file that git has, in any spelling', async () => {
  inRepo({ 'A.private': '1' });
  w.commit();
  here({ '.gitignore': '*.private\n', 'a.private': '2' });
  expect(await left()).toEqual([]);
});

it('compares names on macOS with the accents in the form Git uses', async () => {
  here({ '.gitignore': 'caf\u00e9.md\n', 'cafe\u0301.md': 'x', 'open\u0301.md': 'x' });
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  expect(await left()).toEqual(['cafe\u0301.md']);
  const [{ planningRoot }, { unsharedPlanning }, { readSynced }] = await Promise.all([
    import('./core.ts'),
    import('./planning-private.ts'),
    import('../synced-state.ts'),
  ]);
  const hidden = unsharedPlanning(planningRoot('p', w.proj), readSynced(w.repo));
  expect([...hidden]).toEqual(['cafe\u0301.md']);
});

it('stops with a message when git cannot list what it tracks', async () => {
  here({ '.gitignore': '*.private\n', 'a.private': 'x' });
  writeFileSync(join(w.repo, '.git', 'index'), 'damaged');
  await expect(left()).rejects.toThrow('could not read what the other machines synced');
});

it('leaves out nothing without rules or without a git folder', async () => {
  here({ 'a.md': 'x' });
  expect(await left()).toEqual([]);
  here({ '.gitignore': '*\n' });
  rmSync(join(w.repo, '.git'), { recursive: true });
  expect(await left()).toEqual([]);
});

it.skipIf(process.platform === 'win32')('takes no rules from a linked .gitignore', async () => {
  here({ real: '*.private\n', 'a.private': 'x' });
  symlinkSync('real', join(w.proj, '.planning', '.gitignore'));
  inRepo({ '.gitignore': '*.private\n' });
  expect(await left()).toEqual([]);
});

it('takes for private what is not upstream and hidden here, or all of it without git', async () => {
  w.upstream({ [`${PLANNING}/A.private`]: '1', [`${PLANNING}/.gitignore`]: '*.md\n' });
  w.rebase();
  const [{ planningRoot }, { unsharedPlanning }, { readSynced }] = await Promise.all([
    import('./core.ts'),
    import('./planning-private.ts'),
    import('../synced-state.ts'),
  ]);
  const root = planningRoot('p', w.proj);
  const state = readSynced(w.repo);
  expect([...unsharedPlanning(root, state)]).toEqual([]);
  here({ '.gitignore': '*.private\n', 'a.private': '2', 'b.private': 'x', 'c.md': 'x' });
  // The user's own ignore file is no rule of the folder, as for a project's `.claude`.
  applyFiles(tmp, { 'own-ignore': '*.md\n' });
  g(['config', 'core.excludesFile', join(tmp, 'own-ignore')], w.repo);
  expect([...unsharedPlanning(root, state)]).toEqual(['b.private']);
  rmSync(join(w.repo, '.git'), { recursive: true });
  expect([...unsharedPlanning(root, state)].sort()).toEqual(['b.private', 'c.md']);
});

it('counts an edited hidden file as a difference only if it is a synced one', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.planning'] } };
  w.upstream({ 'path-map.json': JSON.stringify(map), [`${PLANNING}/synced.private`]: '1' });
  w.rebase();
  here({ '.gitignore': '*.private\n', 'synced.private': '2', 'old.private': '2' });
  inRepo({ '.gitignore': '*.private\n', 'old.private': '1' });
  const { divergenceCheckExtras } = await import('./extras.ts');
  expect(divergenceCheckExtras('ts')).toEqual({ keptLocal: 1, replaced: 0 });
  // Without git nobody can tell, so both count.
  rmSync(join(w.repo, '.git'), { recursive: true });
  expect(divergenceCheckExtras('ts')).toEqual({ keptLocal: 2, replaced: 0 });
});
