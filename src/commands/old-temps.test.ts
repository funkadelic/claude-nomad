import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const MEMORY = 'shared/projects/p/memory';

let tmp: string;
let w: SyncedWorld;
let out: string[];

const inRepo = (files: Record<string, string>): void => applyFiles(join(w.repo, MEMORY), files);
const here = (files: Record<string, string>): void =>
  applyFiles(join(w.home, '.claude', 'projects', encodePath(w.proj), 'memory'), files);
const isCopied = (file: string): boolean => existsSync(join(w.repo, MEMORY, file));
const backups = (): string => join(w.home, '.cache', 'claude-nomad', 'backup');
const run = async (opts: { dryRun?: boolean; isPulledFirst?: boolean } = {}) =>
  (await import('./old-temps.ts')).dropOldTemps(w.repo, 'ts', opts);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-old-temps-'));
  w = makeSyncedWorld(tmp);
  out = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('temporary session files that an older push left', () => {
  it.each([false, true])('are saved, removed and named (staged: %s)', async (isStaged) => {
    inRepo({ 'x.md.tmp.123': 'private\n', 'n.md': 'n\n' });
    if (isStaged) g(['add', '-A'], w.repo);
    await run({ dryRun: true, isPulledFirst: true });
    expect(out).toEqual([]);
    await run({ dryRun: true });
    expect(isCopied('x.md.tmp.123')).toBe(true);
    expect(out.splice(0)).toEqual([
      expect.stringContaining(
        `would remove 1 file that an earlier push left in the sync repo folder, and save copies first: ${MEMORY}/x.md.tmp.123`,
      ),
    ]);
    await run();
    expect([isCopied('x.md.tmp.123'), isCopied('n.md')]).toEqual([false, true]);
    const copy = join(backups(), 'ts', 'repo', MEMORY, 'x.md.tmp.123');
    expect(readFileSync(copy, 'utf8')).toBe('private\n');
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(
      `removed 1 file that an earlier push left in the sync repo folder: ${MEMORY}/x.md.tmp.123. Copies are in ${join(backups(), 'ts')}`,
    );
    expect(gitOut(['ls-files', '--', MEMORY], w.repo)).not.toContain('.tmp.');
  });

  it('are not files of that name that are here, in a commit or outside the sessions', async () => {
    w.upstream({ [`${MEMORY}/theirs.tmp.7`]: 'theirs\n' });
    w.rebase();
    here({ 'notes.tmp.123': 'mine, newer\n' });
    inRepo({ 'notes.tmp.123': 'mine\n', 'a.tmp.1b': 'x\n', 'tmp.12': 'x\n' });
    applyFiles(w.repo, { 'shared/commands/c.tmp.1': 'x\n' });
    expect((await run())('shared/commands/c.tmp.1')).toBe(false);
    for (const file of ['theirs.tmp.7', 'notes.tmp.123', 'a.tmp.1b', 'tmp.12']) {
      expect(isCopied(file)).toBe(true);
    }
    expect(existsSync(join(w.repo, 'shared/commands/c.tmp.1'))).toBe(true);
    expect(out).toEqual([]);
  });

  it.each([false, true])(
    'stop the command when git cannot say what is in a commit (dry run: %s)',
    async (dryRun) => {
      inRepo({ 'n.md': 'n\n' });
      const branch = join(w.repo, '.git', 'refs', 'remotes', 'origin', 'main');
      const head = readFileSync(branch, 'utf8');
      writeFileSync(branch, `${'1'.repeat(40)}\n`);
      await run({ dryRun });
      inRepo({ 'x.md.tmp.123': 'private\n' });
      await expect(run({ dryRun })).rejects.toThrow(
        /could not read what the other machines synced.*\. Nothing was .* Check that git works in/s,
      );
      expect(isCopied('x.md.tmp.123')).toBe(true);
      expect(out).toEqual([]);
      writeFileSync(branch, head);
      await run({ dryRun });
      expect(isCopied('x.md.tmp.123')).toBe(dryRun);
    },
  );

  it('save the staged text too where it is not the one on disk', async () => {
    inRepo({ 'x.md.tmp.123': 'staged\n' });
    g(['add', '-A'], w.repo);
    inRepo({ 'x.md.tmp.123': 'on disk\n', 'y.md.tmp.5': 'staged only\n' });
    g(['add', '--', `${MEMORY}/y.md.tmp.5`], w.repo);
    rmSync(join(w.repo, MEMORY, 'y.md.tmp.5'));
    await run();
    const saved = (folder: string, file: string): string =>
      readFileSync(join(backups(), 'ts', folder, MEMORY, file), 'utf8');
    expect(saved('repo', 'x.md.tmp.123')).toBe('on disk\n');
    expect(saved('repo-staged', 'x.md.tmp.123')).toBe('staged\n');
    expect(saved('repo-staged', 'y.md.tmp.5')).toBe('staged only\n');
    expect(gitOut(['ls-files', '--', MEMORY], w.repo)).toBe('');
  });

  it.each(['shared', 'shared/projects', 'shared/projects/p', MEMORY])(
    'are never removed through a link in place of %s',
    async (folder) => {
      inRepo({ 'x.md.tmp.123': 'staged\n' });
      g(['add', '-A'], w.repo);
      const outside = join(tmp, 'outside');
      renameSync(join(w.repo, folder), outside);
      symlinkSync(outside, join(w.repo, folder), 'junction');
      const file = join(outside, relative(folder, MEMORY), 'x.md.tmp.123');
      expect(readFileSync(file, 'utf8')).toBe('staged\n');
      await run();
      expect(readFileSync(file, 'utf8')).toBe('staged\n');
    },
  );

  it('are found in a project without a path here, and none is when the map is damaged', async () => {
    inRepo({ 'x.md.tmp.123': 'private\n' });
    const map = join(w.repo, 'path-map.json');
    writeFileSync(map, '{');
    expect((await run())(`${MEMORY}/x.md.tmp.123`)).toBe(false);
    expect(isCopied('x.md.tmp.123')).toBe(true);
    here({ 'x.md.tmp.123': 'private\n' });
    writeFileSync(map, JSON.stringify({ projects: { p: { other: '/x' } } }));
    await run();
    expect(isCopied('x.md.tmp.123')).toBe(false);
  });

  it('are found in a commit that was never sent, also before the first push', async () => {
    inRepo({ 'x.md.tmp.123': 'private\n' });
    w.commit();
    expect((await run())(`${MEMORY}/x.md.tmp.123`)).toBe(true);
    expect(isCopied('x.md.tmp.123')).toBe(false);
    g(['branch', '--unset-upstream'], w.repo);
    inRepo({ 'y.md.tmp.5': 'private\n' });
    await run();
    expect(isCopied('y.md.tmp.5')).toBe(false);
  });

  it('are left alone in a folder that is no git repo', async () => {
    inRepo({ 'x.md.tmp.123': 'x\n' });
    rmSync(join(w.repo, '.git'), { recursive: true });
    expect((await run())(`${MEMORY}/x.md.tmp.123`)).toBe(false);
    expect(isCopied('x.md.tmp.123')).toBe(true);
  });

  it('stop the command when they cannot be saved', async () => {
    inRepo({ 'x.md.tmp.123': 'private\n' });
    mkdirSync(dirname(backups()), { recursive: true });
    writeFileSync(backups(), 'in the way\n');
    await expect(run()).rejects.toThrow(
      /could not remove temporary files of an earlier push from the sync repo .* Nothing was copied to this machine or sent/,
    );
    expect(isCopied('x.md.tmp.123')).toBe(true);
    rmSync(backups());
    await run();
    expect(isCopied('x.md.tmp.123')).toBe(false);
  });
});
