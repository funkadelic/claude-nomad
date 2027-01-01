import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
async function refusal(isPulled = false): Promise<string> {
  const { assertPushTarget } = await import('./push-target.ts');
  try {
    assertPushTarget(w.repo, isPulled);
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
    const line = command.replace(/<address .+>/, () => w.origin);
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

  it('passes when the push would create the branch', async () => {
    const fork = useFork();
    config('push.default', 'current');
    g(['update-ref', '-d', 'refs/heads/main'], fork);
    expect(await refusal(true)).toBe('');
  });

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

  it('leaves a remote that does not answer to the pull, and stops after it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    config('push.default', 'current');
    g(['remote', 'set-url', 'origin', join(tmp, 'gone.git')], w.repo);
    expect(await refusal()).toBe('');
    expect(stderr.mock.calls.join('')).not.toContain('gone.git');
    const message = await refusal(true);
    expect(message).toContain('could not ask git where it pushes');
    // The user's push hook must not run for a question.
    expect(message).toMatch(/push --dry-run --no-verify$/);
    expect(stderr.mock.calls.join('')).toContain('gone.git');
  });

  it('says whether it asked the remote', async () => {
    const { assertPushTarget } = await import('./push-target.ts');
    expect(assertPushTarget(w.repo)).toBe(false);
    config('push.default', 'upstream');
    config('remote.origin.push', 'refs/heads/main:refs/heads/older');
    expect(assertPushTarget(w.repo)).toBe(true);
    // Asking again would stop, as the remote is gone.
    g(['remote', 'set-url', 'origin', join(tmp, 'gone.git')], w.repo);
    expect(assertPushTarget(w.repo, true, true)).toBe(true);
  });

  it('runs no push hook', async () => {
    config('push.default', 'current');
    writeFileSync(join(w.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho x > hook-ran\n', {
      mode: 0o755,
    });
    expect(await refusal()).toContain('but git pushes to `main`');
    expect(existsSync(join(w.repo, 'hook-ran'))).toBe(false);
  });
});

