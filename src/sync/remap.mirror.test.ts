import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findGitlinks } from '../commands/push/checks.ts';
import { HOST, type PathMap } from '../core/config.ts';
import { g, gitInit, makeCommit } from '../test-support/git.ts';
import { headReader, upstreamReader } from './remap.head.ts';
import {
  applyMirror,
  clearStrayCopies,
  planMirror,
  planProject,
  reportBehind,
  reportKept,
  type MirrorPlan,
} from './remap.mirror.ts';
import { copyDirJsonlOnly } from './remap.ts';

describe('full re-copy of one project', () => {
  let root: string;
  let repo: string;
  /** This machine's session folder. */
  let local: string;
  /** The project's folder in the sync repo. */
  let dst: string;

  /** Write a file under `base`, creating its folders; returns its path. */
  const put = (base: string, rel: string, body = 'x\n'): string => {
    const p = join(base, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  /** Commit everything in the repo, which makes it synced content. */
  const commit = (): void => {
    g(['add', '-A'], repo);
    g(['commit', '-q', '--allow-empty', '-m', 'synced'], repo);
  };
  /** Git output in the repo, untrimmed. */
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo }).toString();
  /** Plan without writing. */
  const plan = (deleted?: string[], cap?: number): MirrorPlan =>
    planMirror(local, dst, headReader(repo), deleted, cap);
  /** Plan and apply; returns the plan. */
  const run = (deleted?: string[], cap?: number): MirrorPlan => {
    const p = plan(deleted, cap);
    applyMirror(p, repo, dst, (tmp) => copyDirJsonlOnly(local, tmp, cap));
    return p;
  };
  const read = (rel: string): string => readFileSync(join(dst, rel), 'utf8');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nomad-mirror-'));
    repo = join(root, 'repo');
    local = join(root, 'local');
    dst = join(repo, 'shared', 'projects', 'p');
    mkdirSync(dst, { recursive: true });
    mkdirSync(local);
    gitInit(repo);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('a local file replaces a repo folder, and the reverse, without touching a sibling', () => {
    put(dst, 'a.jsonl/old');
    put(dst, 'sub');
    put(dst, 'other.jsonl', 'theirs\n');
    commit();
    put(local, 'a.jsonl', 'mine\n');
    put(local, 'sub/x', 'mine\n');
    expect(run([])).toMatchObject({ staged: true, remove: [], kept: 1 });
    expect([read('a.jsonl'), read('sub/x'), read('other.jsonl')]).toEqual([
      'mine\n',
      'mine\n',
      'theirs\n',
    ]);
    expect(readdirSync(dirname(dst))).toEqual(['p']);
  });

  it('removes a recorded deletion, and only the link where one stands in its way', () => {
    const outside = join(root, 'outside');
    put(outside, 'k.txt', 'keep\n');
    symlinkSync(outside, join(dst, 'link'), 'junction');
    put(dst, 'gone.jsonl');
    put(dst, 'one', 'theirs\n');
    commit();
    const deleted = ['gone.jsonl', join('link', 'k.txt'), join('one', 'x')];
    const p = run(deleted.map((rel) => join(local, rel)));
    expect(p.remove.sort()).toEqual(['gone.jsonl', 'link']);
    expect(p).toMatchObject({ staged: true, kept: 1 });
    expect(readdirSync(dst)).toEqual(['one']);
    expect(read('one')).toBe('theirs\n');
    expect(readFileSync(join(outside, 'k.txt'), 'utf8')).toBe('keep\n');
  });

  it('a deleted path outside this project removes nothing', () => {
    put(dst, 'a.jsonl');
    put(dirname(dst), 'q/a.jsonl');
    commit();
    // Not `join`, which would resolve the `..` away.
    const up = `${local}${sep}..${sep}`;
    const keys = [`${up}q${sep}a.jsonl`, `${up}a.jsonl`, `${local}-two${sep}a.jsonl`];
    expect(run(keys)).toMatchObject({ staged: false, remove: [], kept: 1 });
    expect(existsSync(join(dirname(dst), 'q', 'a.jsonl'))).toBe(true);
  });

  // Git on Windows does not record a junction as a link; the next test covers that.
  it.skipIf(process.platform === 'win32')(
    'leaves a synced repo project folder that is a link alone when nothing is local',
    () => {
      rmSync(dst, { recursive: true });
      symlinkSync(root, dst);
      commit();
      expect(run([])).toMatchObject({ staged: false, remove: [], kept: 1 });
      expect(lstatSync(dst).isSymbolicLink()).toBe(true);
    },
  );

  it('never takes a link for a leftover where git HEAD has a folder with files', () => {
    const outside = join(root, 'outside');
    put(outside, 'a.jsonl');
    put(dst, 'a.jsonl');
    commit();
    rmSync(dst, { recursive: true });
    symlinkSync(outside, dst, 'junction');
    expect(run([])).toMatchObject({ staged: false, remove: [], restore: [], kept: 1 });
    expect(read('a.jsonl')).toBe('x\n');
  });

  it('does nothing when neither side has files', () => {
    rmSync(dst, { recursive: true });
    expect(run()).toMatchObject({ staged: false, remove: [], kept: 0 });
    expect(existsSync(dst)).toBe(false);
  });

  it('removes the repo copy of a local file over the cap', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    put(dst, 'big.jsonl');
    put(dst, 'other.jsonl');
    commit();
    put(local, 'big.jsonl', '12345');
    expect(plan([], 5)).toMatchObject({ staged: true, remove: [] });
    expect(run([], 4)).toMatchObject({ staged: true, remove: ['big.jsonl'], kept: 1 });
    expect(readdirSync(dst)).toEqual(['other.jsonl']);
    expect(git('status', '--porcelain')).toBe(' D shared/projects/p/big.jsonl\n');
  });

  it('removes a repo folder where an over-cap local file is', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    put(dst, 'big.jsonl/old');
    put(dst, 'other.jsonl');
    commit();
    put(local, 'big.jsonl', '12345');
    const old = join('big.jsonl', 'old');
    expect(run([], 4)).toMatchObject({ staged: true, remove: [old], kept: 1 });
    expect(readdirSync(dst)).toEqual(['other.jsonl']);
  });

  it('removes nothing when the local copy fails', () => {
    put(dst, 'gone.jsonl');
    commit();
    const p = plan([join(local, 'gone.jsonl')]);
    expect(p.remove).toEqual(['gone.jsonl']);
    const fail = (): never => {
      throw new Error('disk full');
    };
    expect(() => applyMirror(p, repo, dst, fail)).toThrow('disk full');
    expect(readdirSync(dst)).toEqual(['gone.jsonl']);
  });

  it('refuses a local project folder that is a link or a file', () => {
    rmSync(local, { recursive: true });
    symlinkSync(root, local, 'junction');
    expect(() => plan()).toThrow(/is a link or a file, not a real folder/);
    rmSync(local);
    writeFileSync(local, 'x');
    expect(() => plan()).toThrow(/is a link or a file, not a real folder/);
  });

  describe('what a stopped push left', () => {
    it('is removed, staged or not, while a synced file stays', () => {
      put(dst, 'other.jsonl');
      commit();
      put(dst, 'staged.jsonl');
      g(['add', '-A'], repo);
      put(dst, 'sub/untracked.jsonl');
      expect(plan().remove.sort()).toEqual(['staged.jsonl', join('sub', 'untracked.jsonl')]);
      expect(run()).toMatchObject({ staged: true, kept: 1, restore: [] });
      expect(readdirSync(dst)).toEqual(['other.jsonl']);
      g(['add', '-A'], repo);
      expect(git('status', '--porcelain')).toBe('');
    });

    it('is removed with its empty folders, so a nested git repo stops blocking', () => {
      put(dst, 'other.jsonl');
      commit();
      put(dst, 'sid/nest/.git/HEAD');
      mkdirSync(join(dst, 'sid', 'nest', '.git', 'refs', 'tags'), { recursive: true });
      run();
      expect(findGitlinks(join(repo, 'shared'))).toEqual([]);
      expect(readdirSync(dst)).toEqual(['other.jsonl']);
    });

    it('is removed in a repo with no commits', () => {
      put(dst, 'a.jsonl');
      expect(run()).toMatchObject({ remove: ['a.jsonl'], kept: 0 });
      expect(existsSync(dst)).toBe(false);
    });

    it.each<[string, () => void]>([
      [
        'the folder is not a git repo, even inside one',
        () => {
          rmSync(join(repo, '.git'), { recursive: true, force: true });
          gitInit(root);
          g(['commit', '-q', '--allow-empty', '-m', 'outer'], root);
        },
      ],
      [
        'HEAD names a missing branch while other commits exist',
        () => writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/missing\n'),
      ],
      [
        'git cannot read the repo at all',
        () => writeFileSync(join(repo, '.git', 'HEAD'), 'garbage\n'),
      ],
    ])('is kept when %s', (_name, breakGit) => {
      put(dst, 'a.jsonl');
      commit();
      put(dst, 'b.jsonl');
      breakGit();
      expect(run()).toEqual({ staged: false, remove: [], restore: [], behind: new Set(), kept: 2 });
      expect(readdirSync(dst).sort()).toEqual(['a.jsonl', 'b.jsonl']);
    });
  });

  describe('names git HEAD spells differently', () => {
    it.each([
      ['case', 'M.md', 'm.md'],
      ['accent form', '\u00e9.md', 'e\u0301.md'],
    ])('keeps a file that differs only by %s, with the synced content', (_n, inHead, onDisk) => {
      put(dst, inHead, 'synced\n');
      commit();
      rmSync(join(dst, inHead));
      put(dst, onDisk, 'mine\n');
      expect(run()).toMatchObject({ remove: [], kept: 1 });
      expect(read(onDisk)).toBe('synced\n');
    });

    it('keeps a file whose project folder differs only by case', () => {
      const upper = join(dirname(dst), 'P');
      rmSync(dst, { recursive: true });
      put(upper, 'other.jsonl', 'synced\n');
      commit();
      rmSync(upper, { recursive: true });
      put(dst, 'other.jsonl', 'mine\n');
      expect(run()).toMatchObject({ remove: [], kept: 1 });
      expect(read('other.jsonl')).toBe('synced\n');
    });

    /** Put two names that differ only by case in the repo folder; `false` when the disk cannot. */
    const bothCases = (upper: string, lower: string): boolean => {
      put(dst, 'M.md', upper);
      put(dst, 'm.md', lower);
      return readdirSync(dst).length === 2;
    };

    it('two synced names each get their own content back', (ctx) => {
      if (!bothCases('A\n', 'b\n')) ctx.skip();
      commit();
      bothCases('x\n', 'x\n');
      expect(run()).toMatchObject({ remove: [], kept: 2 });
      expect([read('M.md'), read('m.md')]).toEqual(['A\n', 'b\n']);
      expect(git('status', '--porcelain')).toBe('');
    });

    it.for(['synced\n', 'changed\n'])(
      'an extra name beside a synced one holding %j is removed',
      (upper, ctx) => {
        put(dst, 'M.md', 'synced\n');
        commit();
        if (!bothCases(upper, 'mine\n')) ctx.skip();
        expect(run()).toMatchObject({ remove: ['m.md'], kept: 1 });
        expect(readdirSync(dst)).toEqual(['M.md']);
        expect(read('M.md')).toBe('synced\n');
      },
    );

    it('one file under two spellings is never a leftover', (ctx) => {
      if (!bothCases('synced\n', 'x\n')) ctx.skip();
      rmSync(join(dst, 'm.md'));
      commit();
      // A hard link stands in for a disk that ignores case: both names reach one file.
      linkSync(join(dst, 'M.md'), join(dst, 'm.md'));
      expect(run()).toMatchObject({ remove: [], kept: 2 });
      expect([read('M.md'), read('m.md')]).toEqual(['synced\n', 'synced\n']);
    });
  });

  describe('a kept file with uncommitted changes', () => {
    // Windows allows neither `:` nor `*` in a name.
    const NAME = process.platform === 'win32' ? 'other[1].jsonl' : ':other[1]*.jsonl';

    it.each<[string, () => void]>([
      ['unstaged', () => undefined],
      ['staged', () => g(['add', '-A'], repo)],
      [
        'staged, then reverted on disk',
        () => {
          g(['add', '-A'], repo);
          put(dst, NAME, 'synced\n');
        },
      ],
      [
        'dropped from the index',
        () => {
          const path = `shared/projects/p/${NAME}`;
          g(['--literal-pathspecs', 'rm', '-q', '--cached', path], repo);
        },
      ],
    ])('goes back to the synced content: %s', (_name, prepare) => {
      put(dst, NAME, 'synced\n');
      put(dst, 'other1x.jsonl', 'clean\n');
      commit();
      put(dst, NAME, 'synced\nmine\n');
      prepare();
      const before = [git('status', '--porcelain'), read(NAME)];
      expect(plan()).toEqual({
        staged: false,
        remove: [],
        restore: [{ rel: NAME, headPath: `shared/projects/p/${NAME}` }],
        behind: new Set(),
        kept: 2,
      });
      expect([git('status', '--porcelain'), read(NAME)]).toEqual(before);
      run();
      expect([read(NAME), read('other1x.jsonl')]).toEqual(['synced\n', 'clean\n']);
      g(['add', '-A'], repo);
      expect(git('status', '--porcelain')).toBe('');
      expect(readdirSync(dirname(dst))).toEqual(['p']);
    });

    it('keeps the synced line endings when git is set to convert them', () => {
      put(dst, 'other.jsonl', 'synced\n');
      commit();
      g(['config', 'core.autocrlf', 'true'], repo);
      put(dst, 'other.jsonl', 'mine\n');
      run();
      expect(read('other.jsonl')).toBe('synced\n');
      expect(git('status', '--porcelain')).toBe('');
    });

    // Git on Windows may write a link as a plain file.
    it.skipIf(process.platform === 'win32')(
      'a synced link that became a file is a link again',
      () => {
        symlinkSync('elsewhere', join(dst, 'ln'));
        commit();
        rmSync(join(dst, 'ln'));
        put(dst, 'ln', 'mine');
        run();
        expect(readlinkSync(join(dst, 'ln'))).toBe('elsewhere');
      },
    );

    it('works for more files than one git command takes', () => {
      const names = Array.from({ length: 120 }, (_, i) => join('s', `${i}.txt`));
      for (const name of names) put(dst, name, 'synced\n');
      commit();
      for (const name of names) put(dst, name, 'mine\n');
      run();
      expect(names.filter((name) => read(name) !== 'synced\n')).toEqual([]);
      expect(git('status', '--porcelain')).toBe('');
    });

    it('works with a relative repo path', () => {
      put(dst, 'other.jsonl', 'synced\n');
      commit();
      put(dst, 'other.jsonl', 'mine\n');
      const [relRepo, relDst] = [relative(process.cwd(), repo), relative(process.cwd(), dst)];
      const p = planMirror(local, relDst, headReader(relRepo));
      expect(p).toMatchObject({ remove: [], kept: 1 });
      applyMirror(p, relRepo, relDst, (tmp) => copyDirJsonlOnly(local, tmp));
      expect(read('other.jsonl')).toBe('synced\n');
    });

    it('is put back even when git cannot say what changed', () => {
      put(dst, 'other.jsonl', 'synced\n');
      commit();
      put(dst, 'other.jsonl', 'mine\n');
      writeFileSync(join(repo, '.git', 'index'), 'garbage');
      expect(plan().restore).toHaveLength(1);
    });
  });

  describe('temp folders', () => {
    /** A map where each named project has this host path, unless another value is given. */
    const mapOf = (...names: string[]): PathMap => ({
      projects: Object.fromEntries(names.map((n) => [n, { [HOST]: `/x/${n}` }])),
    });

    it('clears both names of a mapped project and nothing else', () => {
      const projects = dirname(dst);
      const outside = join(root, 'outside');
      put(outside, 'k');
      put(projects, 'p.nomad-tmp.nomad-tmp/x');
      symlinkSync(outside, join(projects, 'p.nomad-tmp'), 'junction');
      for (const n of ['unmapped', 'tbd', 'empty', 'elsewhere']) {
        put(projects, `${n}.nomad-tmp/x`);
      }
      const map = mapOf('p');
      map.projects.tbd = { [HOST]: 'TBD' };
      map.projects.empty = { [HOST]: '' };
      map.projects.elsewhere = { 'another-host': '/x' };
      clearStrayCopies(projects, map);
      expect(readdirSync(projects).sort()).toEqual([
        'elsewhere.nomad-tmp',
        'empty.nomad-tmp',
        'p',
        'tbd.nomad-tmp',
        'unmapped.nomad-tmp',
      ]);
      expect(existsSync(join(outside, 'k'))).toBe(true);
    });

    it.each([HOST, 'another-host'])(
      'never clears or copies over a project with a temp name, mapped on %s',
      (host) => {
        const second = put(dirname(dst), 'p.nomad-tmp/s.jsonl');
        const map = mapOf('p');
        map.projects['p.nomad-tmp'] = { [host]: '/x/second' };
        clearStrayCopies(dirname(dst), map);
        expect(existsSync(second)).toBe(true);
        const ctx = {
          repo,
          map,
          selection: undefined,
          deleted: undefined,
          compareWithHead: headReader(repo),
          matchesUpstream: upstreamReader(repo),
          copyLocal: copyDirJsonlOnly,
        };
        expect(() => planProject('p', local, dst, ctx)).toThrow(
          /has a project named p\.nomad-tmp, the name push uses/,
        );
      },
    );
  });
});

