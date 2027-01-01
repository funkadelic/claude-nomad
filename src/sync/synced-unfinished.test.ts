import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type * as childProcess from 'node:child_process';
import { dirname, join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../core/config.ts';
import { listFiles } from './remap.size.ts';
import type { SyncedRoot } from './synced-roots.ts';
import type { SyncedState } from './synced-state.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, isThere } from '../test-support/synced.ts';
import {
  FOLDERS,
  log,
  recordPath,
  said,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  tmp,
  w,
} from '../test-support/synced-files.ts';

// nomad being killed in a step leaves the mark, saved before it, and the files changed so far.

const [SKILLS, CLAUDE] = FOLDERS;
const dotClaude = syncedSteps(CLAUDE);
const skills = syncedSteps(SKILLS);
const inOrigin = (): Record<string, string> => w.inOrigin(CLAUDE.repo);
const V1 = { 'a.md': '1\n', 'b.md': '1\n', 'c.md': '1\n' };
const V2 = { 'a.md': 'two two\n', 'b.md': 'two two\n', 'c.md': 'two two\n' };

type Entry = { hash: string; settled?: boolean };
type Saved = { files: Record<string, Entry>; unfinished?: Record<string, unknown> };
const saved = (): Saved => JSON.parse(readFileSync(recordPath(), 'utf8')) as Saved;
const save = (record: Saved): void => writeFileSync(recordPath(), JSON.stringify(record));

const readState = async (): Promise<SyncedState> =>
  (await import('./synced-state.ts')).readSynced(w.repo);
const claudeRoot = async (): Promise<SyncedRoot> =>
  (await import('./extras/core.ts')).claudeExtraRoot('p', w.proj, { projects: {} });
const skillsRoot = async (): Promise<SyncedRoot> => (await import('./skills-sync.ts')).skillsRoot();

/** Take in the other machine's commits and stop the pull step for `root` after `files` changed. */
const stopIn = async (root: SyncedRoot, files: Record<string, string | null>): Promise<void> => {
  w.rebase();
  (await import('./synced-unfinished.ts')).startStep(root, synced);
  applyFiles(root.local, files);
};
/** `stopIn` for the skills folder, by an error in the step instead. */
const failSkills = async (files: Record<string, string | null>): Promise<void> => {
  w.rebase();
  const state = await readState();
  const root = await skillsRoot();
  const { recordApplied } = await import('./synced-record.ts');
  const step = (): void => {
    applyFiles(root.local, files);
    throw new Error('locked');
  };
  expect(() => recordApplied(root, state, step)).toThrow('locked');
};
let synced: SyncedState;
const stop = async (files: Record<string, string | null>): Promise<void> => {
  w.rebase();
  synced = await readState();
  await stopIn(await claudeRoot(), files);
};
const stopSkills = async (files: Record<string, string | null>): Promise<void> => {
  w.rebase();
  synced = await readState();
  await stopIn(await skillsRoot(), files);
};

/** Everything a pull does after its rebase. `isReadable` false: git fails to read the sync repo. */
const wholePull = async (isReadable = true): Promise<void> => {
  const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
  (await import('./synced-note.ts')).notingPull(w.repo, false, w.rebase);
  const heads = { pre, post: gitOut(['rev-parse', 'HEAD'], w.repo) };
  mkdirSync(join(w.home, '.claude'), { recursive: true });
  const map = JSON.parse(readFileSync(join(w.repo, 'path-map.json'), 'utf8')) as PathMap;
  const { buildWetPullSections } = await import('../commands/pull/wet-sections.ts');
  const { readForPull } = await import('./synced-state.ts');
  if (!isReadable) g(['config', 'core.filemode', 'bogus'], w.repo);
  const state = readForPull(w.repo);
  g(['config', 'core.filemode', String(process.platform !== 'win32')], w.repo);
  expect(state.isFailed).toBe(!isReadable);
  buildWetPullSections('pull', map, heads, false, [], state);
};

/** The pull steps for skills, extras and the record. */
const pull = async (): Promise<void> => {
  const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
  w.rebase();
  const heads = { pre, post: gitOut(['rev-parse', 'HEAD'], w.repo) };
  const { readForPull } = await import('./synced-state.ts');
  const { markAll, recordApplied, recordSynced } = await import('./synced-record.ts');
  const { syncSkillsPull } = await import('./skills-sync.ts');
  const state = readForPull(w.repo);
  markAll(null, state);
  recordApplied(await skillsRoot(), state, () => syncSkillsPull('pull', heads, state));
  const { remapExtrasPull } = await import('./extras/extras.ts');
  remapExtrasPull('pull', { synced: state, prePostHeads: heads });
  recordSynced(null, { ts: 'pull', synced: state });
};
const report = async (state: SyncedState, dryRun = false): Promise<string> => {
  (await import('./synced-report.ts')).reportPush(state, dryRun);
  return said();
};

beforeEach(setUpSynced);
afterEach(() => {
  vi.doUnmock('node:fs');
  vi.doUnmock('./extras/diff.ts');
  vi.doUnmock('node:child_process');
  vi.doUnmock('../commands/push/gitleaks.ts');
  tearDownSynced();
});

describe('a push after a pull that was stopped halfway', () => {
  beforeEach(async () => {
    dotClaude.mine(V1);
    await dotClaude.send();
    dotClaude.theirs(V2);
  });

  it('keeps every newer file, and names what may be missing or cut off', async () => {
    await stop({ 'a.md': V2['a.md'], 'b.md': null, 'c.md': 'two' });
    dotClaude.theirs({ 'a.md': '3\n' });
    const state = await dotClaude.send();
    expect(inOrigin()).toEqual({ 'a.md': '3', 'b.md': 'two two', 'c.md': 'two two' });
    const held = [`${CLAUDE.repo}/b.md`, `${CLAUDE.repo}/c.md`];
    expect([...state.undecided].sort()).toEqual(held);
    // Those are not counted as changes of the other machine as well.
    expect(state.left).toBe(1);
    expect(await report(state)).toContain('did not send or delete 2 files, because the last pull');
    expect([...(await dotClaude.send()).undecided].sort()).toEqual(held);
    expect(inOrigin()).toEqual({ 'a.md': '3', 'b.md': 'two two', 'c.md': 'two two' });
  });

  it('deletes and sends what changes after a push that saw it, but not what the pull removed', async () => {
    dotClaude.theirs(V1);
    await stop({ 'b.md': null });
    dotClaude.mine({ 'c.md': 'mine\n' });
    await dotClaude.send();
    dotClaude.mine({ 'a.md': null, 'c.md': 'more\n', 'd.md': 'd\n' });
    const state = await dotClaude.send();
    expect([state.undecided, state.replaced]).toEqual([[`${CLAUDE.repo}/b.md`], []]);
    const left = { 'b.md': '1', 'c.md': 'more', 'd.md': 'd' };
    expect(inOrigin()).toEqual(left);
    // Another stopped pull can have removed any of them again.
    await stop({ 'c.md': null });
    await dotClaude.send();
    expect(inOrigin()).toEqual(left);
  });

  it.skipIf(process.platform === 'win32')('knows a file that only got its exec bit', async () => {
    dotClaude.theirs(V1);
    const file = (dir: string): string => join(dir, 'a.md');
    w.upstreamEdit((clone) => {
      chmodSync(file(join(clone, CLAUDE.repo)), 0o755);
      applyFiles(join(clone, CLAUDE.repo), { 'b.md': '2\n' });
      chmodSync(join(clone, CLAUDE.repo, 'b.md'), 0o755);
    });
    // The disk did not store the exec bit of b.md.
    await stop({ 'b.md': '2\n' });
    chmodSync(file(CLAUDE.local()), 0o755);
    chmodSync(join(CLAUDE.local(), 'c.md'), 0o755);
    dotClaude.theirs({ 'a.md': '3\n', 'b.md': '3\n' });
    await dotClaude.send();
    expect(inOrigin()).toMatchObject({ 'a.md': '3', 'b.md': '3' });
    // This one was changed here.
    expect(gitOut(['ls-tree', 'main', `${CLAUDE.repo}/c.md`], w.origin)).toMatch(/^100755 /);
  });

  it('sends a real edit and a new file', async () => {
    // Not the start of a version the pull can have brought.
    dotClaude.theirs({ 'c.md': 'mine\nold\n' });
    dotClaude.theirs({ 'c.md': V2['c.md'] });
    await stop({ 'a.md': V2['a.md'] });
    dotClaude.mine({ 'a.md': 'mine\n', 'c.md': 'mine\n', 'new.md': 'new\n' });
    await dotClaude.send();
    expect(inOrigin()).toEqual({
      'a.md': 'mine',
      'b.md': 'two two',
      'c.md': 'mine',
      'new.md': 'new',
    });
  });

  it('does not delete a file that was deleted and added again on other machines', async () => {
    dotClaude.theirs({ 'a.md': null });
    await stop({ 'a.md': null });
    dotClaude.theirs({ 'a.md': '1\n' });
    await dotClaude.send();
    expect(inOrigin()['a.md']).toBe('1');
  });

  it('does not name a file another machine added since', async () => {
    await stop({});
    dotClaude.theirs({ 'new.md': 'new\n' });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(inOrigin()['new.md']).toBe('new');
  });

  it('does not bring back a deleted file when git lacks one of the marked commits', async () => {
    dotClaude.theirs({ 'old.md': '1\n' });
    dotClaude.theirs({ 'old.md': null });
    await stop({ 'a.md': 'edit\n', 'old.md': '1\n', 'new.md': 'new\n' });
    dotClaude.theirs({ 'a.md': null });
    const record = saved();
    const [[key, mark]] = Object.entries(record.unfinished!) as [string, { commits: string[] }][];
    const commits = [...mark.commits, '0'.repeat(39) + '1'];
    save({ ...record, unfinished: { [key]: { commits, isFirst: false } } });
    const { undecided } = await dotClaude.send();
    expect([...undecided].sort()).toEqual([`${CLAUDE.repo}/a.md`, `${CLAUDE.repo}/old.md`]);
    expect(Object.keys(inOrigin())).toEqual(['b.md', 'c.md', 'new.md']);
  });

  it('knows the files of every pull that was stopped', async () => {
    await stop({ 'a.md': V2['a.md'] });
    dotClaude.theirs({ 'a.md': '3\n', 'b.md': '3\n' });
    await stop({ 'b.md': '3\n' });
    dotClaude.theirs({ 'a.md': '4\n', 'b.md': '4\n' });
    await dotClaude.send();
    expect(inOrigin()).toEqual({ 'a.md': '4', 'b.md': '4', 'c.md': 'two two' });
  });

  it('takes zero bytes at the end for a file that was cut off, but not a file with other text', async () => {
    await stop({ 'a.md': 'two\0\0\0\0\0\0', 'b.md': '', 'c.md': 'twofold\n' });
    await dotClaude.send();
    expect(inOrigin()).toEqual({ 'a.md': 'two two', 'b.md': 'two two', 'c.md': 'twofold' });
  });

  it.skipIf(process.platform === 'win32')('sends a link put in place of a file', async () => {
    await stop({});
    const { symlinkSync } = await import('node:fs');
    rmSync(join(w.proj, '.claude', 'a.md'));
    symlinkSync('gone.md', join(w.proj, '.claude', 'a.md'));
    await dotClaude.send();
    expect(inOrigin()['a.md']).toBe('gone.md');
  });

  it.skipIf(process.platform === 'win32')(
    'sends the exec bit of a file that ends in zero bytes and is the same otherwise',
    async () => {
      await stop({ 'n.bin': 'n\0\0' });
      dotClaude.theirs({ 'n.bin': 'n\0\0' });
      chmodSync(join(CLAUDE.local(), 'n.bin'), 0o755);
      expect((await dotClaude.send()).undecided).toEqual([]);
      const line = gitOut(['ls-tree', 'main', `${CLAUDE.repo}/n.bin`], w.origin);
      expect(line).toMatch(/^100755 /);
    },
  );

  it('knows a file with other line endings where git does not track the exec bit', async () => {
    g(['config', 'core.filemode', 'false'], w.repo);
    g(['config', 'core.autocrlf', 'true'], w.repo);
    dotClaude.theirs({ 'a.md': '2\n' });
    w.upstreamEdit((clone) => {
      const path = `${CLAUDE.repo}/a.md`;
      g(['update-index', '--chmod=+x', path], clone);
      g(['config', 'core.filemode', 'false'], clone);
    });
    await stop({ 'a.md': '2\r\n' });
    dotClaude.theirs({ 'a.md': '3\n' });
    await dotClaude.send();
    expect(inOrigin()['a.md']).toBe('3');
  });

  it('takes a file that is the same in the sync repo now for whole', async () => {
    await stop({ 'a.md': V2['a.md'] });
    dotClaude.theirs({ 'a.md': 'two' });
    dotClaude.mine({ 'a.md': 'two' });
    await dotClaude.send();
    dotClaude.mine({ 'a.md': null });
    await dotClaude.send();
    expect(Object.keys(inOrigin())).toEqual(['b.md', 'c.md']);
  });

  it('is settled by a pull that completes', async () => {
    await stop({ 'a.md': V2['a.md'], 'b.md': null, 'c.md': 'two' });
    await pull();
    const isClean = (): boolean => !/settled|unfinished/.test(readFileSync(recordPath(), 'utf8'));
    expect(isClean()).toBe(true);
    expect(readFileSync(join(w.proj, '.claude', 'c.md'), 'utf8')).toBe('two two\n');
    dotClaude.mine({ 'b.md': null, 'c.md': 'mine\n' });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(isClean()).toBe(true);
    expect(inOrigin()).toEqual({ 'a.md': 'two two', 'c.md': 'mine' });
  });

  it('stays unsettled while the pull goes on after the failure', async () => {
    dotClaude.theirs({ 'new.md': '1\n' });
    await stop({ 'a.md': V2['a.md'], 'b.md': null, 'new.md': '1\n' });
    (await import('./synced-record.ts')).recordSynced(null, { ts: 'pull', synced });
    expect(Object.keys(saved().unfinished!)).toHaveLength(1);
    dotClaude.theirs({ 'new.md': null });
    expect((await dotClaude.send()).undecided).toEqual([`${CLAUDE.repo}/b.md`]);
    expect(inOrigin()).toEqual({ 'a.md': 'two two', 'b.md': 'two two', 'c.md': 'two two' });
    expect(Object.keys(saved().unfinished!)).toHaveLength(1);
  });

  it('sends a deletion made after a step that failed, also when the pull went on', async () => {
    w.rebase();
    const { recordApplied, recordSynced } = await import('./synced-record.ts');
    const state = await readState();
    const step = (): void => {
      dotClaude.mine({ 'a.md': V2['a.md'] });
      throw new Error('locked');
    };
    const root = await claudeRoot();
    expect(() => recordApplied(root, state, step)).toThrow('locked');
    recordSynced(null, { ts: 'pull', synced: state });
    dotClaude.mine({ 'a.md': null });
    await dotClaude.send();
    expect(inOrigin()).toEqual({ 'b.md': 'two two', 'c.md': 'two two' });
  });

  it.skipIf(process.platform === 'win32')(
    'still sends an exec bit that was set here before a step failed',
    async () => {
      dotClaude.theirs({ 'c.md': '1\n' });
      chmodSync(join(CLAUDE.local(), 'c.md'), 0o755);
      w.rebase();
      const { recordApplied } = await import('./synced-record.ts');
      const [root, state] = [await claudeRoot(), await readState()];
      const step = vi.fn(() => {
        throw new Error('locked');
      });
      expect(() => recordApplied(root, state, step)).toThrow('locked');
      await dotClaude.send();
      const line = gitOut(['ls-tree', 'main', `${CLAUDE.repo}/c.md`], w.origin);
      expect(line).toMatch(/^100755 /);
    },
  );

  it('does not name a cut-off file that a .gitignore here hides', async () => {
    dotClaude.mine({ '.gitignore': 'c.md\n' });
    await stop({ 'c.md': 'two' });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(inOrigin()['c.md']).toBe('two two');
  });

  it('does not name a file it deletes or replaces with a folder', async () => {
    await stop({ 'a.md': null });
    dotClaude.mine({ 'a.md/new.md': 'new\n' });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(inOrigin()).toMatchObject({ 'a.md/new.md': 'new' });
    // All gone here, and one gone from the sync repo's folder as well: that one was deleted.
    await stop({ 'a.md': null, 'b.md': null, 'c.md': null });
    rmSync(dotClaude.inRepo('b.md'));
    expect((await dotClaude.send()).undecided).not.toContain(`${CLAUDE.repo}/b.md`);
    expect(Object.keys(inOrigin())).toEqual(['a.md/new.md', 'c.md']);
  });

  it('says what it would not send in a dry run, unless a sync pulls first', async () => {
    await stop({ 'c.md': 'two' });
    const before = readFileSync(recordPath(), 'utf8');
    const state = await readState();
    await CLAUDE.push(state, true);
    expect(await report({ ...state, isPulledFirst: true }, true)).not.toContain('or delete');
    expect(await report(state, true)).toContain('would not send or delete 1 file');
    expect(readFileSync(recordPath(), 'utf8')).toBe(before);
  });

  it.each([
    { what: 'a commit git does not have', mark: { commits: ['0'.repeat(39) + '1'] } },
    { what: 'a git option', mark: { commits: ['--name-only'], isFirst: false } },
    { what: 'no commit', mark: { commits: [] } },
    { what: 'something else', mark: 'x' },
    { what: 'nothing', mark: null },
  ])('sends nothing it cannot tell from an old file when the mark has $what', async ({ mark }) => {
    await stop({ 'a.md': V2['a.md'] });
    dotClaude.theirs({ 'a.md': '3\n' });
    const record = saved();
    const [key] = Object.keys(record.unfinished!);
    save({ ...record, unfinished: { [key]: mark } });
    expect((await dotClaude.send()).undecided).toEqual([`${CLAUDE.repo}/a.md`]);
    expect(inOrigin()['a.md']).toBe('3');
  });
});

describe('a first pull that was stopped halfway', () => {
  it('leaves old files here unsent and names them, and the next pull replaces them', async () => {
    dotClaude.theirs(V1);
    dotClaude.theirs(V2);
    dotClaude.mine({ ...V1, 'c.md': 'mine\n', 'd.md': 'mine\n', 'new.md': 'new\n' });
    await stop({ 'a.md': V2['a.md'] });
    dotClaude.theirs({ 'd.md': '1\n' });
    const state = await dotClaude.send();
    expect(state.undecided).toEqual(['b.md', 'c.md', 'd.md'].map((f) => `${CLAUDE.repo}/${f}`));
    expect(await report(state)).toContain('It saves a copy of your files first');
    expect((await dotClaude.send()).undecided).toEqual(state.undecided);
    // The push made a record, but still no pull finished.
    await stop({});
    dotClaude.mine({ 'new.md': 'newer\n' });
    expect((await dotClaude.send()).undecided).toEqual(state.undecided);
    expect(inOrigin()).toEqual({
      'a.md': 'two two',
      'b.md': 'two two',
      'c.md': 'two two',
      'd.md': '1',
      'new.md': 'newer',
    });
    // What another stopped pull brought over a file with a record can be deleted like any other.
    dotClaude.theirs({ 'new.md': '3\n' });
    await stop({ 'new.md': '3\n' });
    dotClaude.theirs({ 'new.md': null });
    expect((await dotClaude.send()).undecided).toEqual(state.undecided);
    await pull();
    dotClaude.mine({ 'b.md': 'mine\n' });
    await dotClaude.send();
    expect(inOrigin()['b.md']).toBe('mine');
  });

  it('does not bring back an old file another machine deleted since', async () => {
    dotClaude.theirs(V1);
    dotClaude.theirs(V2);
    dotClaude.theirs({ 'old.md': '1\n' });
    dotClaude.theirs({ 'old.md': null });
    dotClaude.mine({ ...V1, 'old.md': '1\n' });
    await stop({ 'a.md': V2['a.md'] });
    dotClaude.theirs({ 'a.md': null, 'b.md': null });
    const { undecided } = await dotClaude.send();
    expect(undecided).toEqual(
      expect.arrayContaining(['b.md', 'old.md'].map((f) => `${CLAUDE.repo}/${f}`)),
    );
    expect(inOrigin()).toEqual({ 'c.md': 'two two' });
  });

  it('leaves old files alone in folders it did not reach', async () => {
    dotClaude.theirs(V1);
    dotClaude.theirs(V2);
    dotClaude.mine(V1);
    w.rebase();
    (await import('./synced-record.ts')).markAll(null, await readState());
    // The project does not sync .planning.
    const marked = Object.keys(saved().unfinished!).map((key) => key.split('\0')[0]);
    expect(marked).toEqual([`${SKILLS.repo}/`, `${CLAUDE.repo}/`]);
    expect((await dotClaude.send()).undecided).toHaveLength(3);
    expect(inOrigin()['a.md']).toBe('two two');
  });

  it('does not send an old .gitignore that the next pull keeps for a private file', async () => {
    dotClaude.theirs({ '.gitignore': 'secret*\n' });
    dotClaude.theirs({ '.gitignore': '# none\n' });
    dotClaude.mine({ '.gitignore': 'secret*\n', 'secret.txt': 's\n' });
    await stop({});
    await dotClaude.send();
    await pull();
    await dotClaude.send();
    expect(readFileSync(join(CLAUDE.local(), '.gitignore'), 'utf8')).toBe('secret*\n');
    expect(inOrigin()).toEqual({ '.gitignore': '# none' });
  });

  it('does not count as a record, but keeps the marks of other folders', async () => {
    dotClaude.theirs(V1);
    await stop({ 'a.md': '1\n' });
    expect((await readState()).record).toBeUndefined();
    await stopSkills({});
    expect(Object.keys(saved().unfinished!)).toHaveLength(2);
  });
});

describe('files of this machine in a folder that is gone from the sync repo', () => {
  const X1 = { 'x/SKILL.md': '1\n', 'x/a.md': '1\n' };
  /** Those that are left: three project files and one of a skill. */
  const here = (): string[] =>
    [...Object.keys(V1).map((f) => join(CLAUDE.local(), f)), join(SKILLS.local(), 'x/a.md')].filter(
      isThere,
    );
  /** Before the first pull, the files are here already and the sync repo has newer ones. */
  beforeEach(() => {
    dotClaude.theirs(V1);
    skills.theirs(X1);
    dotClaude.theirs({ 'b.md': '1\nand more\n', 'c.md': 'two\n' });
    dotClaude.mine(V1);
    skills.mine(X1);
  });
  const dropFolders = (): void =>
    w.upstream({ [CLAUDE.repo]: null, [SKILLS.repo]: null, 'shared/keep.md': 'k\n' });

  it('stay in an ordinary first pull', async () => {
    dropFolders();
    await wholePull();
    expect(here()).toHaveLength(4);
    // The old skill goes in the pull after that, as it always did.
    await wholePull();
    expect(here()).toHaveLength(3);
  });

  it.each([false, true])(
    'stay after a pull that could not save its marks (push in between: %s)',
    async (isPushed) => {
      w.rebase();
      writeFileSync(join(w.repo, '.git', 'info', 'nomad-unsaved-pull'), '');
      dropFolders();
      if (isPushed) await dotClaude.send();
      await wholePull();
      expect(here()).toHaveLength(isPushed ? 3 : 4);
    },
  );

  it('go out with an edited skill after such a pull', async () => {
    w.rebase();
    writeFileSync(join(w.repo, '.git', 'info', 'nomad-unsaved-pull'), '');
    dropFolders();
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': 'mine', 'x/a.md': '1' });
  });

  it.each([false, true])(
    'stay after a first pull that was stopped (push in between: %s)',
    async (isPushed) => {
      w.rebase();
      (await import('./synced-record.ts')).markAll(null, await readState());
      dropFolders();
      if (isPushed) {
        const { undecided } = await dotClaude.send();
        expect(undecided).toHaveLength(3);
        expect(inOrigin()).toEqual({});
      }
      await wholePull();
      expect(here()).toHaveLength(isPushed ? 3 : 4);
      await wholePull();
      expect(here()).toHaveLength(3);
    },
  );

  it('go out with an edited skill, also those that look cut off', async () => {
    skills.theirs({ 'x/a.md': '1\nand more\n' });
    w.rebase();
    (await import('./synced-record.ts')).markAll(null, await readState());
    dropFolders();
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': 'mine', 'x/a.md': '1' });
  });

  it('are sent by a push after a stopped pull when the sync repo never had them', async () => {
    w.rebase();
    (await import('./synced-record.ts')).markAll(null, await readState());
    dropFolders();
    dotClaude.mine({ 'a.md': 'own\n', 'c.md': 'tw' });
    expect((await dotClaude.send()).undecided).toHaveLength(2);
    expect(inOrigin()).toEqual({ 'a.md': 'own' });
  });
});

describe('a skill in which a pull was stopped', () => {
  const X = { 'x/SKILL.md': '1\n', 'x/a.md': '1\n', 'x/b.md': '1\n' };

  beforeEach(async () => {
    skills.mine(X);
    await skills.send();
  });

  it('keeps the lost file and sends an edit next to it', async () => {
    skills.theirs({ 'x/a.md': '2\n' });
    await stopSkills({ 'x/b.md': null });
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': 'mine', 'x/a.md': '2', 'x/b.md': '1' });
  });

  it('never replaces the whole skill with a copy that lost files', async () => {
    skills.theirs({ 'x/a.md': null });
    await stopSkills({ 'x/b.md': null });
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    expect((await skills.send()).unsent).toEqual([`${SKILLS.repo}/x/SKILL.md`]);
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': '1', 'x/b.md': '1' });
  });

  it.each([true, false])(
    'does not delete a new file the pull did not get to (git has the marked commit: %s)',
    async (hasCommit) => {
      skills.theirs({ 'x/a.md': null, ...(hasCommit && { 'x/c.md': '1\n' }) });
      await stopSkills({});
      if (!hasCommit) {
        skills.theirs({ 'x/c.md': '1\n' });
        const record = saved();
        const [key] = Object.keys(record.unfinished!);
        const mark = { commits: ['0'.repeat(39) + '1'], isFirst: false };
        save({ ...record, unfinished: { [key]: mark } });
      }
      skills.mine({ 'x/SKILL.md': 'mine\n' });
      const { undecided, unsent } = await skills.send();
      expect([undecided, unsent]).toEqual([[], [`${SKILLS.repo}/x/SKILL.md`]]);
      expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': '1', 'x/b.md': '1', 'x/c.md': '1' });
    },
  );

  it('names a cut-off cache file that goes out with the whole skill as replaced only', async () => {
    const cache = 'x/__pycache__/a.pyc';
    skills.theirs({ [cache]: 'two two\n' });
    await stopSkills({ [cache]: 'two' });
    expect((await skills.send()).undecided).toEqual([`${SKILLS.repo}/${cache}`]);
    skills.theirs({ 'x/a.md': '3\n' });
    skills.mine({ 'x/SKILL.md': 'mine\n', 'x/b.md': null });
    const { replaced, undecided } = await skills.send();
    expect(replaced).toContain(`${SKILLS.repo}/${cache}`);
    expect(undecided).toEqual([]);
  });

  it('goes out whole when it only lacks a file that never syncs', async () => {
    skills.theirs({ 'x/a.md': null, 'x/settings.local.json': '1\n' });
    await stopSkills({});
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toMatchObject({ 'x/SKILL.md': 'mine', 'x/a.md': '1' });
  });

  it('does not bring back a deleted skill from a copy with a file cut off', async () => {
    skills.theirs({ 'x/a.md': 'two two\n' });
    await stopSkills({ 'x/a.md': 'two' });
    skills.theirs({ x: null });
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toEqual({});
  });

  it.each([null, 'ne'])(
    'keeps what another machine did to the other files, on every push (b.md: %s)',
    async (b) => {
      skills.theirs({ 'x/a.md': null, 'x/b.md': 'new new\n' });
      await stopSkills({ 'x/b.md': b });
      skills.mine({ 'x/SKILL.md': 'mine\n' });
      for (let i = 0; i < 2; i++) {
        expect((await skills.send()).undecided).toEqual([`${SKILLS.repo}/x/b.md`]);
        expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': '1', 'x/b.md': 'new new' });
      }
    },
  );

  it.each([null, 'two'])(
    'does not send a part of a new skill that is deleted again (a.md: %s)',
    async (a) => {
      skills.theirs({ 'y/SKILL.md': '1\n', 'y/a.md': 'two two\n' });
      await stopSkills({ 'y/SKILL.md': '1\n', 'y/a.md': a });
      skills.theirs({ y: null });
      skills.mine({ 'y/SKILL.md': 'mine\n' });
      const state = await skills.send();
      expect(state.unsent).toEqual([`${SKILLS.repo}/y/SKILL.md`]);
      expect(state.undecided).toEqual(a === null ? [] : [`${SKILLS.repo}/y/a.md`]);
      expect(Object.keys(w.inOrigin(SKILLS.repo))).toHaveLength(3);
      await pull();
      // Without the lost file nothing tells that the pull brought the rest.
      if (a === null) return expect(said()).not.toContain('removed 1 skill');
      expect(said()).toContain('removed 1 skill the sync repo does not have');
      await skills.send();
      expect(Object.keys(w.inOrigin(SKILLS.repo))).toHaveLength(3);
    },
  );

  it.each([false, true])(
    'goes in the next pull when it was new and is deleted again (push first: %s)',
    async (isPushed) => {
      skills.theirs({ 'y/SKILL.md': '1\n', 'z/SKILL.md': '1\n' });
      await stopSkills({ 'y/SKILL.md': '1\n', 'z/SKILL.md': 'own\n' });
      skills.theirs({ y: null, z: null });
      if (isPushed) await skills.send();
      await pull();
      await skills.send();
      const names = Object.keys(w.inOrigin(SKILLS.repo)).map((path) => path.split('/')[0]);
      // The other one has text only this machine had.
      expect(new Set(names)).toEqual(new Set(['x', 'z']));
    },
  );
});

describe('a skill from a pull that failed, deleted on another machine since', () => {
  beforeEach(async () => {
    skills.mine({ 'x/SKILL.md': '1\n' });
    await skills.send();
    skills.theirs({ 'y/SKILL.md': '1\n', 'z/SKILL.md': '1\n' });
    // The pull did not get to z, which this machine has one of its own of.
    await failSkills({ 'y/SKILL.md': '1\n', 'z/SKILL.md': 'own\n' });
    skills.theirs({ y: null, z: null });
    skills.mine({ 'y/SKILL.md': 'mine\n' });
  });

  it('stays in the next pull because of the change, and is sent again', async () => {
    await pull();
    expect(said()).not.toContain('removed 1 skill');
    expect((await skills.send()).resent).toEqual([`${SKILLS.repo}/y/SKILL.md`]);
    expect(Object.keys(w.inOrigin(SKILLS.repo))).toEqual(
      ['x', 'y', 'z'].map((n) => `${n}/SKILL.md`),
    );
  });

  it('still holds back what the failed pull lost', async () => {
    skills.theirs({ 'x/SKILL.md': 'two two\n', 'x/a.md': 'two two\n' });
    await failSkills({ 'x/SKILL.md': null, 'x/a.md': 'two' });
    const { undecided } = await skills.send();
    expect([...undecided].sort()).toEqual(['SKILL.md', 'a.md'].map((f) => `${SKILLS.repo}/x/${f}`));
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toMatchObject({ 'x/SKILL.md': 'mine', 'x/a.md': 'two two' });
  });

  it('does not send a .gitignore again that the failed pull kept for a private file', async () => {
    skills.mine({ 'x/.gitignore': 'secret*\n', 'x/secret.txt': 's\n', 'x/a.md': '1\n' });
    await skills.send();
    skills.theirs({ 'x/.gitignore': null, 'x/a.md': null });
    w.rebase();
    const [root, state] = [await skillsRoot(), await readState()];
    const { recordApplied } = await import('./synced-record.ts');
    const step = (): void => {
      state.keptIgnores.set(join(root.local, 'x', '.gitignore'), 1);
      skills.mine({ 'x/a.md': null });
      throw new Error('locked');
    };
    expect(() => recordApplied(root, state, step)).toThrow('locked');
    skills.mine({ 'x/SKILL.md': 'mine\n' });
    await skills.send();
    expect(w.inOrigin(`${SKILLS.repo}/x`)).toEqual({ 'SKILL.md': 'mine' });
  });

  it('is sent again by a push that comes first, which says so', async () => {
    expect((await skills.send()).resent).toEqual([`${SKILLS.repo}/y/SKILL.md`]);
  });
});

describe('a pull after the last skill was deleted on another machine', () => {
  it('does not take a file that was cut off for a change', async () => {
    skills.mine({ 'x/SKILL.md': '1\n', 'x/a.md': '1\n' });
    await skills.send();
    skills.theirs({ 'x/a.md': 'two two\n' });
    await stopSkills({ 'x/a.md': 'two' });
    skills.theirs({ x: null });
    await wholePull();
    expect(isThere(join(SKILLS.local(), 'x'))).toBe(false);
    expect(saved().unfinished).toBeUndefined();
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toEqual({});
  });
});

describe('a pull after the folder a stopped pull was in is gone from the sync repo', () => {
  const names = ['SKILL.md', 'a.md', 'b.md', 'c.md'].map((f) => `skills/s/${f}`);
  const S1 = Object.fromEntries(names.map((f) => [f, '1\n']));

  it('keeps a project skill that lost a file and has an edit, without a file cut off', async () => {
    dotClaude.mine(S1);
    await dotClaude.send();
    dotClaude.theirs({ 'skills/s/SKILL.md': '2\n', 'skills/s/c.md': 'two two\n' });
    await stop({ 'skills/s/SKILL.md': null, 'skills/s/c.md': 'two' });
    dotClaude.mine({ 'skills/s/a.md': 'mine\n' });
    w.upstream({ [CLAUDE.repo]: null, 'shared/keep.md': 'k\n' });
    await wholePull();
    expect(readFileSync(join(CLAUDE.local(), 'skills/s/a.md'), 'utf8')).toBe('mine\n');
    await dotClaude.send();
    expect(inOrigin()).toEqual({ 'skills/s/a.md': 'mine', 'skills/s/b.md': '1' });
  });

  it('removes a file that has an older synced version again, when no pull was stopped', async () => {
    dotClaude.mine(S1);
    await dotClaude.send();
    dotClaude.mine({ 'skills/s/a.md': '2\n' });
    await dotClaude.send();
    dotClaude.mine({ 'skills/s/a.md': '1\n' });
    w.upstream({ [CLAUDE.repo]: null, 'shared/keep.md': 'k\n' });
    await wholePull();
    expect(isThere(join(CLAUDE.local(), 'skills/s/a.md'))).toBe(false);
  });

  it('removes the only file a first pull brought of a skill (push in between)', async () => {
    skills.theirs({ 'y/SKILL.md': '1\n', 'y/a.md': '1\n', 'z/SKILL.md': '1\n' });
    await stopSkills({ 'y/SKILL.md': '1\n' });
    skills.theirs({ y: null });
    expect((await skills.send()).unsent).toEqual([]);
    await wholePull();
    await skills.send();
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'z/SKILL.md': '1' });
  });

  it.each([
    ['two', false],
    ['', false],
    ['two', true],
  ])(
    'removes a skill with an edit that was pushed before the skill was deleted (cut off: "%s", then made executable: %s)',
    async (cut, isExec) => {
      skills.theirs({ 'y/SKILL.md': '1\n', 'y/a.md': 'two two\n', 'z/SKILL.md': '1\n' });
      await stopSkills({ 'y/SKILL.md': '1\n', 'y/a.md': cut });
      skills.mine({ 'y/SKILL.md': 'mine\n', 'y/__pycache__/r.pyc': 'made here\n' });
      await skills.send();
      expect(w.inOrigin(SKILLS.repo)).toMatchObject({ 'y/SKILL.md': 'mine', 'y/a.md': 'two two' });
      skills.theirs({ y: null });
      await skills.send();
      chmodSync(join(SKILLS.local(), 'y/SKILL.md'), isExec ? 0o755 : 0o644);
      await skills.send();
      skills.mine({ 'y/__pycache__/r.pyc': 'made again\n' });
      await wholePull();
      expect(isThere(join(SKILLS.local(), 'y'))).toBe(false);
      await skills.send();
      expect(w.inOrigin(SKILLS.repo)).toEqual({ 'z/SKILL.md': '1' });
    },
  );

  it.each(['', 'two'])(
    'removes a deleted skill in which a pushed edit was undone (a.md: "%s")',
    async (cut) => {
      skills.theirs({ 'y/SKILL.md': 'old\n', 'z/SKILL.md': '1\n' });
      skills.theirs({ 'y/SKILL.md': '1\n', 'y/a.md': 'two two\n' });
      await stopSkills({ 'y/SKILL.md': '1\n', 'y/a.md': cut });
      skills.mine({ 'y/SKILL.md': 'mine\n' });
      await skills.send();
      skills.theirs({ y: null });
      await skills.send();
      skills.mine({ 'y/SKILL.md': 'old\n' });
      await wholePull();
      await skills.send();
      expect(w.inOrigin(SKILLS.repo)).toEqual({ 'z/SKILL.md': '1' });
    },
  );

  it('removes a deleted skill whose record entry is damaged', async () => {
    skills.theirs({ 'y/SKILL.md': '1\n', 'y/a.md': 'two two\n', 'z/SKILL.md': '1\n' });
    await stopSkills({ 'y/SKILL.md': '1\n', 'y/a.md': 'two' });
    skills.mine({ 'y/SKILL.md': 'mine\n' });
    await skills.send();
    const record = saved();
    const key = Object.keys(record.files).find((path) => path.includes('/y/SKILL.md'))!;
    save({ ...record, files: { ...record.files, [key]: { hash: 5 } as unknown as Entry } });
    skills.theirs({ y: null });
    await wholePull();
    expect(isThere(join(SKILLS.local(), 'y'))).toBe(false);
  });

  it.each([true, false])(
    'keeps an own skill with a file that looks cut off and one that is the same (first pull: %s)',
    async (isFirst) => {
      if (!isFirst) {
        skills.mine({ 'z/SKILL.md': '1\n' });
        await skills.send();
      }
      const theirs = { 'y/SKILL.md': '1\n', 'y/a.md': 'two two\n', 'y/LICENSE': 'free\n' };
      skills.theirs({ ...theirs, 'z/SKILL.md': '2\n' });
      await stopSkills({});
      skills.theirs({ y: null });
      await skills.send();
      const a = isFirst ? 'two' : '';
      const mine = { 'y/SKILL.md': 'own\n', 'y/a.md': a, 'y/b.md': 'own\n' };
      skills.mine({ ...mine, 'y/LICENSE': 'free\n' });
      await skills.send();
      await wholePull();
      await skills.send();
      const own = { 'y/SKILL.md': 'own', 'y/a.md': a, 'y/b.md': 'own', 'y/LICENSE': 'free' };
      expect(w.inOrigin(SKILLS.repo)).toEqual({ ...own, 'z/SKILL.md': '2' });
    },
  );

  it.each([false, true])(
    'removes a skill file that a first pull cut off (push in between: %s)',
    async (isPushed) => {
      skills.theirs({ 'y/SKILL.md': '1\n', 'y/a.md': 'two two\n', 'z/SKILL.md': '1\n' });
      await stopSkills({ 'y/a.md': 'two' });
      skills.theirs({ y: null });
      if (isPushed) await skills.send();
      await wholePull();
      expect(isThere(join(SKILLS.local(), 'y'))).toBe(false);
      await skills.send();
      expect(w.inOrigin(SKILLS.repo)).toEqual({ 'z/SKILL.md': '1' });
    },
  );
});

