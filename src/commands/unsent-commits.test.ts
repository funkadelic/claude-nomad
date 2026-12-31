import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

import type { PushState } from './push/sections.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const OWN = 'chore: sync from test-host';
const PRIVATE = 'shared/projects/p/memory/ x\u00e9.md';

let tmp: string;
let w: SyncedWorld;
let said: string[];
let logged: string[];

const commit = (path: string, subject: string): void => {
  applyFiles(w.repo, { [path]: `${path}\n` });
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '-m', subject], w.repo);
};
const run = async (dryRun = false): Promise<string | undefined> => {
  const { takeBackUnsent } = await import('./unsent-commits.ts');
  return takeBackUnsent(w.repo, (path) => path === PRIVATE, dryRun);
};
const unsent = (): string => gitOut(['log', '--format=%s', '@{u}..HEAD'], w.repo);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-unsent-'));
  w = makeSyncedWorld(tmp);
  said = [];
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => void said.push(line));
  vi.spyOn(console, 'log').mockImplementation((line: string) => void logged.push(line));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('commits that a push could not send', () => {
  it('are read the same with any git config of the user', async () => {
    const config = join(tmp, 'gitconfig');
    const signer = join(tmp, 'signer');
    // Signs anything, and says something on every check of a signature.
    const script = `#!/bin/sh
cat >/dev/null
case "$*" in
  *--verify*) echo "gpg: not a real check" >&2 ;;
  *) printf '\\n[GNUPG:] SIG_CREATED \\n' >&2; printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n' ;;
esac
`;
    writeFileSync(signer, script, { mode: 0o755 });
    writeFileSync(
      config,
      `[log]
showSignature = true
diffMerges = off
[color]
ui = always
[i18n]
logOutputEncoding = UTF-16
[gpg]
program = ${JSON.stringify(signer)}
`,
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    // Native Windows cannot run that script.
    if (process.platform !== 'win32') {
      for (const [key, value] of [
        ['commit.gpgSign', 'true'],
        ['gpg.program', signer],
        ['user.signingKey', 'x'],
      ]) {
        g(['config', key, value], w.repo);
      }
    }
    // Only the merge itself has the file.
    commit('shared/a.md', OWN);
    g(['checkout', '-q', '-b', 'side', '@{u}'], w.repo);
    commit('shared/b.md', OWN);
    g(['checkout', '-q', 'main'], w.repo);
    g(['merge', '-q', '--no-ff', '--no-commit', 'side'], w.repo);
    commit(PRIVATE, OWN);
    await run();
    expect(unsent()).toBe('');
    expect(gitOut(['diff', '--cached', '--name-only', '-z'], w.repo).split('\0')).toEqual(
      expect.arrayContaining(['shared/a.md', 'shared/b.md', PRIVATE]),
    );
  });

  it('are taken back with their files staged when they have a private one', async () => {
    commit('shared/a.md', OWN);
    commit(PRIVATE, OWN);
    // Taking it out again leaves it in the history.
    g(['rm', '-q', '--', PRIVATE], w.repo);
    g(['commit', '-q', '-m', OWN], w.repo);
    await run(true);
    expect(unsent().split('\n')).toEqual([OWN, OWN, OWN]);
    await run();
    expect(unsent()).toBe('');
    expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('shared/a.md');
    expect(said).toEqual([]);
  });

  it('are taken back without a private one too, and a dry run only says so', async () => {
    commit('shared/a.md', OWN);
    commit('shared/b.md', OWN);
    const upstream = gitOut(['rev-parse', '@{u}'], w.repo);
    expect(await run(true)).toBe(upstream);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/would send .* to 2 files: shared\/a\.md, shared\/b\.md$/);
    expect(unsent().split('\n')).toEqual([OWN, OWN]);
    expect(await run()).toBeUndefined();
    expect(unsent()).toBe('');
    expect(gitOut(['diff', '--cached', '--name-only'], w.repo).split('\n')).toEqual([
      'shared/a.md',
      'shared/b.md',
    ]);
    expect(logged).toHaveLength(1);
    expect(await run(true)).toBeUndefined();
    commit('shared/a.md', OWN);
    for (const name of ['a.md', 'b.md']) rmSync(join(w.repo, 'shared', name));
    expect(await run(true)).toBe(upstream);
    expect(logged).toHaveLength(1);
  });

  it('stay when there is no upstream branch', async () => {
    commit(PRIVATE, OWN);
    g(['branch', '--unset-upstream'], w.repo);
    await run();
    expect(gitOut(['rev-list', '--count', 'origin/main..HEAD'], w.repo)).toBe('1');
  });

  it('are what a dry run checks along with the files on disk', async () => {
    commit('shared/a.md', OWN);
    commit('shared/b.md', OWN);
    rmSync(join(w.repo, 'shared', 'b.md'));
    // This one is in the upstream commit.
    rmSync(join(w.repo, 'path-map.json'));
    const { takenBackStatus } = await import('./unsent-commits.ts');
    expect(takenBackStatus(w.repo, '@{u}')).toBe('A  shared/a.md\0');
    expect(takenBackStatus(w.repo, undefined)).toBe('');
  });

  it('are in the list of a dry run, without the files it would take out', async () => {
    const [kept, taken] = ['shared/skills/s/a.md', 'shared/skills/s/late.md'];
    commit(kept, OWN);
    commit(taken, OWN);
    const { runDryRunPreview } = await import('./push/steps.ts');
    const none = { unmapped: 0, pushed: [], wouldPush: [] };
    const st: PushState = {
      dryRun: true,
      remap: { ...none, collisions: 0 },
      extras: { ...none, skipped: 0 },
      globalConfig: [],
    };
    const { readSynced } = await import('../sync/synced-state.ts');
    const synced = readSynced(w.repo);
    const opts = { selection: undefined, synced, withheld: undefined, linked: undefined };
    runDryRunPreview(st, null, w.repo, { ...opts, base: '@{u}', taken: new Set([taken]) });
    expect(st.globalConfig.map(({ path }) => path)).toEqual([kept]);
    runDryRunPreview(st, null, w.repo, { ...opts, base: '@{u}' });
    expect(st.globalConfig.map(({ path }) => path)).toEqual([kept, taken]);
  });

  describe('where git pushes to a fork', () => {
    const useFork = (): void => {
      const fork = join(tmp, 'fork.git');
      g(['clone', '-q', '--bare', w.origin, fork], tmp);
      g(['remote', 'add', 'fork', fork], w.repo);
      g(['config', 'branch.main.pushRemote', 'fork'], w.repo);
      g(['config', 'push.default', 'current'], w.repo);
    };

    it.each<[string, string, string | null, boolean, string]>([
      ['stay when it has them', 'shared/a.md', null, false, OWN],
      ['are taken back when their scan finds something', 'shared/a.md', 'a secret', false, ''],
      ['are taken back when they have a private one', PRIVATE, null, false, ''],
      ['stay in a dry run', 'shared/a.md', 'a secret', true, OWN],
    ])('%s', async (_what, path, leak, dryRun, left) => {
      vi.doMock('./push/gitleaks.unsent.ts', () => ({ unsentLeak: () => leak }));
      vi.resetModules();
      try {
        useFork();
        commit(path, OWN);
        g(['push', '-q'], w.repo);
        expect(await run(dryRun)).toBeUndefined();
      } finally {
        vi.doUnmock('./push/gitleaks.unsent.ts');
      }
      expect(unsent()).toBe(left);
    });

    it('are taken back when it does not have them', async () => {
      useFork();
      commit('shared/a.md', OWN);
      await run();
      expect(unsent()).toBe('');
    });

    it('stop the push when it does not answer', async () => {
      useFork();
      commit('shared/a.md', OWN);
      rmSync(join(tmp, 'fork.git'), { recursive: true });
      await expect(run()).rejects.toThrow('could not ask git where it pushes');
      expect(unsent()).toBe(OWN);
    });
  });

  it.each([
    [true, 'would send'],
    [false, 'sends'],
  ])('stay, with a warning, when someone else made one (dry run: %s)', async (dryRun, verb) => {
    commit(PRIVATE, OWN);
    commit('shared/a.md', 'my own commit');
    await run(dryRun);
    expect(unsent().split('\n')).toEqual(['my own commit', OWN]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`${verb} the text of 1 file that should stay private: ${PRIVATE}. `);
  });

  it('are taken back without undoing what another machine sent meanwhile', async () => {
    commit('shared/a.md', OWN);
    vi.doMock('./push/push-target.ts', () => ({
      isMissingWhereItPushes: () => {
        w.upstream({ 'shared/theirs.md': 'x\n' });
        g(['fetch', '-q'], w.repo);
        return true;
      },
    }));
    vi.resetModules();
    try {
      await run();
    } finally {
      vi.doUnmock('./push/push-target.ts');
    }
    expect(unsent()).toBe('');
    expect(gitOut(['diff', '--cached', '--name-status'], w.repo)).toBe('A\tshared/a.md');
  });

  it('stay without a word when someone else made one and none is private', async () => {
    commit('shared/b.md', 'by hand');
    await run();
    expect(unsent()).toBe('by hand');
    expect(said).toEqual([]);
  });
});
