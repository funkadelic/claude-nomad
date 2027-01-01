import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';
import type { Undeclared } from './undeclared.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PLAN = 'shared/extras/p/.planning';
const SESSION = 'shared/projects/p/s.jsonl';
const NOTES = 'shared/notes';

let tmp: string;
let w: SyncedWorld;
let said: string[];

const setMap = (map: object): void => applyFiles(w.repo, { 'path-map.json': JSON.stringify(map) });
const stage = (files: Record<string, string>): void => {
  applyFiles(w.repo, files);
  g(['add', '-A'], w.repo);
};
/** What push does, by the map on disk. */
const run = async (
  opts: { dryRun?: boolean; base?: string } = {},
  out: string[] = [],
): Promise<string[]> => {
  const { taken } = await runAll(opts, out);
  return taken;
};
const runAll = async (
  opts: { dryRun?: boolean; base?: string } = {},
  out: string[] = [],
): Promise<Undeclared> => {
  const { dropUndeclared } = await import('./undeclared.ts');
  const map = JSON.parse(readFileSync(join(w.repo, 'path-map.json'), 'utf8')) as never;
  return dropUndeclared(w.repo, map, 'ts', opts, new Set(out));
};
const saved = (path: string, folder = 'repo'): string | undefined => {
  const file = join(w.home, '.cache', 'claude-nomad', 'backup', 'ts', folder, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};
const staged = (): string[] =>
  gitOut(['diff', '--cached', '--name-only'], w.repo).split('\n').filter(Boolean);
const inRepo = (path: string): string | undefined =>
  existsSync(join(w.repo, path)) ? readFileSync(join(w.repo, path), 'utf8') : undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-undeclared-'));
  w = makeSyncedWorld(tmp);
  said = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => void said.push(line));
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const projects = { p: { 'test-host': w.proj } };
  setMap({ projects, extras: { p: ['.planning'] }, sharedDirs: ['notes'] });
  stage({ [`${PLAN}/old.md`]: '1\n', [`${NOTES}/old.md`]: '1\n' });
  g(['commit', '-q', '-m', 'sync'], w.repo);
  // A damaged one in between is passed over.
  stage({ 'path-map.json': 'not JSON' });
  g(['commit', '-q', '-m', 'damaged'], w.repo);
  setMap({ projects: {} });
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '-m', 'map'], w.repo);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('staged files that path-map.json no longer has a place for', () => {
  const FILES = {
    [`${PLAN}/old.md`]: '2\n',
    [`${PLAN}/new \u00e9.md`]: '2\n',
    [SESSION]: '2\n',
  };

  it('are saved, and go back to the last version or out of the sync repo', async () => {
    stage({ ...FILES, 'shared/skills/s/SKILL.md': 'x\n' });
    const paths = Object.keys(FILES).sort();
    expect((await run({ dryRun: true })).sort()).toEqual(paths);
    expect(staged()).toHaveLength(4);
    expect(said).toEqual([expect.stringContaining('would leave out 3 files')]);
    expect(saved(SESSION)).toBeUndefined();
    expect((await run()).sort()).toEqual(paths);
    expect(staged()).toEqual(['shared/skills/s/SKILL.md']);
    expect(Object.keys(FILES).map(inRepo)).toEqual(['1\n', undefined, undefined]);
    expect(Object.keys(FILES).map((path) => saved(path))).toEqual(['2\n', '2\n', '2\n']);
    expect(said[1]).toContain('left out 3 files');
    expect(said[1]).toContain(join('claude-nomad', 'backup', 'ts'));
    expect(await run()).toEqual([]);
    expect(said).toHaveLength(2);
  });

  it('are saved as staged too, when that is not what is on disk', async () => {
    stage({ [SESSION]: 'staged\n' });
    applyFiles(w.repo, { [SESSION]: 'on disk\n' });
    await run();
    expect([saved(SESSION), saved(SESSION, 'repo-staged')]).toEqual(['on disk\n', 'staged\n']);
    expect(inRepo(SESSION)).toBeUndefined();
  });

  it('are saved from what nomad staged when they are gone from disk', async () => {
    const { notingStaged } = await import('../save-staged.ts');
    notingStaged(w.repo, () => stage({ [SESSION]: 'staged\n' }));
    rmSync(join(w.repo, SESSION));
    expect(await run()).toEqual([SESSION]);
    expect([saved(SESSION), saved(SESSION, 'repo-staged')]).toEqual([undefined, 'staged\n']);
    expect(staged()).toEqual([]);
  });

  it('are found in a commit that the push goes back behind', async () => {
    stage({ [SESSION]: '2\n' });
    g(['commit', '-q', '-m', 'waits'], w.repo);
    expect(await run({ dryRun: true })).toEqual([]);
    expect(await run({ dryRun: true, base: 'HEAD~1' })).toEqual([SESSION]);
  });

  it('of a folder that was in sharedDirs stay, and go out only as they were committed', async () => {
    const [old, fresh] = [`${NOTES}/old.md`, `${NOTES}/new.md`];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void said.push(line));
    stage({ [old]: '2\n', [fresh]: '2\n' });
    // No push had committed them.
    expect(await runAll()).toEqual({ taken: [], sent: [] });
    g(['commit', '-q', '-m', 'waits'], w.repo);
    const dry = { dryRun: true, base: 'HEAD~1' };
    expect(await runAll(dry)).toEqual({ taken: [], sent: [fresh, old] });
    expect(said).toEqual([expect.stringContaining('would send 2 files of a folder')]);
    const { takeBack } = await import('../taken-back.ts');
    takeBack(w.repo, 'HEAD~1');
    expect(await runAll()).toEqual({ taken: [], sent: [fresh, old] });
    expect(said[1]).toContain('sending 2 files of a folder');
    applyFiles(w.repo, { [old]: 'changed since\n' });
    expect(await runAll()).toEqual({ taken: [], sent: [fresh] });
    expect(said).toHaveLength(2);
    expect([old, fresh].map(inRepo)).toEqual(['changed since\n', '2\n']);
    expect([old, fresh].map((path) => saved(path))).toEqual([undefined, undefined]);
  });

  it('are known from a map that only a commit had that was taken back', async () => {
    setMap({ projects: { q: {} } });
    stage({ 'shared/projects/q/s.jsonl': 'x\n' });
    g(['commit', '-q', '-m', 'waits'], w.repo);
    g(['reset', '-q', '--soft', 'HEAD~1'], w.repo);
    setMap({ projects: {} });
    g(['add', '-A'], w.repo);
    expect(await run()).toEqual(['shared/projects/q/s.jsonl']);
  });

  it('are known without a reflog, as in a new clone', async () => {
    g(['reflog', 'expire', '--expire=now', '--all'], w.repo);
    stage({ [SESSION]: '2\n' });
    expect(await run()).toEqual([SESSION]);
  });

  it('leave the rest to the check that stops the push', async () => {
    const others = [
      `${PLAN}/.credentials.json`,
      'README.md',
      'shared/hooks/gsd-x.js',
      'shared/other/x.md',
    ];
    stage(Object.fromEntries([...others, SESSION].map((path) => [path, 'x\n'])));
    g(['add', '-f', '-A'], w.repo);
    g(['rm', '-q', '--cached', '--', `${NOTES}/old.md`], w.repo);
    expect(await run({}, [SESSION])).toEqual([]);
    expect(said).toEqual([]);
    expect(staged()).toEqual([...others, SESSION, `${NOTES}/old.md`].sort());
    const { dropUndeclared } = await import('./undeclared.ts');
    expect(dropUndeclared(w.repo, null, 'ts', {}, new Set())).toEqual({ taken: [], sent: [] });
    g(['update-ref', '-d', 'HEAD'], w.repo);
    expect(await run()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stay staged when a copy cannot be saved',
    async () => {
      stage({ [SESSION]: '2\n' });
      chmodSync(join(w.repo, SESSION), 0);
      await expect(run()).rejects.toThrow();
      chmodSync(join(w.repo, SESSION), 0o644);
      expect([staged(), inRepo(SESSION)]).toEqual([[SESSION], '2\n']);
    },
  );
});
