import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as utils from '../core/utils.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

import type { PushState } from './push/sections.ts';
import type { TakenBack, takeBackUnsent } from './unsent-commits.ts';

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
const run = async (
  dryRun = false,
  synced: Parameters<typeof takeBackUnsent>[3] = { spare: new Set() },
): Promise<TakenBack | undefined> => {
  const { takeBackUnsent } = await import('./unsent-commits.ts');
  return takeBackUnsent(w.repo, (path) => path === PRIVATE, dryRun, synced);
};
/** What a dry run says about the files, once `taken` are out. */
const named = async (back: TakenBack | undefined, taken: string[] = []): Promise<string[]> => {
  logged.length = 0;
  (await import('./unsent-commits.ts')).reportTakenBack(w.repo, back, new Set(taken));
  return logged;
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
    const back = await run(true);
    expect(back?.base).toBe(upstream);
    // Changed by hand since, so not a change of these commits.
    applyFiles(w.repo, { 'path-map.json': '{ "projects": {} }' });
    expect(await named(back)).toEqual([
      expect.stringMatching(/would send .* to 2 files: shared\/a\.md, shared\/b\.md$/),
    ]);
    expect(await named(back, ['shared/a.md'])).toEqual([
      expect.stringMatching(/ to 1 file: shared\/b\.md$/),
    ]);
    g(['checkout', '-q', '--', 'path-map.json'], w.repo);
    expect(unsent().split('\n')).toEqual([OWN, OWN]);
    expect(await run()).toBeUndefined();
    expect(unsent()).toBe('');
    expect(gitOut(['diff', '--cached', '--name-only'], w.repo).split('\n')).toEqual([
      'shared/a.md',
      'shared/b.md',
    ]);
    expect(await named(await run(true))).toEqual([]);
    commit('shared/a.md', OWN);
    for (const name of ['a.md', 'b.md']) rmSync(join(w.repo, 'shared', name));
    expect(await named(await run(true))).toEqual([]);
  });

  it('stay when there is no upstream branch', async () => {
    commit(PRIVATE, OWN);
    g(['branch', '--unset-upstream'], w.repo);
    await run();
    expect(gitOut(['rev-list', '--count', 'origin/main..HEAD'], w.repo)).toBe('1');
  });

  it.each(['status', 'rev-parse'])(
    'stop every step when git %s fails for the branch',
    async (cmd) => {
      commit('shared/a.md', OWN);
      const waiting = gitOut(['rev-parse', 'HEAD'], w.repo);
      const { readSynced } = await import('../sync/synced-state.ts');
      const state = readSynced(w.repo);
      vi.resetModules();
      vi.doMock('../core/utils.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof utils>();
        const gitCaptureRaw: typeof utils.gitCaptureRaw = (args, ...rest) => {
          const isAsked =
            args[0] === cmd && /^--(branch|symbolic-full-name)$/m.test(args.join('\n'));
          if (isAsked) throw new Error('git failed');
          return actual.gitCaptureRaw(args, ...rest);
        };
        return { ...actual, gitCaptureRaw };
      });
      try {
        const { mergedSince } = await import('./taken-back.ts');
        const { ownWaiting } = await import('./unsent-commits.ts');
        const { staleCopies } = await import('../sync/remap.own.ts');
        const failed = 'could not read what the other machines synced';
        await expect(run()).rejects.toThrow(failed);
        expect(() => mergedSince(w.repo, state, waiting)).toThrow(failed);
        expect(() => ownWaiting(w.repo)).toThrow(failed);
        const projects = join(w.repo, 'shared', 'projects');
        expect(() =>
          staleCopies(w.repo, projects, new Map([[w.proj, 'p']]), {}, (abs) => abs),
        ).toThrow(failed);
      } finally {
        vi.doUnmock('../core/utils.ts');
      }
      expect(gitOut(['rev-parse', 'HEAD'], w.repo)).toBe(waiting);
    },
  );

  it('are none before the first commit here', async () => {
    const { ownWaiting } = await import('./unsent-commits.ts');
    commit('shared/a.md', OWN);
    expect(ownWaiting(w.repo)?.paths).toEqual(['shared/a.md']);
    g(['update-ref', '-d', 'HEAD'], w.repo);
    expect(ownWaiting(w.repo)).toBeUndefined();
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

  it('do not leave their files staged as if the user had done so', async () => {
    commit('shared/a.md', OWN);
    await run();
    const { saveByHand } = await import('./save-staged.ts');
    expect(saveByHand(w.repo, ['shared/a.md'], new Set())).toEqual([]);
  });

  it('are partly undone when files are as before here again, or gone', async () => {
    const [skill, memory] = ['shared/skills/s', 'shared/projects/p/memory'];
    const skills = join(w.home, '.claude', 'skills', 's');
    const { encodePath } = await import('../core/utils.json.ts');
    const session = join(w.home, '.claude', 'projects', encodePath(w.proj), 'memory');
    const [same, other, fresh] = ['same.md', 'other.md', 'new.md'];
    // Deleted here, which goes out, and new and still here.
    const [gone, kept] = [`${skill}/gone.md`, `${skill}/kept.md`];
    applyFiles(w.repo, {
      [`${skill}/${same}`]: '1\n',
      [`${skill}/${other}`]: '1\n',
      [gone]: '1\n',
    });
    w.commit();
    g(['push', '-q'], w.repo);
    applyFiles(w.repo, {
      [`${skill}/${same}`]: '2\n',
      [`${skill}/${other}`]: '2\n',
      [`${skill}/${fresh}`]: '2\n',
      [`${memory}/${fresh}`]: '2\n',
      [gone]: '2\n',
      [kept]: '2\n',
    });
    commit('shared/skills/gsd-x/SKILL.md', OWN);
    applyFiles(skills, { [same]: '1\n', [other]: '3\n', 'kept.md': '2\n' });
    applyFiles(join(w.home, '.claude', 'skills', 'gsd-x'), { 'SKILL.md': 'x\n' });
    applyFiles(session, { 'n.md': '1\n' });
    const undone = async (synced?: Parameters<typeof run>[1]): Promise<string[]> =>
      [...(await run(true, synced))!.undone].sort();
    const out = ['shared/skills/gsd-x/SKILL.md', `${skill}/${fresh}`];
    expect(await undone()).toEqual([...out, `${skill}/${same}`]);
    // Also what push leaves alone for another reason, but not what the rebase merged.
    const spare = new Set([join(skills, other), join(skills, 'kept.md')]);
    const merged = new Set([kept, `${skill}/${same}`]);
    expect(await undone({ spare, merged })).toEqual([...out, `${skill}/${other}`]);
    // Something else than a file is not taken for undone.
    for (const name of [same, 'kept.md']) {
      rmSync(join(skills, name));
      mkdirSync(join(skills, name));
    }
    expect(await undone()).toEqual(out);
  });

  it('are named before a pull that no push follows, once each time they wait', async () => {
    const warnBeforePull = async (opts: {
      isAlone?: boolean;
      dryRun?: boolean;
    }): Promise<string> => {
      said.length = 0;
      (await import('./unsent-commits.ts')).warnBeforePull(w.repo, opts);
      return said.join('\n');
    };
    expect(await warnBeforePull({ isAlone: true })).toBe('');
    commit('shared/a.md', OWN);
    expect(await warnBeforePull({})).toBe('');
    expect(await warnBeforePull({ isAlone: true })).toMatch(
      /an earlier push did not go out: shared\/a\.md\. This pull can put/,
    );
    expect(await warnBeforePull({ isAlone: true, dryRun: true })).toContain('This pull could put');
    commit('shared/b.md', 'by hand');
    expect(await warnBeforePull({ isAlone: true })).toBe('');
    g(['branch', '-q', '--unset-upstream'], w.repo);
    expect(await warnBeforePull({ isAlone: true })).toBe('');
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

    it('are taken back as far as it does not have them', async () => {
      useFork();
      commit('shared/a.md', OWN);
      g(['push', '-q'], w.repo);
      commit('shared/b.md', OWN);
      await run();
      expect(unsent()).toBe(OWN);
      expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('shared/b.md');
      const { ownWaiting, warnBeforePull } = await import('./unsent-commits.ts');
      expect(ownWaiting(w.repo)).toBeUndefined();
      warnBeforePull(w.repo, { isAlone: true });
      expect(said).toEqual([]);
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
      const { ownWaiting } = await import('./unsent-commits.ts');
      const sent = gitOut(['rev-parse', '@{u}'], w.repo);
      expect(ownWaiting(w.repo, true)).toEqual({ base: sent, paths: ['shared/a.md'] });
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
    // Before nomad looks, and again while it does.
    w.upstream({ 'shared/theirs.md': 'x\n' });
    g(['fetch', '-q'], w.repo);
    vi.doMock('./push/push-target.ts', () => ({
      lastArrived: (_repo: string, _upstream: string, sent: string) => {
        w.upstream({ 'shared/theirs-2.md': 'x\n' });
        g(['fetch', '-q'], w.repo);
        return sent;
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
