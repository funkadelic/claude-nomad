import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';

const OWN = 'chore: sync from test-host';

let tmp: string;
let w: SyncedWorld;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-push-target-'));
  w = makeSyncedWorld(tmp);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const config = (...args: string[]): void => g(['config', ...args], w.repo);

/** What the check says when it refuses, else an empty string. */
async function refusal(): Promise<string> {
  const { assertPushTarget } = await import('./push-target.ts');
  try {
    assertPushTarget(w.repo);
  } catch (err) {
    return (err as Error).message;
  }
  return '';
}

/** Commit a change to `file` in the sync repo. */
function commit(message: string, file = 'shared/skills/x.md'): void {
  applyFiles(w.repo, { [file]: `${message}\n` });
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '--allow-empty-message', '-m', message], w.repo);
}

/** Run the commands in `message` that change something, without a shell. */
function runFix(message: string): void {
  for (const [, command] of message.matchAll(/^ {2}git (.+)$/gm)) {
    if (command.includes('get-url')) continue;
    const line = command.replace('<address your pushes go to>', w.origin);
    g(
      [...line.matchAll(/"([^"]*)"|\S+/g)].map(([word, quoted]) => quoted ?? word),
      w.repo,
    );
  }
}

/** Another machine's file is on `main`, and the branch follows `older`, which lacks it. */
function followOlder(): void {
  g(['branch', 'older', 'main'], w.origin);
  w.upstream({ 'shared/skills/theirs.md': 'theirs\n' });
  w.rebase();
  g(['fetch', '-q'], w.repo);
  g(['branch', '-q', '--set-upstream-to=origin/older'], w.repo);
}

/** Push to a new repo `fork`, and pull from origin as before. */
function useFork(): string {
  const fork = join(tmp, 'fork.git');
  g(['clone', '-q', '--bare', w.origin, fork], tmp);
  g(['remote', 'add', 'fork', fork], w.repo);
  config('branch.main.pushRemote', 'fork');
  return fork;
}

describe('assertPushTarget, with an older branch as upstream', () => {
  beforeEach(followOlder);

  it.each<[string, () => void]>([
    ['push.default current', () => config('push.default', 'current')],
    ['push.default matching', () => config('push.default', 'matching')],
    ['a push setting', () => config('remote.origin.push', 'refs/heads/main:refs/heads/main')],
    ['HEAD as push setting', () => config('remote.origin.push', 'HEAD')],
    ['a forced push setting', () => config('remote.origin.push', '+refs/heads/main')],
    [
      'commits to send on top',
      () => {
        config('push.default', 'current');
        commit(OWN);
      },
    ],
    [
      'a forced push setting that replaces a commit',
      () => {
        config('remote.origin.push', '+refs/heads/main');
        commit(OWN);
        g(['push', '-q'], w.repo);
        g(['reset', '-q', '--hard', 'HEAD~1'], w.repo);
        commit(OWN, 'shared/skills/y.md');
      },
    ],
    [
      'another branch that git refuses',
      () => {
        g(['push', '-q', 'origin', 'HEAD:refs/heads/ahead'], w.repo);
        g(['branch', 'ahead', 'origin/older'], w.repo);
        config('push.default', 'matching');
      },
    ],
  ])('stops for %s, with commands that fix it', async (_what, setUp) => {
    setUp();
    const message = await refusal();
    expect(message).toContain(
      'pulls from `older` of `origin`, but git pushes to `main` of `origin`',
    );
    runFix(message);
    expect(await refusal()).toBe('');
    expect(gitOut(['rev-parse', '--abbrev-ref', '@{u}'], w.repo)).toBe('origin/main');
  });

  it('knows the remote of a push address, and never prints the address', async () => {
    config('push.default', 'current');
    config('branch.main.pushRemote', w.origin);
    expect(await refusal()).toContain('but git pushes to `main` of `origin`');

    const address = 'https://bob:s3cr3t@example.invalid/o.git';
    config(`url.${w.origin}/.insteadOf`, address);
    config('branch.main.pushRemote', address);
    const message = await refusal();
    expect(message).toContain('but git pushes to `main` of another address');
    expect(message).not.toMatch(/s3cr3t|example\.invalid/);
    runFix(message);
    g(['pull', '-q', '--rebase'], w.repo);
    expect(await refusal()).toBe('');
    expect(gitOut(['rev-parse', '--abbrev-ref', '@{u}'], w.repo)).toBe('pushes/main');
  });

  it.each(['simple', 'upstream', 'nothing'])(
    'passes with push.default %s, which never sends to the other branch',
    async (value) => {
      config('push.default', value);
      expect(await refusal()).toBe('');
    },
  );

  it('passes while git refuses the push, as it lacks commits', async () => {
    config('push.default', 'current');
    w.upstream({ 'shared/skills/later.md': 'later\n' });
    expect(await refusal()).toBe('');
  });

  it('passes when both branches are at the same commit', async () => {
    config('push.default', 'current');
    g(['branch', '-f', 'older', 'main'], w.origin);
    expect(await refusal()).toBe('');
  });

  it('leaves a remote that does not answer to the pull', async () => {
    config('push.default', 'current');
    g(['remote', 'set-url', 'origin', join(tmp, 'gone.git')], w.repo);
    expect(await refusal()).toBe('');
  });
});

