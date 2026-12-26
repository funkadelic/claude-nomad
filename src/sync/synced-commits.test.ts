import { appendFileSync, chmodSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SyncedRoot } from './synced-roots.ts';
import type { Mark, SyncedState } from './synced-state.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, asOneFolder } from '../test-support/synced.ts';
import {
  FOLDERS,
  recordPath,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  w,
} from '../test-support/synced-files.ts';

// Marks name ten commits. These tests make eleven or more pulls that stop.

const [SKILLS, CLAUDE] = FOLDERS;
const dotClaude = syncedSteps(CLAUDE);
const skills = syncedSteps(SKILLS);

const readState = async (): Promise<SyncedState> =>
  (await import('./synced-state.ts')).readSynced(w.repo);
const skillsRoot = async (): Promise<SyncedRoot> => (await import('./skills-sync.ts')).skillsRoot();
const claudeRoot = async (): Promise<SyncedRoot> =>
  (await import('./extras/core.ts')).claudeExtraRoot('p', w.proj, { projects: {} });

/** Take in the other machine's commits and stop the pull step for `root` after `files` changed. */
const stopIn = async (root: SyncedRoot, files: Record<string, string> = {}): Promise<void> => {
  w.rebase();
  (await import('./synced-unfinished.ts')).startStep(root, await readState());
  applyFiles(root.local, files);
};
/** Ten commits of the other machine, each with a pull that stops. */
const stopTen = async (root: SyncedRoot): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    w.upstream({ [`${root.repo}/x/SKILL.md`]: `v${i}\n` });
    await stopIn(root);
  }
};
const marks = (): Mark[] =>
  Object.values(
    (JSON.parse(readFileSync(recordPath(), 'utf8')) as { unfinished: Record<string, Mark> })
      .unfinished,
  );

/** Put one new commit with what `ref` has, but none of its history since the first, in its place. */
const squash = (ref: string): void => {
  g(['fetch', '-q'], w.other);
  g(['reset', '-q', '--hard', ref], w.other);
  g(['reset', '-q', '--soft', gitOut(['rev-list', '--max-parents=0', 'HEAD'], w.other)], w.other);
  g(['commit', '-q', '-m', 'squash'], w.other);
  g(['push', '-q', '-f', 'origin', 'main'], w.other);
  g(['fetch', '-q'], w.repo);
  g(['reset', '-q', '--hard', 'origin/main'], w.repo);
};

/** Make `alias` a second name of `real`, as on a disk that ignores case. */
const oneDisk = (alias: string, real: string): void => {
  vi.resetModules();
  vi.doMock('node:fs', asOneFolder(alias, real));
};

beforeEach(setUpSynced);
afterEach(() => {
  vi.doUnmock('node:fs');
  vi.resetModules();
  tearDownSynced();
});

describe('a push after more stopped pulls than a mark names', () => {
  const NEWER = { 'a.md': '3\n', 'b.md': '3\n', 'c.md': '1\n' };
  const IN_ORIGIN = { 'a.md': '3', 'b.md': '3', 'x/SKILL.md': 'v9' };
  const OLD = [`${CLAUDE.repo}/a.md`, `${CLAUDE.repo}/b.md`];

  beforeEach(async () => {
    dotClaude.mine({ 'a.md': '1\n', 'b.md': '1\n', 'c.md': '1\n' });
    await dotClaude.send();
    dotClaude.theirs({ 'a.md': 'two\n', 'b.md': 'cut off here\n' });
  });

  /** The first pull leaves a file that is old by now, and one that is cut off. */
  const stopAll = async (eol = '\n', between?: () => void): Promise<void> => {
    await stopIn(await claudeRoot(), { 'a.md': `two${eol}`, 'b.md': 'cut off' });
    between?.();
    dotClaude.theirs(NEWER);
    await stopTen(await claudeRoot());
    dotClaude.mine({ 'c.md': 'mine\n', 'new.md': 'new\n' });
  };

  it('sends edits and new files, but no old file and none cut off', async () => {
    await stopAll();
    expect([...(await dotClaude.send()).undecided].sort()).toEqual(OLD);
    expect(w.inOrigin(CLAUDE.repo)).toEqual({ ...IN_ORIGIN, 'c.md': 'mine', 'new.md': 'new' });
  });

  it('knows an old file with other line endings', async () => {
    g(['config', 'core.autocrlf', 'true'], w.repo);
    await stopAll('\r\n');
    // Its mode does not matter. Without effect on native Windows.
    chmodSync(join(CLAUDE.local(), 'a.md'), 0o755);
    expect([...(await dotClaude.send()).undecided].sort()).toEqual(OLD);
    expect(w.inOrigin(CLAUDE.repo)).toMatchObject({ ...IN_ORIGIN, 'c.md': 'mine' });
  });

  /** A file with a new edit, whose name in the sync repo was once spelled in another case. */
  const editRespelled = async (): Promise<void> => {
    dotClaude.theirs({ 'D.md': '1\n' });
    await stopAll('\n', () =>
      w.upstreamEdit((clone) => {
        g(['mv', `${CLAUDE.repo}/D.md`, `${CLAUDE.repo}/d.md`], clone);
      }),
    );
    dotClaude.mine({ 'd.md': 'mine\n' });
  };

  it('holds back a file whose name was once spelled in another case', async () => {
    await editRespelled();
    oneDisk(join(CLAUDE.local(), 'D.md'), join(CLAUDE.local(), 'd.md'));
    const held = [...OLD, `${CLAUDE.repo}/d.md`];
    expect([...(await dotClaude.send()).undecided].sort()).toEqual(held);
  });

  it.runIf(process.platform === 'linux')('sends it where the disk keeps both apart', async () => {
    await editRespelled();
    expect([...(await dotClaude.send()).undecided].sort()).toEqual(OLD);
    expect(w.inOrigin(CLAUDE.repo)['d.md']).toBe('mine');
  });

  it.each(['before', 'after'])(
    'holds back edits too when the history lost a commit (%s the others came)',
    async (when) => {
      await stopAll('\n', () => {
        if (when === 'before') squash('origin/main~1');
      });
      if (when === 'after') squash('origin/main');
      expect(marks()[0].commits[0]).toBe(when === 'after' ? '..' : '');
      expect([...(await dotClaude.send()).undecided].sort()).toEqual([
        ...OLD,
        `${CLAUDE.repo}/c.md`,
      ]);
      expect(w.inOrigin(CLAUDE.repo)).toMatchObject({ ...IN_ORIGIN, 'c.md': '1' });
    },
  );
});

