/** A pull, a push and the two machines around the skills folder, for the tests of kept skill edits. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, it, vi } from 'vitest';

import { g } from './git.ts';
import { applyFiles, copyTree, isThere, makeSyncedWorld, type SyncedWorld } from './synced.ts';
import type { SyncedState } from '../sync/synced-state.ts';

export type Files = Record<string, string | null>;

export const SKILLS = 'shared/skills';
/** Links and the exec bit. */
export const onPosix = it.skipIf(process.platform === 'win32');

export let tmp: string;
export let w: SyncedWorld;
/** What the last pull printed, line by line. */
export let said: string[];
/** The skills folder on this machine. */
export let skills: string;

export const pull = async (opts: { dryRun?: boolean } = {}): Promise<void> => {
  vi.resetModules();
  said = [];
  (await import('../commands/pull/pull.ts')).runPullCore(opts);
};

/** What a push of the skills says and would send, `isPulledFirst` as in a sync dry run. */
export const preview = async (isPulledFirst: boolean): Promise<object> => {
  vi.resetModules();
  const { readSynced } = await import('../sync/synced-state.ts');
  const { skillsRoot, syncSkillsPush } = await import('../sync/skills-sync.ts');
  const state = { ...readSynced(w.repo), isPulledFirst };
  syncSkillsPush('preview', { synced: state, dryRun: true });
  const tree = mkdtempSync(join(tmp, 'tree-'));
  (await import('../sync/synced-apply.ts')).stageFiles(skillsRoot(), state, tree);
  const files = readdirSync(tree, { recursive: true }).map(String);
  const sent = files.filter((f) => !statSync(join(tree, f)).isDirectory()).sort();
  const { replaced, unsent, resent, spared, hidden, left } = state;
  return { sent, replaced: [...replaced].sort(), unsent, resent, spared, hidden, left };
};

/** Push the skills to origin, then update the record, as `nomad push` does. */
export const push = async (): Promise<SyncedState> => {
  vi.resetModules();
  w.rebase();
  const { readSynced } = await import('../sync/synced-state.ts');
  const synced = readSynced(w.repo);
  (await import('../sync/skills-sync.ts')).syncSkillsPush('push', { synced });
  w.commit();
  g(['push', '-q'], w.repo);
  (await import('../sync/synced-record.ts')).recordSynced(null, { synced });
  return synced;
};

export const mine = (files: Files): void => applyFiles(skills, files);
export const theirs = (files: Files): void =>
  w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${SKILLS}/${f}`, c])));
export const here = (rel: string): string | undefined =>
  isThere(join(skills, rel)) ? readFileSync(join(skills, rel), 'utf8') : undefined;

/** The files each message about a kept change names, relative to the skills folder. */
export const kept = (): Record<string, string[]> => {
  const about = {
    here: /\d+ files? you changed here/,
    both: /your version of \d+ files? that another machine/,
    hidden: /\d+ files? here that another machine's/,
    skills: /\d+ skills? that another machine deleted/,
  };
  return Object.fromEntries(
    Object.entries(about).flatMap(([name, re]) => {
      const line = said.find((text) => re.test(text) && /kept|would keep/.test(text));
      if (line === undefined) return [];
      const list = /: (.*?)\. (The next push|Push does)/.exec(line)![1].split(', ');
      return [[name, list.map((f) => f.slice(skills.length + 1).replaceAll('\\', '/')).sort()]];
    }),
  );
};
export const lost = (): string[] => said.filter((line) => line.includes('never sent: '));

/** Build a world whose skills `x` and `y` are synced on both machines. */
async function buildSkills(): Promise<void> {
  w = makeSyncedWorld(tmp);
  skills = join(w.home, '.claude', 'skills');
  mkdirSync(join(w.home, '.claude'));
  theirs({ 'x/SKILL.md': '1\n', 'x/a.md': '1\n', 'x/b.md': '1\n', 'x/c.md': '1\n' });
  theirs({ 'y/SKILL.md': '1\n', 'y/a.md': '1\n' });
  await pull();
}

/**
 * Register the setup, see `buildSkills`. It is built once per test file, as that takes many slow
 * processes, and every test gets a fresh copy at the same path: the files in it hold full paths.
 */
export function useSkills(): void {
  let base: string | undefined;
  let env: [string, string | undefined][] = [];

  beforeEach(async () => {
    said = [];
    for (const method of ['log', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void said.push(args.join(' ')));
    }
    if (base === undefined) {
      tmp = mkdtempSync(join(tmpdir(), 'nomad-keep-'));
      await buildSkills();
      env = ['HOME', 'NOMAD_HOST', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'].map((name) => [
        name,
        process.env[name],
      ]);
      base = mkdtempSync(join(tmpdir(), 'nomad-keep-base-'));
      copyTree(tmp, base);
    } else {
      copyTree(base, tmp);
      for (const [name, value] of env) vi.stubEnv(name, value);
      vi.resetModules();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });
  afterAll(() => {
    if (base !== undefined) rmSync(base, { recursive: true, force: true });
  });
}
