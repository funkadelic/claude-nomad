import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PLAN = 'shared/extras/p/.planning';
const SESSION = 'shared/projects/p';
/** In the order of `sort`. */
const FILES = [
  `${PLAN}/sub/n.md`,
  'shared/extras/p/CLAUDE.md',
  `${SESSION}/memory/n.md`,
  `${SESSION}/s.jsonl`,
  `${SESSION}/s/subagents/agent-1.jsonl`,
];

let tmp: string;
let w: SyncedWorld;
let said: string[];
/** Where a file is here. */
let placeOf: (path: string) => string;

const here = (path: string, text: string | null): void => {
  const file = placeOf(path);
  applyFiles(dirname(file), { [file.slice(dirname(file).length + 1)]: text });
};
/** Commit `files` here as a push does, with the same text in the sync repo. */
const commit = (files: string[], text: string): void => {
  for (const path of files) here(path, text);
  applyFiles(w.repo, Object.fromEntries(files.map((path) => [path, text])));
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '-m', 'chore: sync from test-host'], w.repo);
};
/** What a push does once it took its commit back, or what a dry run does instead. */
const drop = async (
  opts: { dryRun?: boolean; lostSessions?: number; out?: string[]; isTaken?: boolean } = {},
): Promise<string[]> => {
  const { dryRun = false, lostSessions = 0, out = [], isTaken = true } = opts;
  const { dropDeleted } = await import('./deleted-here.ts');
  const { takeBack } = await import('../taken-back.ts');
  const base = gitOut(['rev-parse', '@{u}'], w.repo);
  if (!dryRun && isTaken) takeBack(w.repo, base);
  const at = { dryRun, base: isTaken ? base : undefined };
  const isTemp = (path: string): boolean => path.includes('.tmp.');
  const left = { isTemp, out: new Set(out) };
  return dropDeleted(w.repo, 'ts', at, { lostSessions }, left).sort();
};
const staged = (): string[] =>
  gitOut(['diff', '--cached', '--name-only', '@{u}'], w.repo).split('\n').filter(Boolean);

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-deleted-'));
  w = makeSyncedWorld(tmp);
  said = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => void said.push(line));
  const { encodePath } = await import('../../core/utils.json.ts');
  const sessions = join(w.home, '.claude', 'projects', encodePath(w.proj));
  placeOf = (path) =>
    path.startsWith(SESSION)
      ? join(sessions, path.slice(SESSION.length + 1))
      : join(w.proj, path.slice('shared/extras/p/'.length));
  const map = {
    projects: { p: { 'test-host': w.proj } },
    extras: { p: ['.planning', 'CLAUDE.md'] },
  };
  applyFiles(w.repo, { 'path-map.json': JSON.stringify(map) });
  commit([`${PLAN}/old.md`, `${SESSION}/memory/old.md`], 'sent\n');
  g(['push', '-q'], w.repo);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('files that were never sent and are deleted here', () => {
  it('are saved, named and left out', async () => {
    commit([...FILES, `${PLAN}/kept.md`], 'never sent\n');
    for (const path of FILES) here(path, null);
    expect(await drop({ dryRun: true })).toEqual(FILES);
    expect(said).toEqual([
      expect.stringContaining('would leave out 5 files that you deleted here'),
    ]);
    expect(staged()).toHaveLength(6);
    expect(await drop()).toEqual(FILES);
    expect(staged()).toEqual([`${PLAN}/kept.md`]);
    const backup = join(w.home, '.cache', 'claude-nomad', 'backup', 'ts');
    for (const path of FILES) expect(said[1]).toContain(path);
    expect(said[1]).toContain(`Copies are in ${backup}`);
    for (const path of FILES) {
      expect(readFileSync(join(backup, 'repo', path), 'utf8')).toBe('never sent\n');
      expect(existsSync(join(w.repo, path))).toBe(false);
    }
  });

  it('can be one file of a session', async () => {
    const [flat, agent] = [`${SESSION}/s.jsonl`, `${SESSION}/s/subagents/agent-1.jsonl`];
    commit([flat, agent], 'x\n');
    here(agent, null);
    expect(await drop()).toEqual([agent]);
    expect(said[0]).toContain(
      'left out 1 file that you deleted here after a push could not send it',
    );
    expect(staged()).toEqual([flat]);
  });

  it('are not those that were sent before, or that stay out anyway', async () => {
    const [old, fresh] = [`${PLAN}/old.md`, `${PLAN}/n.md`];
    const files = [old, `${SESSION}/memory/old.md`, fresh, `${SESSION}/memory/x.md.tmp.1`];
    commit(files, 'changed\n');
    for (const path of files) here(path, null);
    expect(await drop({ dryRun: true, out: [fresh] })).toEqual([]);
    expect(await drop({ dryRun: true })).toEqual([fresh]);
    expect(await drop({ isTaken: false })).toEqual([]);
    // Another step of this push has taken it out.
    g(['rm', '-q', '--cached', '--', fresh], w.repo);
    expect(await drop()).toEqual([]);
    expect(await drop({ isTaken: false, dryRun: true })).toEqual([]);
  });

  it('are not a .gitignore, nor sessions when all of them are gone', async () => {
    const rules = [`${PLAN}/sub/.gitignore`, `${SESSION}/memory/.gitignore`];
    commit([...rules, ...FILES], 'x\n');
    for (const path of [...rules, ...FILES]) here(path, null);
    expect(await drop({ dryRun: true, lostSessions: 1 })).toEqual(FILES.slice(0, 2));
    expect(await drop({ dryRun: true })).toEqual(FILES);
  });

  it.each<[string, () => string, string[]]>([
    ['project', () => w.proj, FILES.slice(2)],
    ['.planning folder', () => join(w.proj, '.planning'), FILES.filter((p) => !p.includes(PLAN))],
    ['session folder', () => dirname(placeOf(`${SESSION}/s.jsonl`)), FILES.slice(0, 2)],
  ])('are not files of a missing %s', async (_what, folder, rest) => {
    commit(FILES, 'x\n');
    for (const path of FILES) here(path, null);
    renameSync(folder(), join(tmp, 'away'));
    expect(await drop({ dryRun: true })).toEqual(rest);
  });

  it('are not files of a project that is not mapped here', async () => {
    commit(FILES, 'x\n');
    for (const path of FILES) here(path, null);
    const map = { projects: { p: { other: w.proj } }, extras: { p: ['.planning', 'CLAUDE.md'] } };
    applyFiles(w.repo, { 'path-map.json': JSON.stringify(map) });
    expect(await drop({ dryRun: true })).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'are not files behind a link that leads nowhere',
    async () => {
      commit(FILES, 'x\n');
      for (const path of FILES) here(path, null);
      const sub = dirname(placeOf(`${PLAN}/sub/n.md`));
      rmSync(sub, { recursive: true, force: true });
      symlinkSync(join(tmp, 'nowhere'), sub);
      expect(await drop({ dryRun: true })).toEqual(FILES.filter((p) => !p.includes(PLAN)));
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'are not files of a folder that cannot be read',
    async () => {
      commit(FILES, 'x\n');
      const memory = dirname(placeOf(`${SESSION}/memory/n.md`));
      const planning = join(w.proj, '.planning');
      for (const path of FILES) here(path, null);
      for (const dir of [memory, planning]) chmodSync(dir, 0);
      const found = await drop({ dryRun: true });
      for (const dir of [memory, planning]) chmodSync(dir, 0o755);
      expect(found).toEqual([FILES[1], ...FILES.slice(3)]);
    },
  );
});