describe('assertPushTarget, elsewhere', () => {
  it('passes when only another branch has files from elsewhere', async () => {
    useFork();
    g(['checkout', '-q', '-b', 'side'], w.repo);
    commit('by hand', 'shared/skills/side.md');
    g(['push', '-q', 'fork', 'side'], w.repo);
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

  it('asks no remote when git can only push to the branch it pulls from', async () => {
    const { assertPushTarget } = await import('./push-target.ts');
    commit('by hand');
    expect(assertPushTarget(w.repo)).toBe(false);
    g(['remote', 'set-url', 'origin', join(tmp, 'gone.git')], w.repo);
    expect(assertPushTarget(w.repo, true)).toBe(false);
  });

  it('asks no remote without files from elsewhere', async () => {
    useFork();
    commit(OWN);
    g(['remote', 'set-url', 'fork', join(tmp, 'gone.git')], w.repo);
    expect(await refusal(true)).toBe('');
  });

  it('passes for another push address of the same repo', async () => {
    config('remote.origin.pushurl', join(w.origin, '..', 'origin.git') + '/');
    commit('by hand');
    expect(await refusal()).toBe('');
    g(['push', '-q'], w.repo);
    expect(await refusal()).toBe('');
    config('push.default', 'nothing');
    expect(await refusal()).toBe('');
  });

  it('stops for a repo that only pushurl names, with a command that fixes it', async () => {
    const fork = useFork();
    config('--unset', 'branch.main.pushRemote');
    config('remote.origin.pushurl', fork);
    config('--add', 'remote.origin.pushurl', w.origin);
    commit('by hand');
    expect(await refusal(), 'not sent yet').toBe('');
    g(['push', '-q', fork, 'main'], w.repo);
    const message = await refusal();
    expect(message).toContain('pulls from `origin`, but git pushes to another address');
    expect(message).toContain('can replace changes here that you did not send');
    runFix(message);
    expect(await refusal()).toBe('');
    expect(gitOut(['remote', 'get-url', '--push', 'origin'], w.repo)).toBe(w.origin);
  });

  it.each([
    ['pushurl', (): string => 'remote.origin.pushurl', (fork: string): string => fork],
    [
      'pushInsteadOf',
      (fork: string): string => `url.${fork}.pushInsteadOf`,
      (): string => w.origin,
    ],
  ])(
    'stops for a repo that %s names outside the sync repo, and says how to find it',
    async (_what, key, value) => {
      const fork = useFork();
      config('--unset', 'branch.main.pushRemote');
      commit('by hand');
      g(['push', '-q', fork, 'main'], w.repo);
      const extra = join(tmp, 'extra.cfg');
      config('-f', extra, key(fork), value(fork));
      config('include.path', extra);
      const message = await refusal();
      expect(message).toContain('remove it from the place it names');
      expect(message).not.toMatch(/--unset|--replace-all/);
      const args = ['config', '--show-origin', '--get-regexp', 'pushurl|pushinsteadof'];
      expect(message).toContain('config --show-origin --get-regexp "pushurl|pushinsteadof"');
      expect(gitOut(args, w.repo)).toContain('extra.cfg');
      config('-f', extra, '--unset', key(fork));
      expect(await refusal()).toBe('');
    },
  );

  it('passes for a remote whose name looks like an option', async () => {
    g(['remote', 'add', '--', '-x', w.origin], w.repo);
    config('branch.main.remote', '-x');
    g(['fetch', '-q', '--', '-x'], w.repo);
    commit('by hand');
    expect(await refusal()).toBe('');
  });

  it('stops after the pull when one of two push addresses does not answer', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    config('remote.origin.pushurl', w.origin);
    config('--add', 'remote.origin.pushurl', join(tmp, 'gone.git'));
    commit('by hand');
    expect(await refusal()).toBe('');
    expect(await refusal(true)).toContain('could not ask git where it pushes');
  });

  it('names the remote that is set, although another one is pulled from the same address', async () => {
    const fork = useFork();
    g(['remote', 'set-url', 'fork', w.origin], w.repo);
    config('remote.fork.pushurl', fork);
    // After `origin`, as git lists the remotes by name.
    g(['remote', 'rename', 'fork', 'second'], w.repo);
    commit('by hand');
    g(['push', '-q'], w.repo);
    expect(await refusal()).toContain('but git pushes to `main` of `second`');
  });

  it('is silent before the pull when only the push fails, and stops after it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    useFork();
    config('remote.fork.receivepack', 'no-such-command');
    commit('by hand');
    expect(await refusal()).toBe('');
    expect(stderr.mock.calls.join('')).not.toContain('no-such-command');
    expect(await refusal(true)).toContain('could not ask git where it pushes');
    expect(stderr.mock.calls.join('')).toContain('no-such-command');
  });

  it('stops for a commit on the fork that this repo does not know', async () => {
    const fork = useFork();
    config('remote.fork.push', '+refs/heads/main');
    g(['remote', 'set-url', '--push', 'origin', fork], w.other);
    w.upstream({ 'shared/skills/theirs.md': 'theirs\n' });
    commit('by hand');
    expect(await refusal()).toContain('but git pushes to `main` of `fork`');
  });

  it('knows its own pushes by a host name that is not ASCII, whatever git prints', async () => {
    vi.stubEnv('NOMAD_HOST', 'm\u00e4c');
    config('i18n.logOutputEncoding', 'ISO-8859-1');
    useFork();
    commit('chore: sync from m\u00e4c');
    g(['push', '-q'], w.repo);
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
  });

  it('does not count shared files where ~/.claude has links to them', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    useFork();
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
      expect(message).toContain('set NOMAD_HOST back');
      expect(message).toContain('no longer gets what the others send to `main` of `origin`');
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

describe('lastArrived', () => {
  const id = (ref: string): string => gitOut(['rev-parse', ref], w.repo);
  const last = async (): Promise<string | undefined> => {
    const { lastArrived } = await import('./push-target.ts');
    const upstream = gitOut(['rev-parse', '--symbolic-full-name', '@{u}'], w.repo);
    return lastArrived(w.repo, upstream, id('@{u}'));
  };
  const hasAll = async (): Promise<boolean> =>
    (await import('./push-target.ts')).hasArrivedElsewhere(w.repo);

  it('asks no remote when git can only push to the branch it pulls from', async () => {
    commit(OWN);
    rmSync(w.origin, { recursive: true });
    expect(await last()).toBe(id('@{u}'));
    expect(await hasAll()).toBe(false);
    g(['branch', '-q', '--unset-upstream'], w.repo);
    expect(await hasAll()).toBe(false);
  });

  it('is what a fork has, which can be all, a part, or nothing yet', async () => {
    const fork = useFork();
    config('push.default', 'current');
    commit(OWN);
    const first = id('HEAD');
    expect([await last(), await hasAll()]).toEqual([id('@{u}'), false]);
    g(['push', '-q'], w.repo);
    expect([await last(), await hasAll()]).toEqual([undefined, true]);
    commit(OWN, 'shared/skills/y.md');
    expect([await last(), await hasAll()]).toEqual([first, false]);
    g(['update-ref', '-d', 'refs/heads/main'], fork);
    expect([await last(), await hasAll()]).toEqual([id('@{u}'), false]);
    config('push.default', 'nothing');
    expect(await hasAll()).toBe(false);
  });

  it('is what upstream has when a fork is behind that', async () => {
    useFork();
    config('push.default', 'current');
    w.upstream({ 'shared/skills/theirs.md': 'theirs\n' });
    w.rebase();
    commit(OWN);
    expect(await last()).toBe(id('@{u}'));
  });

  it('is unknown when a forced push would replace a commit there', async () => {
    useFork();
    config('remote.fork.push', '+refs/heads/main:refs/heads/main');
    commit(OWN);
    g(['push', '-q'], w.repo);
    g(['reset', '-q', '--hard', 'HEAD~1'], w.repo);
    commit(OWN, 'shared/skills/y.md');
    expect([await last(), await hasAll()]).toEqual([undefined, false]);
  });

  it('is unknown when two places have different ones, or none gets this branch', async () => {
    commit(OWN);
    const [one, two] = ['one.git', 'two.git'].map((name) => join(tmp, name));
    for (const dir of [one, two]) {
      g(['clone', '-q', '--bare', w.origin, dir], tmp);
      config('--add', 'remote.origin.pushurl', dir);
    }
    expect(await last()).toBe(id('@{u}'));
    // Not the first one, as the answer must not depend on the order. Fetched, as a push to the address
    // of a remote also moves its tracking branch in newer git versions.
    g(['fetch', '-q', w.repo, 'main:main'], two);
    expect([await last(), await hasAll()]).toEqual([undefined, false]);
    config('--unset-all', 'remote.origin.pushurl');
    config('remote.origin.push', 'refs/tags/*:refs/tags/*');
    expect([await last(), await hasAll()]).toEqual([undefined, false]);
  });

  it('is unknown when the other place would refuse the commits', async () => {
    const fork = useFork();
    config('push.default', 'current');
    const clone = join(tmp, 'clone');
    g(['clone', '-q', fork, clone], tmp);
    g(
      [
        '-c',
        'user.name=x',
        '-c',
        'user.email=x@x.invalid',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'x',
      ],
      clone,
    );
    g(['push', '-q'], clone);
    commit(OWN);
    expect([await last(), await hasAll()]).toEqual([undefined, false]);
  });
});
