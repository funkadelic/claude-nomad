import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../../core/config.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let tmp: string;
let w: SyncedWorld;
let map: PathMap;

/** What a push in a sync, before its pull, says when it stops. */
const refusal = async (isBeforePull?: boolean): Promise<string> => {
  const { assertNoneAtRisk } = await import('./kept-folders.ts');
  try {
    assertNoneAtRisk(w.repo, map, isBeforePull);
  } catch (err) {
    return (err as Error).message;
  }
  return '';
};
const skills = (files: Record<string, string | null>): void =>
  applyFiles(join(w.home, '.claude', 'skills'), files);
const claude = (files: Record<string, string | null>): void =>
  applyFiles(join(w.proj, '.claude'), files);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-kept-'));
  w = makeSyncedWorld(tmp);
  map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.claude'] } };
  vi.spyOn(console, 'error').mockReturnValue(undefined);
  // Another machine has a file where this one has a folder.
  w.upstream({ 'shared/skills/z': 'theirs\n', 'shared/extras/p/.claude/rules': 'theirs\n' });
  w.rebase();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('a push before the pull of a sync', () => {
  it('stops where it would replace a file there with a folder that has private files', async () => {
    expect(await refusal(true)).toBe('');
    skills({ 'z/SKILL.md': 'mine\n', 'z/.env': 'K=1\n' });
    claude({ 'rules/a.md': 'mine\n', 'rules/.env': 'K=1\n' });
    const said = await refusal(true);
    const [z, rules] = [join(w.home, '.claude', 'skills', 'z'), join(w.proj, '.claude', 'rules')];
    for (const path of [z, rules, join(z, '.env'), join(rules, '.env')]) {
      expect(said).toContain(path);
    }
    expect(await refusal()).toBe('');
  });

  it('goes on when nothing private is in the folder, or nothing else', async () => {
    skills({ 'z/SKILL.md': 'mine\n' });
    expect(await refusal(true)).toBe('');
    skills({ 'z/SKILL.md': null, 'z/.env': 'K=1\n' });
    expect(await refusal(true)).toBe('');
  });
});