describe('a skill in a push after more stopped pulls than a mark names', () => {
  /** The sync repo had a skill `y` once, and here are a new skill and `Y`. */
  const makeSkills = async (): Promise<void> => {
    skills.theirs({ 'x/SKILL.md': '1\n', 'y/SKILL.md': '1\n', 'y/a.md': '1\n' });
    await stopIn(await skillsRoot(), { 'y/SKILL.md': '1\n' });
    skills.theirs({ y: null });
    await stopTen(await skillsRoot());
    rmSync(join(SKILLS.local(), 'y'), { recursive: true });
    skills.mine({ 'Y/SKILL.md': 'mine\n', 'new/SKILL.md': 'new\n' });
  };

  it('goes out when it is new, but not when the sync repo had one of that name', async () => {
    await makeSkills();
    oneDisk(join(SKILLS.local(), 'y'), join(SKILLS.local(), 'Y'));
    expect((await skills.send()).unsent).toEqual([`${SKILLS.repo}/Y/SKILL.md`]);
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'new/SKILL.md': 'new', 'x/SKILL.md': 'v9' });
  });

  it.runIf(process.platform === 'linux')('goes out next to one the disk keeps apart', async () => {
    await makeSkills();
    expect((await skills.send()).unsent).toEqual([]);
    expect(w.inOrigin(SKILLS.repo)['Y/SKILL.md']).toBe('mine');
  });

  it('stays here while the history cannot tell whether the sync repo had one', async () => {
    skills.theirs({ 'x/SKILL.md': '1\n', 'y/SKILL.md': '1\n', 'y/a.md': '1\n' });
    await stopIn(await skillsRoot(), { 'y/SKILL.md': '1\n' });
    skills.theirs({ y: null });
    await stopTen(await skillsRoot());
    squash('origin/main');
    skills.mine({ 'y/SKILL.md': 'mine\n' });
    expect((await skills.send()).unsent).toEqual([`${SKILLS.repo}/y/SKILL.md`]);
    expect(Object.keys(w.inOrigin(SKILLS.repo))).toEqual(['x/SKILL.md']);
  });
});

describe('the commits of a mark', () => {
  /** A chain of commits without files, oldest first, the first one on top of `parent`. */
  const chain = (count: number, parent = 'HEAD'): string[] => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const on = ids.at(-1) ?? gitOut(['rev-parse', parent], w.repo);
      ids.push(gitOut(['commit-tree', '-p', on, '-m', `${parent} ${i}`, `${on}^{tree}`], w.repo));
    }
    return ids;
  };
  /** The mark after a stopped pull for each of `commits`. */
  const after = async (commits: string[]): Promise<string[]> => {
    const { withCommit } = await import('./synced-commits.ts');
    let mark: string[] = [];
    for (const commit of commits) mark = withCommit(w.repo, mark, commit);
    return mark;
  };

  beforeEach(() => g(['config', 'user.name', 'T'], w.repo));

  it('leave out older ones only as long as all are in the history of the next', async () => {
    const commits = chain(13);
    expect(await after(commits.slice(0, 10))).toEqual(commits.slice(0, 10));
    expect(await after(commits)).toEqual(['..', ...commits.slice(3)]);
    const others = chain(12, 'HEAD~0');
    const mixed = [...commits.slice(0, 3), ...others];
    expect(await after(mixed.slice(0, 12))).toEqual(['..', ...mixed.slice(2, 12)]);
    expect(await after(mixed)).toEqual(['', ...others.slice(2)]);
  });

  it('do not vouch for older ones once the next is a later pull again', async () => {
    const commits = chain(11);
    const [, first, ...rest] = await after(commits);
    const other = chain(1, 'HEAD~0');
    expect((await after([...commits, first]))[0]).toBe('..');
    // Now the oldest that is named does not follow on those left out.
    const { withCommit } = await import('./synced-commits.ts');
    expect(withCommit(w.repo, ['..', first, ...other, ...rest.slice(1)], first)[0]).toBe('');
  });

  it('are all known only with a whole history that has them', async () => {
    const { hasOlder } = await import('./synced-commits.ts');
    const commits = chain(12);
    const mark = { commits: await after(commits), isFirst: false };
    const state = { ...(await readState()), commit: commits.at(-1)! };
    expect(hasOlder(state, mark, 10)).toBe(true);
    expect(hasOlder(state, mark, 9)).toBe(false);
    expect(hasOlder(state, { ...mark, commits: ['', ...commits.slice(2)] }, 10)).toBe(false);
    expect(hasOlder({ ...state, commit: chain(1, 'HEAD~0')[0] }, mark, 10)).toBe(false);
    appendFileSync(join(w.repo, '.git', 'shallow'), `${gitOut(['rev-parse', 'HEAD'], w.repo)}\n`);
    expect(hasOlder(state, mark, 10)).toBe(false);
  });
});