describe('the mark of a folder a pull copies into', () => {
  beforeEach(async () => {
    dotClaude.mine(V1);
    await dotClaude.send();
  });

  /** Run a step that notes the marks there are meanwhile. */
  const marksDuring = async (state: SyncedState, root: SyncedRoot): Promise<string[]> => {
    let marks: string[] = [];
    (await import('./synced-record.ts')).recordApplied(root, state, () => {
      marks = Object.keys(isThere(recordPath()) ? (saved().unfinished ?? {}) : {});
    });
    return marks;
  };

  it('is there during the copy only, also when that leaves no folder', async () => {
    expect(await marksDuring(await readState(), await skillsRoot())).toHaveLength(1);
    expect(saved().unfinished).toBeUndefined();
  });

  /** Put a folder in the place of a file, so that it cannot be written. */
  const block = (path: string): void => {
    rmSync(path, { force: true });
    mkdirSync(join(path, 'x'), { recursive: true });
  };
  const note = (): string => join(w.repo, '.git', 'info', 'nomad-unsaved-pull');

  it('leaves nothing of a file the finished step removed when the pull is stopped after that', async () => {
    dotClaude.theirs({ 'a.md': null });
    w.rebase();
    const { recordApplied } = await import('./synced-record.ts');
    recordApplied(await claudeRoot(), await readState(), () => dotClaude.mine({ 'a.md': null }));
    // Another machine adds it again.
    dotClaude.theirs({ 'a.md': '1\n' });
    await dotClaude.send();
    expect(inOrigin()['a.md']).toBe('1');
  });

  it('is saved once for all folders, so a record that breaks later does not stop the pull', async () => {
    const state = await readState();
    const { markAll, recordApplied } = await import('./synced-record.ts');
    markAll(null, state);
    block(recordPath());
    const step = vi.fn();
    recordApplied(await skillsRoot(), state, step);
    expect(step).toHaveBeenCalled();
  });

  it('replaces a record of another sync repo', async () => {
    save({ ...saved(), configHash: 'other' } as Saved);
    await stop({});
    expect(saved().files).toEqual({});
    expect(Object.values(saved().unfinished!)).toMatchObject([{ isFirst: true }]);
  });

  it('stops the pull before the copy when it cannot be saved, and tells push', async () => {
    dotClaude.theirs(V2);
    rmSync(dirname(note()), { recursive: true });
    block(recordPath());
    const { recordApplied } = await import('./synced-record.ts');
    (await import('./synced-note.ts')).notingPull(w.repo, false, w.rebase);
    const root = await claudeRoot();
    const step = vi.fn();
    for (let i = 0; i < 2; i++) {
      const state = await readState();
      // Also with the note, as that does not cover old .planning files.
      expect(() => recordApplied(root, state, step)).toThrow(/^the pull stopped .* Do not push/);
    }
    expect(step).not.toHaveBeenCalled();
    rmSync(recordPath(), { recursive: true });
    for (let i = 0; i < 2; i++) expect((await dotClaude.send()).undecided).toHaveLength(3);
    expect(inOrigin()['a.md']).toBe('two two');
    await pull();
    expect(isThere(note())).toBe(false);
    dotClaude.mine({ 'a.md': 'mine\n' });
    await dotClaude.send();
    expect(inOrigin()['a.md']).toBe('mine');
  });

  it('leaves folders with a record alone when an earlier pull could not save it', async () => {
    writeFileSync(note(), 'x');
    dotClaude.mine({ 'a.md': null });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(Object.keys(inOrigin())).toEqual(['b.md', 'c.md']);
  });

  it('holds back a folder that the record does not have', async () => {
    writeFileSync(note(), '');
    const { files, ...rest } = saved();
    const others = Object.entries(files).filter(([key]) => !key.startsWith(CLAUDE.repo));
    save({ ...rest, files: { ...Object.fromEntries(others), other: { hash: '1' } } });
    dotClaude.theirs(V2);
    expect((await dotClaude.send()).undecided).toHaveLength(3);
    expect(inOrigin()['a.md']).toBe('two two');
  });

  it('counts when something else is in place of the note, which saving marks does not need gone', async () => {
    dotClaude.dropRecord();
    dotClaude.theirs(V2);
    block(note());
    expect((await dotClaude.send()).undecided).toHaveLength(3);
    dotClaude.dropRecord();
    await pull();
    expect(saved().unfinished).toBeUndefined();
  });

  it('is noted before the rebase of a pull, until its marks are saved', async () => {
    const { notingPull } = await import('./synced-note.ts');
    const during = (dryRun = false): boolean => {
      let isNoted = false;
      notingPull(w.repo, dryRun, () => {
        isNoted = isThere(note());
      });
      return isNoted;
    };
    dotClaude.dropRecord();
    notingPull(tmp, false, vi.fn());
    expect(isThere(join(tmp, '.git'))).toBe(false);
    expect(during(true)).toBe(false);
    const fail = (): void => {
      throw new Error('offline');
    };
    expect(() => notingPull(w.repo, false, fail)).toThrow('offline');
    expect(isThere(note())).toBe(false);
    expect(during()).toBe(true);
    // One that was there before stays.
    expect(() => notingPull(w.repo, false, fail)).toThrow('offline');
    dotClaude.theirs(V2);
    expect((await dotClaude.send()).undecided).toHaveLength(3);
    dotClaude.dropRecord();
    await stop({});
    expect(isThere(note())).toBe(false);
    expect(Object.values(saved().unfinished!)).toEqual([
      { commits: [gitOut(['rev-parse', '@{u}'], w.repo)], isFirst: true },
    ]);
  });

  it('stays for a project that is not mapped here while a pull completes', async () => {
    dotClaude.theirs(V2);
    await stop({ 'a.md': 'two' });
    const map = readFileSync(join(w.repo, 'path-map.json'), 'utf8');
    w.upstream({ 'path-map.json': '{"projects":{}}' });
    await wholePull();
    w.upstream({ 'path-map.json': map });
    expect((await dotClaude.send()).undecided).toHaveLength(3);
    expect(inOrigin()['a.md']).toBe('two two');
  });

  it('stops push when git fails, instead of taking the commit for one it does not have', async () => {
    dotClaude.theirs(V2);
    await stop({ 'a.md': V2['a.md'] });
    const { broughtInto } = await import('./synced-unfinished.ts');
    const root = { ...(await claudeRoot()), repo: '../outside' };
    const state = await readState();
    const { folderKey } = await import('./synced-roots.ts');
    state.unfinished.set(folderKey(root), { commits: [state.commit], isFirst: false });
    expect(() => broughtInto(root, state)).toThrow('could not read what the other machines synced');
  });

  it('says not to push when nothing at all can be saved', async () => {
    const state = await readState();
    block(recordPath());
    rmSync(dirname(note()), { recursive: true });
    writeFileSync(dirname(note()), 'x');
    const { recordApplied } = await import('./synced-record.ts');
    const root = await claudeRoot();
    expect(() => recordApplied(root, state, vi.fn())).toThrow('Do not push before that');
  });

  it('is not made up for a machine that never had a record', async () => {
    dotClaude.dropRecord();
    dotClaude.mine({ 'a.md': 'mine\n' });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(inOrigin()['a.md']).toBe('mine');
  });

  it('stays after a pull that could not read the sync repo', async () => {
    const { readForPull } = await import('./synced-state.ts');
    dotClaude.theirs(V2);
    w.rebase();
    g(['branch', '--unset-upstream'], w.repo);
    const state = readForPull(w.repo);
    g(['branch', '-q', '--set-upstream-to=origin/main'], w.repo);
    expect(state.isFailed).toBe(true);
    const { recordApplied } = await import('./synced-record.ts');
    recordApplied(await claudeRoot(), state, () => dotClaude.mine(V2));
    dotClaude.theirs({ 'a.md': '3\n' });
    await dotClaude.send();
    expect(inOrigin()).toEqual({ 'a.md': '3', 'b.md': 'two two', 'c.md': 'two two' });
  });

  it('is left out when that pull has no record either, or nothing was pushed yet', async () => {
    dotClaude.dropRecord();
    writeFileSync(note(), '');
    const state = { ...(await readState()), firstCommit: '', isFailed: true };
    expect(await marksDuring(state, await claudeRoot())).toEqual([]);
    // Without a mark, the note is all that push has.
    expect(isThere(note())).toBe(true);
    const fresh = { ...state, steps: new Map(), isFailed: false };
    expect(await marksDuring(fresh, await claudeRoot())).toEqual([]);
    expect([note(), recordPath()].map(isThere)).toEqual([false, false]);
  });

  it('is not missed after a first pull that could not read the sync repo', async () => {
    dotClaude.dropRecord();
    dotClaude.theirs(V2);
    await wholePull(false);
    expect(readFileSync(join(CLAUDE.local(), 'a.md'), 'utf8')).toBe(V2['a.md']);
    dotClaude.theirs({ 'a.md': '3\n' });
    expect((await dotClaude.send()).undecided).toEqual([`${CLAUDE.repo}/a.md`]);
    expect(inOrigin()['a.md']).toBe('3');
    await wholePull();
    expect(isThere(note())).toBe(false);
  });

  it('is not missed when the rebase brings the history of another sync repo', async () => {
    save({ ...saved(), configHash: 'other' } as Saved);
    dotClaude.theirs(V2);
    (await import('./synced-note.ts')).notingPull(w.repo, false, w.rebase);
    expect((await dotClaude.send()).undecided).toHaveLength(3);
    expect(inOrigin()['a.md']).toBe('two two');
  });

  it.each(['{"schema":1', 'folder'])(
    'may be in a record that cannot be read, so push sends no old file (%s)',
    async (how) => {
      dotClaude.theirs(V2);
      await stop({ 'a.md': V2['a.md'] });
      if (how === 'folder') block(recordPath());
      else writeFileSync(recordPath(), how);
      for (let i = 0; i < 2; i++) {
        expect((await dotClaude.send()).undecided).toHaveLength(2);
        expect(said()).toContain('could not update the record');
        expect(inOrigin()['b.md']).toBe('two two');
      }
      if (how === 'folder') return;
      await wholePull();
      dotClaude.mine({ 'b.md': 'mine\n' });
      expect((await dotClaude.send()).undecided).toEqual([]);
      expect(inOrigin()['b.md']).toBe('mine');
    },
  );

  // Root can read any file, and native Windows has no such permissions.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'can be read again after a pull when its permissions were the problem',
    async () => {
      chmodSync(recordPath(), 0o000);
      await wholePull();
      expect(saved().unfinished).toBeUndefined();
      dotClaude.mine({ 'a.md': 'mine\n' });
      expect((await dotClaude.send()).undecided).toEqual([]);
      expect(inOrigin()['a.md']).toBe('mine');
    },
  );

  it('leaves a record that cannot be read in place until the new one is written', async () => {
    writeFileSync(recordPath(), '{');
    block(`${recordPath()}.new`);
    await expect(wholePull()).rejects.toThrow('the pull stopped');
    expect(readFileSync(recordPath(), 'utf8')).toBe('{');
  });

  it('names the newest commits only, and any other then counts as not known', async () => {
    dotClaude.theirs({ 'a.md': 'cut off here\n', 'b.md': 'whole\n', 'c.md': 'c\n' });
    await stop({ 'a.md': 'cut off', 'b.md': 'whole\n' });
    for (let i = 0; i < 10; i++) {
      dotClaude.theirs({ 'a.md': null, 'b.md': null, 'c.md': `${i}\n` });
      await stop({});
    }
    const [mark] = Object.values(saved().unfinished!) as { commits: string[] }[];
    expect(mark.commits).toHaveLength(11);
    expect(mark.commits[0]).toBe('..');
    expect(mark.commits.at(-1)).toBe(gitOut(['rev-parse', '@{u}'], w.repo));
    dotClaude.mine({ 'new.md': 'new\n' });
    const { undecided } = await dotClaude.send();
    expect([...undecided].sort()).toEqual([`${CLAUDE.repo}/a.md`, `${CLAUDE.repo}/b.md`]);
    expect(inOrigin()).toEqual({ 'c.md': '9', 'new.md': 'new' });
  });

  it('never sends a skill whole when a commit that may have brought it is not known', async () => {
    skills.theirs({ 'x/SKILL.md': '1\n', 'y/SKILL.md': '1\n', 'y/a.md': '1\n' });
    await stopSkills({ 'y/SKILL.md': '1\n' });
    skills.theirs({ y: null });
    for (let i = 0; i < 10; i++) {
      skills.theirs({ 'x/SKILL.md': `v${i}\n` });
      await stopSkills({});
    }
    skills.mine({ 'y/SKILL.md': 'mine\n' });
    expect((await skills.send()).unsent).toEqual([`${SKILLS.repo}/y/SKILL.md`]);
    expect(Object.keys(w.inOrigin(SKILLS.repo))).toEqual(['x/SKILL.md']);
  });

  it('takes no old version for cut off, although a newer one starts with it', async () => {
    for (const a of ['one\n', 'one\ntwo\n', '3\n']) {
      skills.theirs({ 'x/SKILL.md': '1\n', 'x/a.md': a });
    }
    skills.mine({ 'x/SKILL.md': '1\n', 'x/a.md': 'one\n' });
    writeFileSync(note(), '');
    expect((await skills.send()).undecided).toEqual([]);
    expect(w.inOrigin(SKILLS.repo)).toEqual({ 'x/SKILL.md': '1', 'x/a.md': '3' });
  });

  it('names ten commits without one that is not known', async () => {
    for (let i = 0; i < 10; i++) {
      dotClaude.theirs({ 'c.md': `${i}\n` });
      await stop({});
      // The same commit again does not count twice.
      await stop({});
    }
    const [mark] = Object.values(saved().unfinished!) as { commits: string[] }[];
    expect(mark.commits).toHaveLength(10);
    expect(mark.commits).not.toContain('');
  });

  /** Remove the content of `file` from the sync repo's own git objects. */
  const loseBlob = (file: string): void => {
    const id = gitOut(['rev-parse', `HEAD:${file}`], w.repo);
    rmSync(join(w.repo, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true });
  };

  it('holds back a changed file while git cannot say whether it was cut off', async () => {
    dotClaude.theirs({ 'a.md': 'two two\n', 'b.md': 'other two\n' });
    await stop({ 'a.md': 'mine\n' });
    loseBlob(`${CLAUDE.repo}/a.md`);
    dotClaude.mine({ 'c.md': 'mine\n' });
    const state = await readState();
    await CLAUDE.push(state);
    expect(state.undecided).toEqual([`${CLAUDE.repo}/a.md`]);
    expect([...state.sent].map((key) => key.split('\0')[0])).toEqual([`${CLAUDE.repo}/c.md`]);
    // The next pull does not take it for a file of the synced version that is gone now.
    state.theirs.delete(`${CLAUDE.repo}/a.md`);
    (await import('./synced-record.ts')).recordSynced(null, { ts: 'pull', synced: state });
    expect(readFileSync(join(CLAUDE.local(), 'a.md'), 'utf8')).toBe('mine\n');
  });

  it('starts no git process for each file', async () => {
    const countFor = async (names: string[]): Promise<number> => {
      const files = (text: string): Record<string, string> =>
        Object.fromEntries(names.map((name) => [name, text]));
      dotClaude.theirs(files('two two\n'));
      dotClaude.dropRecord();
      await stop(files('mine\n'));
      let count = 0;
      vi.doMock('node:child_process', async (importOriginal) => {
        const real = await importOriginal<typeof childProcess>();
        const execFileSync = (...args: Parameters<typeof real.execFileSync>): unknown => {
          count++;
          return real.execFileSync(...args);
        };
        return { ...real, execFileSync };
      });
      vi.resetModules();
      const { planFiles } = await import('./synced-files.ts');
      const state = await readState();
      const plan = planFiles(await claudeRoot(), state);
      const { pastBlobs } = await import('./synced-history.ts');
      expect(pastBlobs(state, CLAUDE.repo)).toBe(pastBlobs(state, CLAUDE.repo));
      expect(plan.undecided).toEqual(expect.arrayContaining(names));
      vi.doUnmock('node:child_process');
      vi.resetModules();
      return count;
    };
    const few = await countFor(['d1.md']);
    expect(await countFor(['d1.md', 'd2.md', 'd3.md', 'd4.md'])).toBe(few);
  });
});

