import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitInit } from '../test-support/git.ts';
import { applyMirror, planMirror, reportKept, type MirrorPlan } from './remap.mirror.ts';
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
    planMirror(local, dst, deleted, cap);
  /** Plan and apply; returns the plan. */
  const run = (deleted?: string[], cap?: number): MirrorPlan => {
    const p = plan(deleted, cap);
    applyMirror(p, dst, (tmp) => copyDirJsonlOnly(local, tmp, cap));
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
    const keys = [`${local}/../q/a.jsonl`, `${local}/../a.jsonl`, `${local}-two/a.jsonl`];
    expect(run(keys)).toMatchObject({ staged: false, remove: [], kept: 1 });
    expect(existsSync(join(dirname(dst), 'q', 'a.jsonl'))).toBe(true);
  });

  it('leaves a repo project folder that is a link alone when nothing is local', () => {
    rmSync(dst, { recursive: true });
    symlinkSync(root, dst, 'junction');
    commit();
    expect(run([])).toMatchObject({ staged: false, remove: [], kept: 1 });
    expect(lstatSync(dst).isSymbolicLink()).toBe(true);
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

  it('refuses a local project folder that is a link or a file', () => {
    rmSync(local, { recursive: true });
    symlinkSync(root, local, 'junction');
    expect(() => plan()).toThrow(/is a link or a file, not a real folder/);
    rmSync(local);
    writeFileSync(local, 'x');
    expect(() => plan()).toThrow(/is a link or a file, not a real folder/);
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