describe('assertPushTarget, elsewhere', () => {
  it('passes when only another branch has files from elsewhere', async () => {
    g(['checkout', '-q', '-b', 'side'], w.repo);
    commit('by hand', 'shared/skills/side.md');
    g(['push', '-q', 'origin', 'side'], w.repo);
    g(['checkout', '-q', 'main'], w.repo);
    config('push.default', 'matching');
    commit('by hand');
    expect(await refusal()).toBe('');
  });

  it('passes for commits that were not sent yet, or that git did not know were sent', async () => {
    commit('by hand');
    expect(await refusal()).toBe('');
    g(['push', '-q', w.origin, 'main'], w.repo);
    expect(await refusal()).toBe('');
  });

  it('passes for a push address of its own, as no other branch is involved', async () => {
    const fork = useFork();
    config('--unset', 'branch.main.pushRemote');
    config('remote.origin.pushurl', fork);
    commit('by hand');
    g(['push', '-q', fork, 'main'], w.repo);
    expect(await refusal()).toBe('');
  });

  it('passes for a fork only this machine sends to', async () => {
    useFork();
    expect(await refusal()).toBe('');
    commit('by hand');
    expect(await refusal(), 'not sent yet').toBe('');
    g(['reset', '-q', '--hard', 'HEAD~1'], w.repo);
    commit(OWN);
    g(['push', '-q'], w.repo);
    expect(await refusal()).toBe('');
    // Not compared, as the file in ~/.claude is a link to this one.
    commit('by hand', 'shared/CLAUDE.md');
    g(['push', '-q'], w.repo);
    expect(await refusal()).toBe('');
  });

  it.each(['by hand', ''])(
    'stops for a fork with a commit from elsewhere, subject "%s"',
    async (subject) => {
      useFork();
      commit(subject);
      g(['push', '-q'], w.repo);
      const message = await refusal();
      expect(message).toContain('from `main` of `origin`, but git pushes to `main` of `fork`');
      runFix(message);
      expect(await refusal()).toBe('');
    },
  );

  it('also counts shared files on native Windows, where they are copies', async () => {
    useFork();
    commit('by hand', 'shared/settings.base.json');
    g(['push', '-q'], w.repo);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(await refusal()).toBe('');
    commit('by hand', 'shared/CLAUDE.md');
    g(['push', '-q'], w.repo);
    expect(await refusal()).toContain('but git pushes to `main` of `fork`');
  });

  it('leaves a branch that follows one on this machine to the check before it', async () => {
    g(['branch', 'base'], w.repo);
    commit('by hand');
    g(['push', '-q'], w.repo);
    g(['branch', '-q', '--set-upstream-to=base'], w.repo);
    config('remote.pushDefault', 'origin');
    config('push.default', 'current');
    expect(await refusal()).toBe('');
  });
});