it('reportKept is silent at zero and counts in plain words', () => {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  reportKept(0, true);
  reportKept(0, false);
  expect(spy).not.toHaveBeenCalled();
  for (const dryRun of [true, false]) for (const n of [1, 2]) reportKept(n, dryRun);
  const lines = spy.mock.calls.map(([line]) => String(line));
  spy.mockRestore();
  expect(lines[0]).toContain('would keep 1 session file found in the sync repo');
  expect(lines[1]).toContain('would keep 2 session files found in the sync repo');
  expect(lines[2]).toMatch(/(?<!would )kept 1 session file found/);
  expect(lines[3]).toMatch(/(?<!would )kept 2 session files found/);
  expect(lines[3]).toContain('comes back on the next pull');
});

describe('reportBehind', () => {
  it.each([
    [0, false, undefined],
    [1, false, 'kept 1 session file in the sync repo that has more lines'],
    [2, true, 'would keep 2 session files in the sync repo that have more lines'],
  ])('%i files, dry run %s', (count, dryRun, text) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    reportBehind(count, dryRun);
    const said = log.mock.calls.flat().join('\n');
    log.mockRestore();
    if (text === undefined) expect(said).toBe('');
    else expect(said).toContain(text);
  });
});

describe('upstreamReader', () => {
  it('confirms nothing when git cannot answer', () => {
    const root = mkdtempSync(join(tmpdir(), 'nomad-upstream-'));
    const dst = join(root, 'shared', 'projects', 'p');
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(dst, 's.jsonl'), 'x\n');
    expect(upstreamReader(root)(dst, ['s.jsonl'])).toEqual(new Set());
    gitInit(root);
    makeCommit(root, 'shared/projects/p/s.jsonl', 'x\n', 'no upstream');
    expect(upstreamReader(root)(dst, ['s.jsonl'])).toEqual(new Set());
    rmSync(root, { recursive: true, force: true });
  });
});
