import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpawnSyncFn } from '../../core/spawn-sync.ts';

const SECRET = 'tok3n-s3cret';
const CRED_URL = `https://user:${SECRET}@git.example.com/me/cfg.git`;

type Behavior = {
  /** `git config --get-all remote.origin.url` result; throws when undefined. */
  origin?: string;
  /** `git ls-remote` stdout, or an error to throw. */
  lsRemote?: string | { stderr?: string };
  /** `git init` / `git remote add` failure stderr (message always embeds the URL). */
  initFails?: string;
  addFails?: string;
  /** `git ls-remote --get-url` result; the URL itself when undefined. */
  resolved?: string;
  /** `git remote get-url --push --all origin` stdout. */
  pushUrls?: string;
};

/** Answer the two address lookups: what a URL resolves to, and where origin pushes. */
function addresses(b: Behavior, argv: string[]): string {
  return argv[0] === 'remote' ? (b.pushUrls ?? '') : (b.resolved ?? argv[3]);
}

/** Build a fake runner plus its recorded `git <argv>` calls. */
function makeRun(b: Behavior): { run: SpawnSyncFn; calls: string[] } {
  const calls: string[] = [];
  const run: SpawnSyncFn = (_bin, args) => {
    const argv = Array.from(args);
    calls.push(argv.join(' '));
    const fail = (stderr?: string): never => {
      throw Object.assign(new Error(`Command failed: git ${argv.join(' ')}`), {
        stderr: stderr === undefined ? undefined : Buffer.from(stderr),
      });
    };
    if (argv[0] === 'config') {
      if (b.origin === undefined) return fail();
      return Buffer.from(`${b.origin}\n`);
    }
    if (argv[1].endsWith('get-url')) return Buffer.from(addresses(b, argv));
    if (argv[0] === 'ls-remote') {
      const r = b.lsRemote ?? '';
      return typeof r === 'string' ? Buffer.from(r) : fail(r.stderr);
    }
    if (argv[0] === 'init') return b.initFails === undefined ? Buffer.from('') : fail(b.initFails);
    if (argv[0] === 'remote' && argv[1] === 'add') {
      return b.addFails === undefined ? Buffer.from('') : fail(b.addFails);
    }
    throw new Error(`unexpected git ${argv.join(' ')}`);
  };
  return { run, calls };
}

