import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpawnSyncFn } from '../../core/spawn-sync.ts';

// ---------------------------------------------------------------------------
// Fake subprocess runner helpers
// ---------------------------------------------------------------------------

type RunOpts = {
  /** Remote URL returned by `git remote get-url origin`; throws when undefined. */
  remote?: string;
  /** Outcome for `gh auth status`. */
  auth?: 'ok' | 'not-installed' | 'not-authed' | 'probe-error';
  /** Outcome for `gh repo create` (`exists` simulates a name-already-taken failure). */
  repoCreate?: 'ok' | 'throw' | 'exists';
  /** Privacy `gh repo view` reports for an existing repo; `throw` fails the lookup. */
  existing?: 'private' | 'public' | 'throw';
  /** Owner string returned by `gh api user --jq .login`. */
  owner?: string;
  /** Outcome for `git init`. */
  gitInit?: 'ok' | 'throw';
  /** Outcome for `git remote add`. */
  remoteAdd?: 'ok' | 'throw';
};

/** Dispatch `git` commands from opts. */
function dispatchGit(opts: RunOpts, argv: string[]): Buffer {
  if (argv[0] === 'remote' && argv[1] === 'get-url') {
    if (opts.remote === undefined) {
      throw Object.assign(new Error('no origin'), { code: 128 });
    }
    return Buffer.from(opts.remote + '\n');
  }
  if (argv[0] === 'init') {
    if (opts.gitInit === 'throw') throw new Error('git init failed');
    return Buffer.from('');
  }
  if (argv[0] === 'remote' && argv[1] === 'add') {
    if (opts.remoteAdd === 'throw') throw new Error('remote add failed');
    return Buffer.from('');
  }
  throw new Error(`Unexpected git argv: ${argv.join(' ')}`);
}

/** Dispatch `gh auth status` from opts. */
function dispatchGhAuth(opts: RunOpts): Buffer {
  const a = opts.auth ?? 'ok';
  if (a === 'not-installed') {
    throw Object.assign(new Error('gh not found'), { code: 'ENOENT' });
  }
  if (a === 'not-authed') {
    throw Object.assign(new Error('not authed'), { status: 1, signal: null });
  }
  if (a === 'probe-error') {
    throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', status: null });
  }
  return Buffer.from('');
}

/** Dispatch `gh` commands from opts. */
function dispatchGh(opts: RunOpts, argv: string[]): Buffer {
  if (argv[0] === 'auth') return dispatchGhAuth(opts);
  if (argv[0] === 'repo' && argv[1] === 'create') {
    if (opts.repoCreate === 'throw') throw new Error('repo create failed');
    if (opts.repoCreate === 'exists') {
      throw Object.assign(new Error('Command failed'), {
        stderr: Buffer.from('GraphQL: Name already exists on this account (createRepository)'),
      });
    }
    return Buffer.from('');
  }
  if (argv[0] === 'repo' && argv[1] === 'view') {
    if (opts.existing === 'throw') throw new Error('api error');
    return Buffer.from(JSON.stringify({ isPrivate: opts.existing === 'private' }));
  }
  if (argv[0] === 'api' && argv[1] === 'user') {
    return Buffer.from((opts.owner ?? 'test-owner') + '\n');
  }
  throw new Error(`Unexpected gh argv: ${argv.join(' ')}`);
}