describe('a .planning file that a stopped pull cut off', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const file = (): string => join(w.proj, '.planning', 'n.md');

  beforeEach(async () => {
    const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.planning'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map), [`${PLANNING}/n.md`]: 'two two\n' });
    w.rebase();
    const { syncedRoot } = await import('./synced-roots.ts');
    synced = await readState();
    const root = syncedRoot(join(w.proj, '.planning'), PLANNING, new Set());
    await stopIn(root, { 'n.md': 'two', 'same.md': 'own\n' });
  });

  it('is not sent, on every push until a pull completes', async () => {
    for (let i = 0; i < 2; i++) {
      const { undecided, replaced } = await dotClaude.send();
      expect([undecided, replaced]).toEqual([[`${PLANNING}/n.md`], []]);
      expect(w.inOrigin(PLANNING)).toEqual({ 'n.md': 'two two', 'same.md': 'own' });
    }
    await pull();
    expect(readFileSync(file(), 'utf8')).toBe('two two\n');
    expect(saved().unfinished).toBeUndefined();
    applyFiles(w.proj, { '.planning/n.md': 'two' });
    await dotClaude.send();
    expect(w.inOrigin(PLANNING)['n.md']).toBe('two');
  });

  it('is no longer cut off when the sync repo has the same', async () => {
    w.upstream({ [`${PLANNING}/n.md`]: 'two' });
    expect((await dotClaude.send()).undecided).toEqual([]);
  });

  /** Let the project sync `names` too. */
  const alsoSync = (...names: string[]): void => {
    const map = {
      projects: { p: { 'test-host': w.proj } },
      extras: { p: ['.planning', ...names] },
    };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    w.rebase();
  };

  it('is told apart from a .claude file of the same name', async () => {
    alsoSync('.claude');
    applyFiles(w.proj, { '.claude/n.md': 'mine\n' });
    dotClaude.theirs({ 'n.md': 'theirs\n' });
    w.rebase();
    const { divergenceCheckExtras } = await import('./extras/extras.ts');
    expect(divergenceCheckExtras('ts', undefined, true, await readState()).replaced).toBe(2);
    expect(said()).toContain('local folder .claude/ in repo p differs');
  });

  it('is named as replaced, not as kept, before the pull replaces it', async () => {
    applyFiles(w.proj, { '.planning/o.md': 'mine\n' });
    w.upstream({ [`${PLANNING}/o.md`]: 'theirs\n' });
    w.rebase();
    const { divergenceCheckExtras, remapExtrasPull } = await import('./extras/extras.ts');
    const state = await readState();
    expect(divergenceCheckExtras('ts', undefined, true, state)).toEqual({
      keptLocal: 1,
      replaced: 1,
    });
    expect(said()).toMatch(
      /1 file in \.planning\/ of repo p is cut off.*saves a copy first.*\n.* n\.md/,
    );
    expect(said()).toMatch(/differs from the synced copy in 1 file;.*will keep your local copy/);
    divergenceCheckExtras('ts', undefined, false, state);
    expect(said()).toContain('it with the synced copy (your version is backed up to');
    applyFiles(w.proj, { '.planning/o.md': 'the' });
    log.length = 0;
    divergenceCheckExtras('ts', undefined, true, state);
    expect(said()).toContain('2 files in .planning/ of repo p are cut off');
    expect(said()).not.toContain('will keep');
    remapExtrasPull('ts', { synced: state });
    expect(readFileSync(file(), 'utf8')).toBe('two two\n');
  });

  it('is kept by a pull, but not sent, while git cannot say whether it is cut off', async () => {
    const id = gitOut(['rev-parse', `HEAD:${PLANNING}/n.md`], w.repo);
    rmSync(join(w.repo, '.git', 'objects', id.slice(0, 2), id.slice(2)));
    const { remapExtrasPull, remapExtrasPush } = await import('./extras/extras.ts');
    const state = await readState();
    remapExtrasPush('ts', { synced: state });
    expect(state.undecided).toEqual([`${PLANNING}/n.md`]);
    remapExtrasPull('ts', { synced: state });
    expect(readFileSync(file(), 'utf8')).toBe('two');
  });

  it('is named with a safe path to its backup', async () => {
    const { divergenceCheckExtras } = await import('./extras/extras.ts');
    divergenceCheckExtras('ts\x1b[31m', undefined, false, await readState());
    expect(said()).toContain('is cut off');
    expect(said()).not.toContain('\x1b[31m');
  });

  let rows: string[] = [];
  /** The files a dry-run push scans for leaks. */
  const scan = async (): Promise<string[]> => {
    const scanned: string[] = [];
    vi.doMock('../commands/push/gitleaks.ts', () => ({
      scanStagedTree: (dir: string) => {
        scanned.push(...listFiles(join(dir, 'shared')).map((path) => path.split(sep).join('/')));
        return [];
      },
    }));
    vi.resetModules();
    const { previewPushLeaks } = await import('../commands/push/preview.ts');
    const map = JSON.parse(readFileSync(join(w.repo, 'path-map.json'), 'utf8')) as PathMap;
    rows = [previewPushLeaks(map).verdictRow];
    return scanned.sort();
  };

  it('is not in the dry-run leak scan, as push does not send it', async () => {
    alsoSync('CLAUDE.md');
    writeFileSync(join(w.proj, 'CLAUDE.md'), 'mine\n');
    expect(await scan()).toEqual(['extras/p/.planning/same.md', 'extras/p/CLAUDE.md']);
  });

  it('leaves nothing to scan when it is the only file', async () => {
    applyFiles(w.proj, { '.planning/same.md': null });
    expect(await scan()).toEqual([]);
    expect(rows).toEqual([expect.stringContaining('nothing to scan')]);
  });

  it.skipIf(process.platform === 'win32')(
    'is in that scan when it is the copy in the sync repo itself, which push sends',
    async () => {
      const { symlinkSync } = await import('node:fs');
      rmSync(w.proj, { recursive: true });
      symlinkSync(dirname(join(w.repo, PLANNING)), w.proj);
      writeFileSync(file(), 'two');
      expect(await scan()).toEqual(['extras/p/.planning/n.md']);
    },
  );

  it('loses its mark in a pull that finds the folder gone from the sync repo', async () => {
    w.upstream({ [PLANNING]: null });
    await pull();
    expect(saved().unfinished).toBeUndefined();
  });

  it('keeps its mark when the pull could not compare the folder', async () => {
    vi.doMock('./extras/diff.ts', () => ({ listDivergingModified: () => null }));
    vi.resetModules();
    await pull();
    expect(Object.keys(saved().unfinished!)).toEqual([expect.stringContaining('.planning')]);
  });
});

