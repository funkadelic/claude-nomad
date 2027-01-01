import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import type { Merged } from './taken-back.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const OWN = 'chore: sync from test-host';
const SKILL = 'shared/skills/s';
const MEMORY = 'shared/projects/p/memory';
const PLAN = 'shared/extras/p/.planning';

let tmp: string;
let w: SyncedWorld;
/** Where each folder is here. */
let local: Record<string, string>;

const head = (ref = 'HEAD'): string => gitOut(['rev-parse', ref], w.repo);
const refs = (): string => gitOut(['for-each-ref', '--format=%(refname)', 'refs/nomad'], w.repo);
/** Commit `files` as nomad does, with the same here. */
const commit = (files: Record<string, string | null>, subject = OWN): void => {
  for (const [path, text] of Object.entries(files)) {
    const [folder, dir] = Object.entries(local).find(([at]) => path.startsWith(`${at}/`))!;
    applyFiles(dir, { [path.slice(folder.length + 1)]: text });
  }
  applyFiles(w.repo, files);
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '-m', subject], w.repo);
};
const mergedSince = async (before: string | null = head()): Promise<Merged> => {
  const { mergedSince: find } = await import('./taken-back.ts');
  const { readSynced } = await import('../sync/synced-state.ts');
  return find(w.repo, readSynced(w.repo), before);
};
const names = async (before?: string | null): Promise<string[]> =>
  [...(await mergedSince(before)).keys()].sort();