describe('wireRemote', () => {
  let originalHome: string | undefined;
  let originalNomadRepo: string | undefined;
  let home: string;
  let repo: string;
  let out: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalNomadRepo = process.env.NOMAD_REPO;
    home = mkdtempSync(join(tmpdir(), 'nomad-remote-'));
    process.env.HOME = home;
    delete process.env.NOMAD_REPO;
    repo = join(home, 'claude-nomad');
    mkdirSync(repo, { recursive: true });
    out = '';
    const grab = (...a: unknown[]): void => {
      out += `${a.join(' ')}\n`;
    };
    vi.spyOn(console, 'log').mockImplementation(grab);
    vi.spyOn(console, 'error').mockImplementation(grab);
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    rmSync(home, { recursive: true, force: true });
  });

  /** Run wireRemote and return the thrown message ('' when it did not throw). */
  async function wire(url: string, run: SpawnSyncFn): Promise<string> {
    const { wireRemote } = await import('./remote-onboard.ts');
    try {
      wireRemote(url, run);
      return '';
    } catch (err) {
      return (err as Error).message;
    }
  }

  it.each([
    ['empty', ''],
    ['a leading dash', '-oProxyCommand=evil'],
    ['a newline', 'https://h/x\ngit'],
    ['a NUL', 'https://h/x\0'],
    ['DEL', 'https://h/x\x7f'],
  ])('rejects a URL that is %s before running anything', async (_l, url) => {
    const { run, calls } = makeRun({});
    expect(await wire(url, run)).toContain('invalid --remote URL');
    expect(calls).toEqual([]);
  });

  it('dies without changing anything when origin points somewhere else', async () => {
    mkdirSync(join(repo, '.git'));
    const { run, calls } = makeRun({ origin: `https://u:${SECRET}@other.example.com/a.git` });
    const msg = await wire(CRED_URL, run);
    expect(msg).toContain('origin already points at https://other.example.com/a.git');
    expect(msg).not.toContain(SECRET);
    expect(calls).toEqual(['config --get-all remote.origin.url']);
  });

  it.each([
    ['git://me:s3cret@host:9/x.git', 'unable to look up me:s3cret@host:9'],
    ['https://s3cret/more@host/x.git', 'Could not resolve host: s3cret'],
    ['ssh://me:s3cret/more@host/x.git', 'connect to me:s3cret failed'],
    ["https://me:s3cret'w@host/x.git", "unable to access 'https://me:s3cret'w@host/x.git/'"],
    ['https://me:s3cret@host/a$&b.git', 'https://me:s3cret@host/a$&b.git not found'],
  ])("leaves git's error out when the URL is %s", async (url, stderr) => {
    const { run } = makeRun({ lsRemote: { stderr } });
    const msg = await wire(url, run);
    expect(msg).toContain('could not reach the remote at ');
    expect(msg).toContain('%2F');
    expect(msg).not.toContain('s3cret');
  });

  it.each([['git@host:me/x.git'], ['ssh://git@host/me/x.git'], ['https://host/me/x.git']])(
    "shows git's error for %s, which has no password",
    async (url) => {
      const { run } = makeRun({ lsRemote: { stderr: 'fatal: no such repo' } });
      expect(await wire(url, run)).toBe('could not reach the remote: fatal: no such repo');
    },
  );

  it('hides a token that git config added to the typed URL', async () => {
    const stderr = `fatal: could not read Password for 'https://${SECRET}@host': terminal prompts disabled`;
    const { run } = makeRun({ lsRemote: { stderr } });
    const msg = await wire('work:me/cfg.git', run);
    expect(msg).toContain("could not read Password for 'https://host'");
    expect(msg).not.toContain(SECRET);
  });

  it("escapes control characters in git's error", async () => {
    const { run } = makeRun({ lsRemote: { stderr: 'remote: no\u001b[2K' } });
    expect(await wire('work:me/cfg.git', run)).toContain(String.raw`remote: no\u001b[2K`);
  });

  it('compares against the first URL when origin has several', async () => {
    mkdirSync(join(repo, '.git'));
    const { run } = makeRun({ origin: 'https://host/a.git\nhttps://mirror/b.git' });
    expect(await wire('https://host/a.git', run)).toBe('');
  });

  it('hides a password with a quote in it when origin points somewhere else', async () => {
    mkdirSync(join(repo, '.git'));
    const { run } = makeRun({ origin: "https://me:p'w@host/x.git" });
    expect(await wire('https://host/y.git', run)).toContain('points at https://host/x.git;');
  });

  it('continues without re-adding origin when it already matches and the remote is empty', async () => {
    mkdirSync(join(repo, '.git'));
    const { run, calls } = makeRun({ origin: CRED_URL });
    expect(await wire(CRED_URL, run)).toBe('');
    expect(calls).toEqual([
      'config --get-all remote.origin.url',
      `ls-remote --heads -- ${CRED_URL}`,
      'remote get-url --push --all origin',
    ]);
    expect(out).not.toContain(SECRET);
  });

  it('ignores an enclosing repo origin when the target is not itself a git repo', async () => {
    // No .git here: `git remote get-url` would find a parent repo's origin.
    const { run, calls } = makeRun({ origin: 'https://parent.example.com/p.git' });
    expect(await wire('git@host:me/cfg.git', run)).toBe('');
    expect(calls).toEqual([
      'ls-remote --heads -- git@host:me/cfg.git',
      String.raw`config -z --get-regexp ^url\..*\.pushinsteadof$`,
      'ls-remote --get-url -- git@host:me/cfg.git',
      'init -b main',
      'remote add origin git@host:me/cfg.git',
    ]);
  });

  it('adds origin to an existing git repo that has none', async () => {
    mkdirSync(join(repo, '.git'));
    const { run, calls } = makeRun({});
    expect(await wire('git@host:me/cfg.git', run)).toBe('');
    expect(calls).toEqual([
      'config --get-all remote.origin.url',
      'ls-remote --heads -- git@host:me/cfg.git',
      String.raw`config -z --get-regexp ^url\..*\.pushinsteadof$`,
      'ls-remote --get-url -- git@host:me/cfg.git',
      'init -b main',
      'remote add origin git@host:me/cfg.git',
    ]);
  });

  it('makes a local path relative to the current directory absolute', async () => {
    const cwd = process.cwd();
    mkdirSync(join(home, 'cfg.git'));
    const { run, calls } = makeRun({});
    try {
      process.chdir(home);
      const abs = join(process.cwd(), 'cfg.git');
      expect(await wire('./cfg.git', run)).toBe('');
      expect(calls).toContain(`remote add origin ${abs}`);
    } finally {
      process.chdir(cwd);
    }
  });

  it.each([
    ['the typed URL resolves to', undefined, { resolved: 'https://github.com/me/cfg.git\n' }],
    [
      'the existing origin also pushes to',
      'work:me/cfg.git',
      { pushUrls: 'git@host:me/a.git\nhttps://github.com/me/cfg.git\n' },
    ],
  ])('stops, changing nothing, when %s a public GitHub repo', async (_l, origin, urls) => {
    if (origin !== undefined) mkdirSync(join(repo, '.git'));
    const { run: git, calls } = makeRun({ origin, ...urls });
    const run: SpawnSyncFn = (bin, args) =>
      bin === 'gh' ? Buffer.from('{"isPrivate":false}') : git(bin, args);
    expect(await wire('work:me/cfg.git', run)).toContain('me/cfg is not private');
    expect(calls.some((c) => c.startsWith('init') || c.startsWith('remote add'))).toBe(false);
  });

  it('checks the typed URL when git cannot resolve it', async () => {
    const { run: git } = makeRun({});
    const run: SpawnSyncFn = (bin, args) => {
      if (bin === 'gh') return Buffer.from('{"isPrivate":false}');
      if (args[1] === '--get-url') throw new Error('git failed');
      return git(bin, args);
    };
    expect(await wire('https://github.com/me/cfg.git', run)).toContain('me/cfg is not private');
  });

  it('wires origin after a clean probe and says it cannot verify privacy', async () => {
    const { run, calls } = makeRun({});
    expect(await wire('git@host:me/cfg.git', run)).toBe('');
    expect(calls[0]).toBe('ls-remote --heads -- git@host:me/cfg.git');
    expect(out).toContain('could not check that your sync repo is private');
  });

  it('dies and leaves no origin behind when the probe fails', async () => {
    const { run, calls } = makeRun({
      lsRemote: {
        stderr: `fatal: unable to access '${CRED_URL}/': The requested URL returned error: 403`,
      },
    });
    const msg = await wire(CRED_URL, run);
    expect(msg).toContain('could not reach the remote');
    expect(msg).toContain('https://git.example.com/me/cfg.git');
    expect(msg).not.toContain(SECRET);
    expect(calls.some((c) => c.startsWith('init') || c.startsWith('remote add'))).toBe(false);
  });

  it('reports a probe failure with no stderr without the URL', async () => {
    const { run } = makeRun({ lsRemote: {} });
    const msg = await wire('https://host/x.git', run);
    expect(msg).toBe('could not reach the remote');
  });

  it('refuses a remote that already has branches and points at clone plus nomad pull', async () => {
    const { run, calls } = makeRun({ lsRemote: 'abc123\trefs/heads/main\n' });
    const msg = await wire(CRED_URL, run);
    expect(msg).toContain('the remote is not empty');
    expect(msg).toContain('nomad pull');
    expect(msg).not.toContain(SECRET);
    expect(calls.some((c) => c.startsWith('init'))).toBe(false);
  });

  it.each([
    ['git init', { initFails: `fatal: bad ${CRED_URL}` }],
    ['git remote add', { addFails: `fatal: bad ${CRED_URL}` }],
  ])('never leaks credentials when %s fails', async (_l, b) => {
    const { run } = makeRun(b);
    const msg = await wire(CRED_URL, run);
    expect(msg).toContain('could not set up the repo');
    expect(msg).not.toContain(SECRET);
    expect(out).not.toContain(SECRET);
  });

  it('reports a setup failure that carries no stderr by its own message only', async () => {
    const { run } = makeRun({ addFails: '' });
    expect(await wire('https://host/x.git', run)).toBe('could not set up the repo');
  });
});
