import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { g, gitInit, gitOut, makeCommit } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { stageAll } from './held-files.ts';
import { repoExecOpts, stageForScan } from './push/gitleaks.stage.ts';
import { recoverUnmergedIndex } from './pull/recovery.unmerged.ts';
import { savingReplaced, savingStaged } from './save-replaced.ts';
import { notingStaged } from './save-staged.ts';

// Each test runs real git several times. The word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TS = '20260101-000000';

describe('staged versions that are not on disk', () => {
  let tmp: string;
  let repo: string;
  let warned: MockInstance;

  const backups = (): string => join(tmp, '.cache', 'claude-nomad', 'backup');
  const copies = (): string => join(backups(), TS, 'repo-staged');
  const saved = (): string[] => (existsSync(copies()) ? readdirSync(copies()).sort() : []);
  const said = (): string => warned.mock.calls.join('\n');
  const mine = (files: Record<string, string | null>): void => applyFiles(repo, files);
  const stage = (files: Record<string, string>): void => {
    mine(files);
    g(['add', '--', ...Object.keys(files)], repo);
  };
  /** What a push does: save, stage everything, report. */
  const push = (): void => {
    const report = savingStaged(repo, TS, false);
    stageAll(repo);
    report();
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-save-staged-'));
    repo = join(tmp, 'repo');
    mkdirSync(repo);
    gitInit(repo);
    vi.stubEnv('HOME', tmp);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    warned = vi.spyOn(console, 'error').mockReturnValue(undefined);
    vi.spyOn(console, 'log').mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('are saved before the first commit too', () => {
    push();
    stage({ a: 'v1\n', b: 'same\n' });
    mine({ a: 'v2\n' });
    push();
    expect(saved()).toEqual(['a']);
    expect(readFileSync(join(copies(), 'a'), 'utf8')).toBe('v1\n');
    expect(said()).toContain('git dropped what was staged for 1 file: a.');
  });

  it('leave no backup folder when git still has them, or on a dry run', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    savingStaged(repo, TS, true)();
    savingStaged(repo, TS, false)();
    savingReplaced(repo, TS, [], () => undefined);
    const fail = (): void => {
      throw new Error('no network');
    };
    expect(() => savingReplaced(repo, TS, [], fail)).toThrow('no network');
    expect(existsSync(join(backups(), TS))).toBe(false);
    expect(said()).toBe('');
  });

  it('are named when git can no longer say what is staged', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    savingReplaced(repo, TS, [], () => writeFileSync(join(repo, '.git', 'index'), 'broken'));
    expect(saved()).toEqual(['a']);
    expect(said()).toContain('git dropped what was staged for 1 file: a.');
  });

  it('are left out when nomad staged them, until the user stages something else', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    mine({ a: 'v1\n', b: 'v1\n' });
    // Twice, as a push stages again after it removed a secret.
    push();
    push();
    notingStaged(repo, () => stage({ c: 'v1\n' }));
    mine({ a: 'v2\n', b: 'v2\n', c: 'v2\n' });
    stage({ b: 'mine\n' });
    mine({ b: 'v3\n' });
    push();
    expect(saved()).toEqual(['b']);
    expect(readFileSync(join(copies(), 'b'), 'utf8')).toBe('mine\n');
  });

  it('are left out when the scan of a push staged a newer version', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    mine({ a: 'v1\n' });
    stageAll(repo);
    mine({ a: 'written meanwhile\n' });
    stageForScan(repoExecOpts(repo));
    mine({ a: 'v2\n' });
    push();
    expect(saved()).toEqual([]);
    expect(said()).toBe('');
  });

  it('are saved again after the user unstaged what nomad staged', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    mine({ a: 'v1\n' });
    push();
    g(['reset', '-q'], repo);
    // Any command that stages forgets it, here one with nothing to stage.
    notingStaged(repo, () => undefined);
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    push();
    expect(saved()).toEqual(['a']);
  });

  it('are saved when git is told to ignore changes on disk', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    g(['config', 'core.ignoreStat', 'true'], repo);
    push();
    expect(saved()).toEqual(['a']);
  });

  describe('in an old note of what git set aside', () => {
    const NOTE = 'MERGE_AUTOSTASH';
    let id: string;
    const inNote = (): string[] => {
      const dir = join(backups(), TS, 'repo-staged-before-pull');
      return existsSync(dir) ? readdirSync(dir) : [];
    };

    beforeEach(() => {
      makeCommit(repo, 'a', 'old\n', 'init');
      stage({ a: 'v1\n' });
      mine({ a: 'v2\n' });
      id = gitOut(['stash', 'create'], repo);
      // First, as a reset moves the note to the stash.
      g(['reset', '-q', '--hard'], repo);
      g(['update-ref', NOTE, id], repo);
    });

    it('are saved and named when git applies the note and deletes it', () => {
      savingReplaced(repo, TS, ['HEAD'], () => {
        g(['stash', 'apply', '-q', id], repo);
        g(['update-ref', '-d', NOTE], repo);
      });
      expect(inNote()).toEqual(['a']);
      expect(said()).toContain('That leaves out what was staged for 1 file: a,');
    });

    it('are saved and named when git moves it to the stash, as a pop would drop them', () => {
      savingReplaced(repo, TS, ['HEAD'], () => {
        g(['stash', 'store', '-m', 'autostash', id], repo);
        g(['update-ref', '-d', NOTE], repo);
      });
      g(['stash', 'pop', '-q'], repo);
      expect(gitOut(['show', ':a'], repo)).toBe('old');
      expect(inNote()).toEqual(['a']);
      expect(said()).toContain('also after a `git stash pop`');
    });

    it('are not named when git leaves the note', () => {
      savingReplaced(repo, TS, ['HEAD'], () => undefined);
      expect(existsSync(join(backups(), TS))).toBe(false);
      expect(said()).toBe('');
    });

    it('do not stop anything when git no longer has the commit', () => {
      writeFileSync(join(repo, '.git', NOTE), `${'1'.repeat(40)}\n`);
      const step = vi.fn();
      savingReplaced(repo, TS, ['HEAD'], step);
      savingStaged(repo, TS, false)();
      expect(step).toHaveBeenCalledOnce();
      expect(said()).toBe('');
    });
  });

  it('are saved by the recovery of an index with conflicts, also what nomad staged before', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    makeCommit(repo, 'c', 'old\n', 'init');
    mine({ a: 'v1\n' });
    push();
    g(['reset', '-q', '--hard'], repo);
    mine({ c: 'mine\n' });
    g(['stash', 'push', '-q'], repo);
    makeCommit(repo, 'c', 'theirs\n', 'theirs');
    expect(() => g(['stash', 'pop'], repo)).toThrow();
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    expect(() => recoverUnmergedIndex(repo, TS)).toThrow(/unresolved conflict content/);
    expect(saved()).toEqual(['a']);
    expect(said()).toContain('git dropped what was staged for 1 file: a.');
  });

  it('leave the list of what nomad staged when the recovery cannot save them', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    mine({ a: 'v1\n' });
    push();
    const list = join(repo, '.git', 'info', 'nomad-staged');
    const before = readFileSync(list, 'utf8');
    expect(before).toContain('\ta');
    mine({ a: 'v2\n' });
    applyFiles(backups(), { [TS]: 'not a folder\n' });
    expect(() => recoverUnmergedIndex(repo, TS)).toThrow(/could not save a copy/);
    expect(readFileSync(list, 'utf8')).toBe(before);
  });

  it('do not stop a command whose backup folder is gone at the end', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    const report = savingStaged(repo, TS, false);
    rmSync(backups(), { recursive: true });
    expect(report).not.toThrow();
  });

  it('stop a push that cannot save them, which says that they are still staged', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    stage({ a: 'v1\n' });
    mine({ a: 'v2\n' });
    applyFiles(backups(), { [TS]: 'not a folder\n' });
    expect(() => savingStaged(repo, TS, false)).toThrow(
      /nomad sent nothing, and git still has the staged versions\. Check/,
    );
    expect(gitOut(['show', ':a'], repo)).toBe('v1');
  });

  it('are not looked at in a conflict, which has none', () => {
    makeCommit(repo, 'a', 'old\n', 'init');
    mine({ a: 'mine\n' });
    g(['stash', 'push', '-q'], repo);
    makeCommit(repo, 'a', 'theirs\n', 'theirs');
    expect(() => g(['stash', 'pop'], repo)).toThrow();
    mine({ a: 'resolved\n' });
    push();
    expect(saved()).toEqual([]);
    expect(gitOut(['show', ':a'], repo)).toBe('resolved');
  });

  it('do not stop a step where git does not work', () => {
    const step = vi.fn();
    notingStaged(join(tmp, 'missing'), step);
    savingStaged(join(tmp, 'missing'), TS, false)();
    savingReplaced(join(tmp, 'missing'), TS, [], step);
    expect(step).toHaveBeenCalledTimes(2);
  });
});