describe('a .planning folder whose mark cannot be saved', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const map = { projects: { p: { 'test-host': '' } }, extras: { p: ['.planning'] } };

  it('is copied anyway, so that no file deleted elsewhere comes back', async () => {
    map.projects.p['test-host'] = w.proj;
    const files = { [`${PLANNING}/k.md`]: 'k\n', [`${PLANNING}/n.md`]: 'n\n' };
    w.upstream({ 'path-map.json': JSON.stringify(map), ...files });
    await wholePull();
    w.upstream({ [`${PLANNING}/k.md`]: null, [`${PLANNING}/o.md`]: 'o\n' });
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    w.rebase();
    const state = await readState();
    (await import('./synced-record.ts')).markAll(null, state);
    const record = readFileSync(recordPath(), 'utf8');
    rmSync(recordPath());
    mkdirSync(join(recordPath(), 'x'), { recursive: true });
    const note = join(w.repo, '.git', 'info', 'nomad-unsaved-pull');
    writeFileSync(note, '');
    const { remapExtrasPull } = await import('./extras/extras.ts');
    const heads = { pre, post: gitOut(['rev-parse', 'HEAD'], w.repo) };
    remapExtrasPull('ts', { synced: state, prePostHeads: heads });
    expect(said()).toMatch(/could not save the record .* The pull goes on and copies into/);
    // Only saved marks make up for the note.
    expect(isThere(note)).toBe(true);
    const here = (): string[] => listFiles(join(w.proj, '.planning'), () => false).sort();
    // The deleted file waits for a pull that can change the record.
    expect(here()).toEqual(['k.md', 'n.md', 'o.md']);
    expect(said()).toMatch(/could not update 1 file: .*k\.md/);
    rmSync(recordPath(), { recursive: true });
    writeFileSync(recordPath(), record);
    // What the message for a stopped pull says to do.
    await wholePull();
    expect(here()).toEqual(['n.md', 'o.md']);
    await dotClaude.send();
    expect(Object.keys(w.inOrigin(PLANNING))).toEqual(['n.md', 'o.md']);
  });
});

