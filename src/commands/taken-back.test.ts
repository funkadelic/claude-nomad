import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as utils from '../core/utils.ts';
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

  /** What a pull does once the synced files are here. */
  const pulled = async (before: string | null = head(), isFailed = false): Promise<void> => {
    const { renewHere } = await import('./taken-back.ts');
    const { readSynced } = await import('../sync/synced-state.ts');
    renewHere(w.repo, { ...readSynced(w.repo), isFailed }, before ?? undefined);
  };
  /** A noted commit waits, another machine has changed two files, and nomad has rebased. */
  const noted = async (): Promise<string> => {
    const { followRebase, noteHere } = await import('./taken-back.ts');
    commit({ [edit]: 'mine\n' });
    noteHere(w.repo);
    const before = head();
    w.upstream({ [memory]: '2\n', [gone]: null });
    w.rebase();
    followRebase(w.repo, before);
    return before;
  };
  const unsure = async (merged: Merged): Promise<string> => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    (await import('./taken-back.ts')).reportUnsure(w.repo, merged);
    const text = said.mock.calls.join('\n');
    said.mockRestore();
    return text;
  };

  it('are known after a push that was killed before it was recorded, until a pull', async () => {
    await noted();
    await pulled();
    expect(refs()).toBe('refs/nomad/here');
    g(['push', '-q'], w.repo);
    const merged = await mergedSince();
    expect([...merged.keys()].sort()).toEqual([memory, gone].sort());
    expect(await unsure(merged)).toBe('');
    // The pull kept both as they were here, and then brought them.
    await pulled();
    expect([...(await mergedSince()).keys()].sort()).toEqual([memory, gone].sort());
    applyFiles(local[MEMORY], { 'm.md': '2\n' });
    applyFiles(local[SKILL], { 'gone.md': null });
    await pulled();
    expect(refs()).toBe('');
    expect(await names()).toEqual([]);
  });

  it('are found when git fails once to read what was noted', async () => {
    await noted();
    let failed = 0;
    vi.resetModules();
    vi.doMock('../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utils>();
      const gitCaptureRaw: typeof utils.gitCaptureRaw = (args, ...rest) => {
        if (args[0] === 'for-each-ref' && failed++ === 0) throw new Error('git failed');
        return actual.gitCaptureRaw(args, ...rest);
      };
      return { ...actual, gitCaptureRaw };
    });
    try {
      // Without the note, they would be none: the rebase was before this.
      expect(await names()).toEqual([memory, gone].sort());
    } finally {
      vi.doUnmock('../core/utils.ts');
    }
    expect(failed).toBe(2);
  });

  it('are not those changed back here after a pull', async () => {
    await noted();
    applyFiles(local[MEMORY], { 'm.md': '2\n' });
    // Not when the pull could not tell what is synced, or had nothing to start from.
    await pulled(head(), true);
    await pulled(null);
    const note = head('refs/nomad/here');
    applyFiles(local[MEMORY], { 'm.md': '1\n' });
    expect(await names()).toEqual([memory, gone].sort());
    applyFiles(local[MEMORY], { 'm.md': '2\n' });
    await pulled();
    expect(head('refs/nomad/here')).not.toBe(note);
    applyFiles(local[MEMORY], { 'm.md': '1\n' });
    // The pull left the other one as it was here.
    expect(await names()).toEqual([gone]);
    commit({ [edit]: 'again\n' }, 'by hand');
    const last = head('refs/nomad/here');
    await pulled();
    g(['branch', '-q', '--unset-upstream'], w.repo);
    const { renewHere } = await import('./taken-back.ts');
    renewHere(w.repo, {} as Parameters<typeof renewHere>[1], head());
    expect(head('refs/nomad/here')).toBe(last);
  });

  it('have a note until the commit went out, also one sent by hand after a rebase by hand', async () => {
    const { noteHere } = await import('./taken-back.ts');
    commit({ [edit]: 'mine\n' });
    noteHere(w.repo);
    const note = head('refs/nomad/here^');
    await pulled();
    expect(head('refs/nomad/here^')).toBe(note);
    w.upstream({ [memory]: '2\n' });
    w.rebase();
    g(['push', '-q'], w.repo);
    applyFiles(local[MEMORY], { 'm.md': '2\n' });
    await pulled();
    expect(refs()).toBe('');
  });

  it('are noted by a pull for the commit of an older nomad too', async () => {
    const before = rebased();
    await pulled(before);
    expect(refs()).toBe('refs/nomad/here');
    expect(await names()).toEqual([memory, gone, fresh].sort());
  });

  it('are named after a rebase or an amend by hand, also after a pull', async () => {
    const { followRebase, noteHere } = await import('./taken-back.ts');
    commit({ [edit]: 'mine\n' });
    noteHere(w.repo);
    const before = head();
    w.upstream({ [memory]: '2\n' });
    w.rebase();
    followRebase(w.repo, head());
    await pulled();
    const merged = await mergedSince();
    expect([...merged.keys()]).toEqual([memory]);
    expect(await unsure(merged)).toContain(
      `this push leaves 1 file as the sync repo has them, as the commit of an earlier push was changed there: ${memory}`,
    );
    expect(await unsure(new Map())).toBe('');
    // Not when this pull made the rebase.
    await pulled(before);
    expect(await names()).toEqual([memory]);
    expect(await unsure(merged)).toBe('');
  });

  it('do not go by a note whose commit was undone, or that is damaged or of an older nomad', async () => {
    const { noteHere } = await import('./taken-back.ts');
    const again = (): void => {
      g(['reset', '-q', '--hard', '@{u}'], w.repo);
      commit({ [edit]: 'mine\n', [memory]: 'mine\n' });
    };
    again();
    noteHere(w.repo);
    const note = head('refs/nomad/here');
    // Undone: nothing waits, or the commit of an older nomad, which has another date.
    g(['reset', '-q', '--hard', '@{u}'], w.repo);
    expect(await names()).toEqual([]);
    again();
    g(['commit', '-q', '--amend', '--reset-author', '--no-edit', '--date=2001-01-01'], w.repo);
    applyFiles(w.repo, { [memory]: 'later\n' });
    g(['commit', '-q', '-a', '-m', OWN, '--date=2002-02-02'], w.repo);
    expect(await names()).toEqual([]);
    // The commit is there, but not the note of it.
    const file = join(w.repo, '.git', 'refs', 'nomad', 'here');
    const broken = [head('HEAD~1^{tree}'), 'x', note.replace(/./g, 'f')];
    for (const text of broken) {
      writeFileSync(file, `${text}\n`);
      expect(await names()).toEqual([]);
      expect(await names('HEAD~1')).toEqual([memory]);
      // Git does not write over what is no id at all.
      rmSync(file);
      noteHere(w.repo);
      expect(await names()).toEqual([]);
    }
  });

  it('can be a deleted file in a repo with longer ids', async () => {
    const { noteHere } = await import('./taken-back.ts');
    const repo = join(tmp, 'sha256');
    g(['init', '-q', '--object-format=sha256', repo], tmp);
    for (const key of ['name', 'email']) g(['config', `user.${key}`, 't'], repo);
    applyFiles(repo, { 'a.md': '1\n', 'b.md': '1\n' });
    g(['add', '-A'], repo);
    g(['commit', '-q', '-m', OWN], repo);
    noteHere(repo, new Map([['a.md', undefined]]));
    expect(gitOut(['ls-tree', '--name-only', 'refs/nomad/here'], repo)).toBe('b.md');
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

  it('hands its note on to the commit that a stopped push made of it', async () => {
    const { followRebase, noteHere, putBackTaken, reportUnsure, takeBack } =
      await import('./taken-back.ts');
    const memory = `${MEMORY}/m.md`;
    const merging = (): string => {
      commit({ [PATH]: 'mine\n' });
      noteHere(w.repo);
      w.upstream({ [memory]: `${head()}\n` });
      const before = head();
      w.rebase();
      followRebase(w.repo, before);
      takeBack(w.repo, '@{u}');
      return head('refs/nomad/here^{tree}');
    };
    const tree = merging();
    // Within the same second, it would be the same commit.
    g(['commit', '-q', '-m', OWN, '--date=2001-01-01T00:00:00Z'], w.repo);
    putBackTaken(w.repo);
    expect(refs()).toBe('refs/nomad/here');
    expect([head('refs/nomad/here^'), head('refs/nomad/here^{tree}')]).toEqual([head(), tree]);
    const merged = await mergedSince();
    expect([...merged.keys()]).toEqual([memory]);
    // It may have been changed back here since, so it is named, also after the next rebase.
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = head();
    w.upstream({ [`${SKILL}/gone.md`]: null });
    w.rebase();
    followRebase(w.repo, before);
    reportUnsure(w.repo, merged);
    expect(said.mock.calls.join()).toContain(memory);
    // Not to what someone else made, nor to what others sent.
    g(['reset', '-q', '--hard', '@{u}'], w.repo);
    merging();
    const note = head('refs/nomad/here');
    g(['commit', '-q', '-m', 'by hand'], w.repo);
    putBackTaken(w.repo);
    expect(head('refs/nomad/here')).toBe(note);
    g(['reset', '-q', '--hard', '@{u}'], w.repo);
    merging();
    const last = head('refs/nomad/here');
    w.upstream({ [`${SKILL}/same.md`]: '3\n' });
    g(['fetch', '-q'], w.repo);
    g(['reset', '-q', '--hard', '@{u}'], w.repo);
    putBackTaken(w.repo);
    expect(head('refs/nomad/here')).toBe(last);
  });

  it('does not come back when nothing was taken back from it', async () => {
    const { noteHere, putBackTaken, takeBack } = await import('./taken-back.ts');
    commit({ [PATH]: 'mine\n' });
    const waiting = head();
    noteHere(w.repo);
    const note = head('refs/nomad/here');
    takeBack(w.repo, 'HEAD');
    putBackTaken(w.repo);
    expect([head(), refs()]).toEqual([waiting, 'refs/nomad/here']);
    expect(head('refs/nomad/here')).toBe(note);
    // Nor does a push that was stopped after it noted its new commit change that note.
    takeBack(w.repo, '@{u}');
    g(['commit', '-q', '-m', OWN, '--date=2001-01-01T00:00:00Z'], w.repo);
    noteHere(w.repo);
    const last = head('refs/nomad/here');
    putBackTaken(w.repo);
    expect([head('refs/nomad/here'), refs()]).toEqual([last, 'refs/nomad/here']);
  });
});