/** Build a SpawnSyncFn that dispatches on (bin, args) from the opts above. */
function makeRun(opts: RunOpts): SpawnSyncFn {
  return (bin, args) => {
    const argv = Array.from(args);
    if (bin === 'git') return dispatchGit(opts, argv);
    if (bin === 'gh') return dispatchGh(opts, argv);
    throw new Error(`Unexpected subprocess: ${bin} ${argv.join(' ')}`);
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ensureOriginRepo', () => {
  let originalHome: string | undefined;
  let originalNomadRepo: string | undefined;
  let testHome: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalNomadRepo = process.env.NOMAD_REPO;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-onboard-'));
    process.env.HOME = testHome;
    // Point REPO_HOME at a fresh temp dir so the module reads it correctly.
    delete process.env.NOMAD_REPO;
    // Create the repo dir so git remote add has a cwd to work with.
    mkdirSync(join(testHome, 'claude-nomad', '.git'), { recursive: true });
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    rmSync(testHome, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Idempotency: existing origin
  // -------------------------------------------------------------------------

  it('checks privacy and runs nothing else when origin already exists', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const calls: string[] = [];
    const run: SpawnSyncFn = (bin, args) => {
      const argv = Array.from(args);
      calls.push(`${bin} ${argv.join(' ')}`);
      if (bin === 'git' && argv[0] === 'remote') {
        return Buffer.from('git@github.com:owner/repo.git\n');
      }
      if (bin === 'gh' && argv[1] === 'view') return Buffer.from('{"isPrivate":true}');
      throw new Error(`Unexpected call: ${bin} ${argv.join(' ')}`);
    };
    ensureOriginRepo('my-repo', run);
    expect(calls).toEqual([
      'git remote get-url --push --all origin',
      'gh repo view github.com/owner/repo --json isPrivate',
    ]);
  });

  it("lists every push address, with the user's insteadOf rules applied (real git)", async () => {
    const repo = join(testHome, 'claude-nomad');
    const { originPushUrls } = await import('./gh-onboard.ts');
    const git = (...args: string[]): void => {
      execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    };
    git('init');
    expect(originPushUrls(repo, execFileSync)).toEqual([]);
    git('config', 'url.https://github.com/.insteadOf', 'gh:');
    git('remote', 'add', 'origin', 'gh:me/one.git');
    git('remote', 'set-url', '--add', 'origin', 'git@host:me/two.git');
    expect(originPushUrls(repo, execFileSync)).toEqual([
      'https://github.com/me/one.git',
      'git@host:me/two.git',
    ]);
    git('config', 'remote.origin.pushurl', 'gh:me/mirror.git');
    expect(originPushUrls(repo, execFileSync)).toEqual(['https://github.com/me/mirror.git']);
  });

  it('follows the remote a bare git push uses, in the order git does (real git)', async () => {
    const repo = join(testHome, 'claude-nomad');
    const { pushUrls } = await import('./gh-onboard.ts');
    const git = (...args: string[]): void => {
      execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    };
    const urls = (): string[] => pushUrls(repo, execFileSync);
    rmSync(join(repo, '.git'), { recursive: true });
    expect(urls()).toEqual([]);
    git('init', '-b', 'main');
    for (const name of ['origin', 'upstream', 'backup', 'mine']) {
      git('remote', 'add', name, `git@github.com:me/${name}.git`);
    }
    expect(urls()).toEqual(['git@github.com:me/origin.git']);
    git('config', 'branch.main.remote', 'upstream');
    expect(urls()).toEqual(['git@github.com:me/upstream.git']);
    git('config', 'remote.pushDefault', 'backup');
    expect(urls()).toEqual(['git@github.com:me/backup.git']);
    git('config', 'branch.main.pushRemote', 'mine');
    expect(urls()).toEqual(['git@github.com:me/mine.git']);
    git('config', 'url.https://github.com/.insteadOf', 'gh:');
    git('config', 'branch.main.pushRemote', 'gh:me/direct.git');
    expect(urls()).toEqual(['https://github.com/me/direct.git']);
    git('config', 'url.git@github.com:.pushInsteadOf', 'push:');
    git('config', '--add', 'url.git@github.com:me/.pushInsteadOf', 'push:mine/');
    git('config', 'branch.main.pushRemote', 'push:mine/pub.git');
    expect(urls()).toEqual(['git@github.com:me/pub.git']);
    // On a tie git takes the base address that config names first, even if its rule comes later.
    const tie = `[url "git@github.com:me/"]
  pushInsteadOf = other:
[url "git@github.com:you/"]
  pushInsteadOf = tie:
[url "git@github.com:me/"]
  pushInsteadOf = tie:
`;
    appendFileSync(join(repo, '.git', 'config'), tie);
    git('config', 'branch.main.pushRemote', 'tie:pub.git');
    expect(urls()).toEqual(['git@github.com:me/pub.git']);
    git('config', 'branch.main.pushRemote', 'gh:me/direct.git');
    // A tag named like the branch makes the short ref name `heads/main`.
    git('-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '--allow-empty', '-m', 'x');
    git('tag', 'main');
    expect(urls()).toEqual(['https://github.com/me/direct.git']);
  });

  it('splits one timeout, so a slow lookup cannot stop a later repo being asked', async () => {
    const { remotePrivacy } = await import('./gh-onboard.ts');
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const run: SpawnSyncFn = (_bin, args, opts) => {
      if (args[2] === 'github.com/me/public') return Buffer.from('{"isPrivate":false}');
      now += opts?.timeout ?? 0;
      throw new Error('timed out');
    };
    const remotes = ['a', 'b', 'public'].map((r) => `git@github.com:me/${r}.git`);
    expect(remotePrivacy(remotes, run).map((r) => r.isPrivate)).toEqual([null, null, false]);
    expect(now).toBeLessThan(5_000);
  });

  it('counts a repo as not checked when no time is left', async () => {
    const { remotePrivacy } = await import('./gh-onboard.ts');
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const run = vi.fn<SpawnSyncFn>(() => {
      now += 6_000;
      return Buffer.from('{"isPrivate":true}');
    });
    const remotes = ['a', 'b'].map((r) => `git@github.com:me/${r}.git`);
    expect(remotePrivacy(remotes, run).map((r) => r.isPrivate)).toEqual([true, null]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('counts gh output without the flag as not checked, not as public', async () => {
    const { remotePrivacy } = await import('./gh-onboard.ts');
    const run: SpawnSyncFn = () => Buffer.from('{}');
    expect(remotePrivacy(['git@github.com:me/a.git'], run)).toEqual([
      { name: 'me/a', isPrivate: null },
    ]);
  });

  it('names each address it could not check once', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { checkPrivate } = await import('./gh-onboard.ts');
    const run = makeRun({ existing: 'throw' });
    checkPrivate(['git@github.com:a/b.git', 'git@x:c/d.git', 'git@y:e/f.git'], run);
    expect(errSpy.mock.calls.flat().join('\n')).toContain(
      'could not check that a/b and your sync repo is private',
    );
  });

  it('creates the repo on github.com whatever GH_HOST says', async () => {
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const inner = makeRun({ auth: 'ok', owner: 'me' });
    const hosts: unknown[] = [];
    const run: SpawnSyncFn = (bin, args, opts) => {
      if (bin === 'gh') hosts.push(opts?.env?.GH_HOST);
      return inner(bin, args, opts);
    };
    ensureOriginRepo('my-config', run);
    vi.unstubAllEnvs();
    expect(hosts).toEqual(['github.com', 'github.com', 'github.com']);
  });

  it('ignores the origin of a repo that encloses the target', async () => {
    rmSync(join(testHome, 'claude-nomad', '.git'), { recursive: true });
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const calls: string[] = [];
    const inner = makeRun({ remote: 'git@github.com:me/dotfiles.git', auth: 'ok', owner: 'me' });
    const run: SpawnSyncFn = (bin, args) => {
      calls.push(`${bin} ${Array.from(args).join(' ')}`);
      return inner(bin, args);
    };
    ensureOriginRepo('my-config', run);
    expect(calls.some((c) => c.includes('get-url'))).toBe(false);
    expect(calls).toContain('git remote add origin git@github.com:me/my-config.git');
  });

  // -------------------------------------------------------------------------
  // Full create flow
  // -------------------------------------------------------------------------

  it('creates a private repo, resolves owner, and wires origin when no origin exists', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const calls: { bin: string; argv: string[] }[] = [];
    const run: SpawnSyncFn = (bin, args) => {
      const argv = Array.from(args);
      calls.push({ bin, argv });
      if (bin === 'git' && argv[1] === 'get-url') {
        throw Object.assign(new Error('no origin'), { code: 128 });
      }
      if (bin === 'gh' && argv[0] === 'auth') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'repo') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'api') return Buffer.from('octocat\n');
      if (bin === 'git' && argv[0] === 'init') return Buffer.from('');
      if (bin === 'git' && argv[1] === 'add') return Buffer.from('');
      throw new Error(`Unexpected: ${bin} ${argv.join(' ')}`);
    };
    ensureOriginRepo('my-config', run);
    const bins = calls.map((c) => c.bin);
    expect(bins).toContain('gh');
    expect(bins).toContain('git');
    // gh repo create called with --private
    const repoCreate = calls.find((c) => c.bin === 'gh' && c.argv.includes('create'));
    expect(repoCreate?.argv).toContain('--private');
    expect(repoCreate?.argv).toContain('my-config');
    // REPO_HOME is git-init'd before the remote is added: without this
    // `git remote add` would fail on a brand-new directory.
    const initIdx = calls.findIndex((c) => c.bin === 'git' && c.argv[0] === 'init');
    const addIdx = calls.findIndex((c) => c.bin === 'git' && c.argv[1] === 'add');
    expect(initIdx).toBeGreaterThanOrEqual(0);
    expect(initIdx).toBeLessThan(addIdx);
    // git remote add uses the resolved owner
    const remoteAdd = calls.find((c) => c.bin === 'git' && c.argv[1] === 'add');
    expect(remoteAdd?.argv[3]).toBe('git@github.com:octocat/my-config.git');
  });

  // -------------------------------------------------------------------------
  // gh-not-installed: FATAL
  // -------------------------------------------------------------------------

  it('throws NomadFatal with install hint when gh is not installed', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'not-installed' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('https://cli.github.com');
      expect((err as Error).message).toContain('--remote <url>');
    }
  });

  // -------------------------------------------------------------------------
  // gh-not-authed: FATAL
  // -------------------------------------------------------------------------

  it('throws NomadFatal with auth hint when gh is not authenticated', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'not-authed' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('gh auth login --hostname github.com');
    }
  });

  // -------------------------------------------------------------------------
  // gh-probe-error: FATAL with a network-oriented message, NOT the misleading
  // "run gh auth login" hint (an authed user on a slow network would be told to
  // re-authenticate). Mirrors the #124 probe-error distinction.
  // -------------------------------------------------------------------------

  it('throws NomadFatal with a network hint (not auth) on gh-probe-error', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'probe-error' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('could not verify gh CLI status');
      expect(msg).not.toContain('gh auth login');
    }
  });

  // -------------------------------------------------------------------------
  // Invalid repo name: FATAL before any subprocess
  // -------------------------------------------------------------------------

  it('throws NomadFatal on an empty name without calling any subprocess', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const calls: string[] = [];
    const run: SpawnSyncFn = (bin) => {
      calls.push(bin);
      return Buffer.from('');
    };
    expect(() => ensureOriginRepo('', run)).toThrow(NomadFatal);
    expect(calls).toHaveLength(0);
  });

  it('throws NomadFatal on a name with a path separator', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({});
    expect(() => ensureOriginRepo('bad/name', run)).toThrow(NomadFatal);
  });

  it('throws NomadFatal on a name that is only spaces', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({});
    expect(() => ensureOriginRepo('   ', run)).toThrow(NomadFatal);
  });

  it('accepts a valid name with hyphens, dots, and underscores', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    // Provide an existing remote so the function exits early after the name passes.
    const run = makeRun({ remote: 'git@github.com:x/y.git', existing: 'private' });
    // Should not throw.
    expect(() => ensureOriginRepo('my_repo.config-v2', run)).not.toThrow();
  });

  // -------------------------------------------------------------------------
  // gh api user subprocess failure: NomadFatal
  // -------------------------------------------------------------------------

  it('throws NomadFatal when gh api user fails', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run: SpawnSyncFn = (bin, args) => {
      const argv = Array.from(args);
      if (bin === 'git' && argv[0] === 'remote' && argv[1] === 'get-url') {
        throw Object.assign(new Error('no origin'), { code: 128 });
      }
      if (bin === 'gh' && argv[0] === 'auth') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'repo') return Buffer.from('');
      if (bin === 'git' && argv[0] === 'init') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'api') throw new Error('api user failed');
      throw new Error(`Unexpected: ${bin} ${argv.join(' ')}`);
    };
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('gh api user failed');
    }
  });

  // -------------------------------------------------------------------------
  // gh repo create "already exists": idempotent, still wires origin
  // -------------------------------------------------------------------------

  it('reuses an existing repo and still wires origin when gh repo create reports it exists', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const calls: { bin: string; argv: string[] }[] = [];
    const inner = makeRun({
      auth: 'ok',
      repoCreate: 'exists',
      existing: 'private',
      owner: 'octocat',
    });
    const run: SpawnSyncFn = (bin, args) => {
      calls.push({ bin, argv: Array.from(args) });
      return inner(bin, args);
    };
    expect(() => ensureOriginRepo('my-config', run)).not.toThrow();
    const remoteAdd = calls.find((c) => c.bin === 'git' && c.argv[1] === 'add');
    expect(remoteAdd?.argv[3]).toBe('git@github.com:octocat/my-config.git');
  });

  it.each([
    ['public', /octocat\/my-config already exists and is not private/],
    ['throw', /could not check that it is private/],
  ] as const)('refuses an existing repo when privacy is: %s', async (existing, message) => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const added: string[] = [];
    const inner = makeRun({ auth: 'ok', repoCreate: 'exists', existing, owner: 'octocat' });
    const run: SpawnSyncFn = (bin, args) => {
      if (bin === 'git' && args[1] === 'add') added.push(args[3]);
      return inner(bin, args);
    };
    expect(() => ensureOriginRepo('my-config', run)).toThrow(message);
    expect(added).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // gh repo create subprocess failure: NomadFatal
  // -------------------------------------------------------------------------

  it('throws NomadFatal when gh repo create fails', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'ok', repoCreate: 'throw' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('gh repo create failed');
    }
  });

  // -------------------------------------------------------------------------
  // git remote add subprocess failure: NomadFatal
  // -------------------------------------------------------------------------

  it('throws NomadFatal when git remote add fails', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'ok', repoCreate: 'ok', owner: 'octocat', remoteAdd: 'throw' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('git remote add failed');
    }
  });

  // -------------------------------------------------------------------------
  // git init subprocess failure: NomadFatal
  // -------------------------------------------------------------------------

  it('throws NomadFatal when git init fails', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'ok', gitInit: 'throw' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('git init failed');
    }
  });

  // -------------------------------------------------------------------------
  // Empty / null gh login: NomadFatal, no remote wired
  // -------------------------------------------------------------------------

  it('throws NomadFatal and skips git remote add when gh login is empty', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const calls: string[] = [];
    const inner = makeRun({ auth: 'ok', repoCreate: 'ok', owner: '' });
    const run: SpawnSyncFn = (bin, args) => {
      calls.push(`${bin} ${Array.from(args).join(' ')}`);
      return inner(bin, args);
    };
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('empty login');
    }
    expect(calls.some((c) => c.startsWith('git remote add'))).toBe(false);
  });

  it('throws NomadFatal when gh login is the literal "null"', async () => {
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    const run = makeRun({ auth: 'ok', repoCreate: 'ok', owner: 'null' });
    expect(() => ensureOriginRepo('my-repo', run)).toThrow(NomadFatal);
    try {
      ensureOriginRepo('my-repo', run);
    } catch (err) {
      expect((err as Error).message).toContain('empty login');
    }
  });

  // -------------------------------------------------------------------------
  // DEFAULT_REPO_NAME exported constant
  // -------------------------------------------------------------------------

  it('exports DEFAULT_REPO_NAME as "claude-nomad-config"', async () => {
    const { DEFAULT_REPO_NAME } = await import('./gh-onboard.ts');
    expect(DEFAULT_REPO_NAME).toBe('claude-nomad-config');
  });

  // -------------------------------------------------------------------------
  // Subprocess options: cwd, stdio, timeout passed correctly (kills ObjectLiteral
  // mutations where Stryker replaces option objects with {})
  // -------------------------------------------------------------------------

  it('passes cwd:repo to git init and git remote add (not process.cwd)', async () => {
    // Kills L83 ObjectLiteral -> {} mutation and L131 ObjectLiteral -> {}
    // mutation: without the cwd option the subprocess runs in process.cwd(),
    // which is the project root -- not the target repository directory.
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    const capturedOpts: Record<string, unknown>[] = [];
    const run: SpawnSyncFn = (bin, args, opts) => {
      const argv = Array.from(args);
      if (opts !== undefined) capturedOpts.push({ bin, argv, opts });
      if (bin === 'git' && argv[0] === 'remote' && argv[1] === 'get-url') {
        throw Object.assign(new Error('no origin'), { code: 128 });
      }
      if (bin === 'gh' && argv[0] === 'auth') return Buffer.from('');
      if (bin === 'git' && argv[0] === 'init') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'repo') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'api') return Buffer.from('test-owner\n');
      if (bin === 'git' && argv[1] === 'add') return Buffer.from('');
      throw new Error(`Unexpected: ${bin} ${argv.join(' ')}`);
    };
    ensureOriginRepo('my-config', run);

    const expectedCwd = join(testHome, 'claude-nomad');

    // git init must pass cwd
    const gitInitCall = capturedOpts.find(
      (c) => c.bin === 'git' && (c.argv as string[])[0] === 'init',
    );
    expect(gitInitCall?.opts).toMatchObject({ cwd: expectedCwd });

    // git remote add must pass cwd
    const remoteAddCall = capturedOpts.find(
      (c) => c.bin === 'git' && (c.argv as string[])[1] === 'add',
    );
    expect(remoteAddCall?.opts).toMatchObject({ cwd: expectedCwd });
  });

  it('passes --private flag and repo name to gh repo create', async () => {
    // Kills L95 ArrayDeclaration -> [] mutation (no args) and L95 StringLiteral
    // mutations on '--private' and the repo name.
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    let repoCreateArgs: string[] | undefined;
    const run: SpawnSyncFn = (bin, args) => {
      const argv = Array.from(args);
      if (bin === 'git' && argv[0] === 'remote' && argv[1] === 'get-url') {
        throw Object.assign(new Error('no origin'), { code: 128 });
      }
      if (bin === 'gh' && argv[0] === 'auth') return Buffer.from('');
      if (bin === 'git' && argv[0] === 'init') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'repo' && argv[1] === 'create') {
        repoCreateArgs = argv;
        return Buffer.from('');
      }
      if (bin === 'gh' && argv[0] === 'api') return Buffer.from('test-owner\n');
      if (bin === 'git' && argv[1] === 'add') return Buffer.from('');
      throw new Error(`Unexpected: ${bin} ${argv.join(' ')}`);
    };
    ensureOriginRepo('my-repo-name', run);
    expect(repoCreateArgs).toBeDefined();
    expect(repoCreateArgs).toContain('--private');
    expect(repoCreateArgs).toContain('my-repo-name');
  });

  it('passes --jq .login to gh api user to extract the login field', async () => {
    // Kills L111 ArrayDeclaration -> [] and L111 StringLiteral mutations on
    // '--jq' and '.login': without these args the response is not filtered and
    // the owner resolution produces invalid JSON or the wrong field.
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    let apiUserArgs: string[] | undefined;
    const run: SpawnSyncFn = (bin, args) => {
      const argv = Array.from(args);
      if (bin === 'git' && argv[0] === 'remote' && argv[1] === 'get-url') {
        throw Object.assign(new Error('no origin'), { code: 128 });
      }
      if (bin === 'gh' && argv[0] === 'auth') return Buffer.from('');
      if (bin === 'git' && argv[0] === 'init') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'repo') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'api' && argv[1] === 'user') {
        apiUserArgs = argv;
        return Buffer.from('test-owner\n');
      }
      if (bin === 'git' && argv[1] === 'add') return Buffer.from('');
      throw new Error(`Unexpected: ${bin} ${argv.join(' ')}`);
    };
    ensureOriginRepo('any-repo', run);
    expect(apiUserArgs).toBeDefined();
    expect(apiUserArgs).toContain('--jq');
    expect(apiUserArgs).toContain('.login');
  });

  it('passes "origin" and the full git@github.com remote URL to git remote add', async () => {
    // Kills L133 ArrayDeclaration -> [] and L133 StringLiteral mutations on
    // 'origin' and 'git@github.com:' prefix.
    const { ensureOriginRepo } = await import('./gh-onboard.ts');
    let remoteAddArgs: string[] | undefined;
    const run: SpawnSyncFn = (bin, args) => {
      const argv = Array.from(args);
      if (bin === 'git' && argv[0] === 'remote' && argv[1] === 'get-url') {
        throw Object.assign(new Error('no origin'), { code: 128 });
      }
      if (bin === 'gh' && argv[0] === 'auth') return Buffer.from('');
      if (bin === 'git' && argv[0] === 'init') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'repo') return Buffer.from('');
      if (bin === 'gh' && argv[0] === 'api') return Buffer.from('mylogin\n');
      if (bin === 'git' && argv[0] === 'remote' && argv[1] === 'add') {
        remoteAddArgs = argv;
        return Buffer.from('');
      }
      throw new Error(`Unexpected: ${bin} ${argv.join(' ')}`);
    };
    ensureOriginRepo('my-repo', run);
    expect(remoteAddArgs).toBeDefined();
    expect(remoteAddArgs).toContain('origin');
    expect(remoteAddArgs?.[3]).toBe('git@github.com:mylogin/my-repo.git');
  });
});