describe('a .planning file shortened here after a pull that stopped before it', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const local = (): string => readFileSync(join(w.proj, '.planning', 'n.md'), 'utf8');

  beforeEach(async () => {
    const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.planning'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map), [`${PLANNING}/n.md`]: 'two two\n' });
    skills.theirs({ 'x/SKILL.md': '1\n' });
    await wholePull();
    await skills.send();
  });

  it.each([false, true])('is kept and sent (push first: %s)', async (isPushed) => {
    w.rebase();
    const state = await readState();
    (await import('./synced-record.ts')).markAll(null, state);
    applyFiles(w.proj, { '.planning/n.md': 'two' });
    if (isPushed) expect((await dotClaude.send()).undecided).toEqual([]);
    await wholePull();
    expect(local()).toBe('two');
    await dotClaude.send();
    expect(w.inOrigin(PLANNING)).toEqual({ 'n.md': 'two' });
  });

  it('is kept by the first pull of a machine, whose note is for push only', async () => {
    dotClaude.dropRecord();
    applyFiles(w.proj, { '.planning/n.md': 'two' });
    await wholePull();
    expect(local()).toBe('two');
  });

  it('is sent when the pull stopped in its rebase', async () => {
    writeFileSync(join(w.repo, '.git', 'info', 'nomad-unsaved-pull'), '');
    applyFiles(w.proj, { '.planning/n.md': 'two' });
    expect((await dotClaude.send()).undecided).toEqual([]);
    expect(w.inOrigin(PLANNING)).toEqual({ 'n.md': 'two' });
  });

  it('is held back when the record is damaged, as the pull may have cut it off', async () => {
    writeFileSync(recordPath(), '{');
    applyFiles(w.proj, { '.planning/n.md': 'two' });
    expect((await dotClaude.send()).undecided).toEqual([`${PLANNING}/n.md`]);
  });
});
