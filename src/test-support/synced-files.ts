import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vi } from 'vitest';

import type { SyncedState } from '../sync/synced-state.ts';
import { g } from './git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from './synced.ts';

export let tmp: string;
export let w: SyncedWorld;
let pushes = 0;
export let log: string[];
export const said = (): string => log.join('\n');

/** A fresh world, with the console captured in `log`. */
export function setUpSynced(): void {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-synced-'));
  w = makeSyncedWorld(tmp);
  log = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => {
      log.push(m);
    });
  }
}

/** Undo `setUpSynced`; each file unmocks what it mocks itself. */
export function tearDownSynced(): void {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
}

export const recordPath = (): string =>
  join(w.home, '.cache', 'claude-nomad', 'synced-files-test-host.json');

/** The two folders push sends by the same rules on every platform. */
export const FOLDERS = [
  {
    name: 'skills',
    repo: 'shared/skills',
    local: (): string => join(w.home, '.claude', 'skills'),
    push: async (synced: SyncedState, dryRun = false): Promise<void> =>
      (await import('../sync/skills-sync.ts')).syncSkillsPush(`ts-${pushes++}`, { synced, dryRun }),
  },
  {
    name: '.claude',
    repo: 'shared/extras/p/.claude',
    local: (): string => join(w.proj, '.claude'),
    push: async (synced: SyncedState, dryRun = false): Promise<void> => {
      (await import('../sync/extras/extras.ts')).remapExtrasPush(`ts-${pushes++}`, {
        synced,
        dryRun,
      });
    },
  },
];

// Both go through the same code, and starting git is slow on Windows, so one is enough there.
export const TESTED = process.platform === 'win32' ? FOLDERS.slice(0, 1) : FOLDERS;

/** The steps of a push of one of `FOLDERS`. */
export function syncedSteps({ repo, local, push }: (typeof FOLDERS)[number]) {
  /** The folder in this machine's sync repo. */
  const inRepo = (rel: string): string => join(w.repo, repo, rel);
  /** Other machine's change to the folder. */
  const theirs = (files: Record<string, string | null>): void =>
    w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${repo}/${f}`, c])));
  const mine = (files: Record<string, string | null>): void => applyFiles(local(), files);

  /** Rebase and copy, as push does before it commits. */
  const copy = async (): Promise<SyncedState> => {
    w.rebase();
    const { readSynced } = await import('../sync/synced-state.ts');
    const synced = readSynced(w.repo);
    await push(synced);
    return synced;
  };
  const record = async (): Promise<boolean> =>
    (await import('../sync/synced-record.ts')).recordSynced(null);
  /** A whole push that reaches origin. */
  const send = async (): Promise<SyncedState> => {
    const synced = await copy();
    w.commit();
    g(['push', '-q'], w.repo);
    await record();
    return synced;
  };
  const dropRecord = (): void => rmSync(recordPath());
  return { inRepo, theirs, mine, copy, record, send, dropRecord };
}