const inRepo = (path: string): string | undefined =>
  existsSync(join(w.repo, path)) ? readFileSync(join(w.repo, path), 'utf8') : undefined;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-taken-'));
  w = makeSyncedWorld(tmp);
  const { encodePath } = await import('../core/utils.json.ts');
  local = {
    [SKILL]: join(w.home, '.claude', 'skills', 's'),
    [MEMORY]: join(w.home, '.claude', 'projects', encodePath(w.proj), 'memory'),
    [PLAN]: join(w.proj, '.planning'),
  };
  const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.planning'] } };
  const start: Record<string, string> = Object.fromEntries(
    ['gone.md', 'same.md', 'mode.sh'].map((name) => [`${SKILL}/${name}`, '1\n'] as const),
  );
  applyFiles(w.repo, { 'path-map.json': JSON.stringify(map) });
  commit({ ...start, [`${MEMORY}/m.md`]: '1\n', [`${PLAN}/p.md`]: '1\n' });
  g(['push', '-q'], w.repo);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('the files that a rebase merged into a commit that waits', () => {
  const [gone, edit, fresh] = ['gone.md', 'edit.md', 'new.md'].map((name) => `${SKILL}/${name}`);
  const memory = `${MEMORY}/m.md`;

  /** Another machine changes, adds and deletes files while a commit waits here. */
  const rebased = (): string => {
    commit({ [edit]: 'mine\n' });
    const before = head();
    w.upstream({ [gone]: null, [fresh]: 'x\n', [memory]: '2\n', [`${PLAN}/p.md`]: '2\n' });
    w.rebase();
    return before;
  };

  it('are those nobody changed here since, but not in .planning', async () => {
    const before = rebased();
    expect(await names(before)).toEqual([memory, gone, fresh].sort());
    applyFiles(local[MEMORY], { 'm.md': 'changed\n' });
    applyFiles(local[SKILL], { 'gone.md': null, 'new.md': 'mine too\n' });
    expect(await names(before)).toEqual([]);
    // Something that is no file is not the same.
    mkdirSync(join(local[SKILL], 'gone.md'));
    expect(await names(before)).toEqual([]);
  });

  it('are found after the rebase of another run too, and with a commit that had some', async () => {
    const { noteHere } = await import('./taken-back.ts');
    commit({ [edit]: 'mine\n' });
    noteHere(w.repo);
    w.upstream({ [memory]: '2\n', [gone]: null, [fresh]: 'x\n' });
    w.rebase();
    const merged = await mergedSince();
    expect([...merged.keys()].sort()).toEqual([memory, gone, fresh].sort());
    // The next commit has the merged versions, and is noted with what is here.
    g(['commit', '-q', '--amend', '--no-edit', '--allow-empty'], w.repo);
    noteHere(w.repo, merged);
    expect(await names()).toEqual([memory, gone, fresh].sort());
  });

  it('are known after a push that was killed before it was recorded, until a pull', async () => {
    const { forgetHere, noteHere } = await import('./taken-back.ts');
    commit({ [edit]: 'mine\n' });
    noteHere(w.repo);
    w.upstream({ [memory]: '2\n' });
    w.rebase();
    forgetHere(w.repo);
    expect(refs()).toBe('refs/nomad/here');
    g(['push', '-q'], w.repo);
    expect(await names()).toEqual([memory]);
    forgetHere(w.repo);
    expect(refs()).toBe('');
    expect(await names()).toEqual([]);
    forgetHere(w.repo);
  });

  it('are none without such a commit', async () => {
    expect(await names()).toEqual([]);
    const before = rebased();
    expect(await names(null)).toEqual([]);
    commit({ [edit]: 'again\n' }, 'by hand');
    expect(await names(before)).toEqual([]);
    const { readSynced } = await import('../sync/synced-state.ts');
    const state = readSynced(w.repo);
    g(['branch', '-q', '--unset-upstream'], w.repo);
    const { mergedSince: find } = await import('./taken-back.ts');
    expect(find(w.repo, state, before).size).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('go by the exec bit too', async () => {
    const script = `${SKILL}/mode.sh`;
    commit({ [edit]: 'mine\n' });
    const before = head();
    w.upstreamEdit((clone) => chmodSync(join(clone, script), 0o755));
    w.rebase();
    expect(await names(before)).toEqual([script]);
    chmodSync(join(local[SKILL], 'mode.sh'), 0o755);
    expect(await names(before)).toEqual([]);
    chmodSync(join(local[SKILL], 'mode.sh'), 0o644);
    // Where git does not look at it, it says nothing.
    g(['config', 'core.fileMode', 'false'], w.repo);
    expect(await names(before)).toEqual([script]);
  });

  it.skipIf(process.platform === 'win32')('can be a program on both sides', async () => {
    const script = `${SKILL}/mode.sh`;
    for (const file of [join(w.repo, script), join(local[SKILL], 'mode.sh')])
      chmodSync(file, 0o755);
    commit({ [edit]: 'mine\n' });
    const before = head();
    w.upstream({ [gone]: '2\n' });
    w.rebase();
    applyFiles(w.repo, { [script]: '2\n' });
    g(['commit', '-q', '-a', '--amend', '--no-edit'], w.repo);
    expect(await names(before)).toEqual([gone, script]);
  });

  it('get their merged version back after the copy', async () => {
    const { restoreMerged } = await import('./taken-back.ts');
    const merged = await mergedSince(rebased());
    const copied = { [gone]: '1\n', [memory]: '1\n', [edit]: 'later\n' };
    applyFiles(w.repo, copied);
    restoreMerged(w.repo, merged, true);
    expect(Object.keys(copied).map(inRepo)).toEqual(['1\n', '1\n', 'later\n']);
    restoreMerged(w.repo, merged, false);
    expect(Object.keys(copied).map(inRepo)).toEqual([undefined, '2\n', 'later\n']);
    restoreMerged(w.repo, new Map(), false);
    restoreMerged(w.repo, new Map([[gone, undefined]]), false);
    expect(inRepo(memory)).toBe('2\n');
  });
});

describe('a commit that a push took back', () => {
  const PATH = `${SKILL}/edit.md`;

  it('waits again after a push that stopped, with the files as they are', async () => {
    const { putBackTaken, takeBack } = await import('./taken-back.ts');
    commit({ [PATH]: 'mine\n' });
    const waiting = head();
    takeBack(w.repo, '@{u}');
    expect(head()).toBe(head('@{u}'));
    applyFiles(w.repo, { [PATH]: 'later\n' });
    putBackTaken(w.repo);
    expect([head(), refs(), inRepo(PATH)]).toEqual([waiting, '', 'later\n']);
    putBackTaken(w.repo);
    expect(head()).toBe(waiting);
  });

  it('is forgotten once there is a new commit, or the push is over', async () => {
    const { forgetTaken, noteHere, putBackTaken, takeBack } = await import('./taken-back.ts');
    commit({ [PATH]: 'mine\n' });
    takeBack(w.repo, '@{u}');
    g(['commit', '-q', '-m', OWN], w.repo);
    g(['commit', '-q', '--allow-empty', '-m', 'another'], w.repo);
    const now = head();
    putBackTaken(w.repo);
    expect([head(), refs()]).toEqual([now, '']);
    noteHere(w.repo);
    takeBack(w.repo, '@{u}');
    forgetTaken(w.repo, false);
    expect(refs()).toBe('refs/nomad/here');
    forgetTaken(w.repo, true);
    expect(refs()).toBe('');
    putBackTaken(w.repo);
    expect(head()).toBe(head('@{u}'));
  });

  it('does not come back when nothing was taken back from it', async () => {
    const { putBackTaken, takeBack } = await import('./taken-back.ts');
    commit({ [PATH]: 'mine\n' });
    const waiting = head();
    takeBack(w.repo, 'HEAD');
    putBackTaken(w.repo);
    expect([head(), refs()]).toEqual([waiting, '']);
  });
});
