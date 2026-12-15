import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { EXIT } from '../../core/exit-codes.ts';

import type * as cpModule from 'node:child_process';
import type * as fsModule from 'node:fs';
import type * as osModule from 'node:os';
import type * as pathModule from 'node:path';

// Windows chmod only toggles the read-only attribute; a directory chmod'd to
// 0o000 still allows readdirSync there, so this EACCES-injection assertion
// cannot hold on win32.
const isWin = process.platform === 'win32';

describe('findGitlinks (hand-rolled symlink-safe walker)', () => {
  let originalHome: string | undefined;
  let testDir: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    testDir = mkdtempSync(join(tmpdir(), 'nomad-push-checks-walker-'));
    process.env.HOME = testDir;
  });

  afterEach(() => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    rmSync(testDir, { recursive: true, force: true });
  });

  it('returns an empty array for a clean directory with no .git entries', async () => {
    const { findGitlinks } = await import('./checks.ts');
    expect(findGitlinks(testDir)).toEqual([]);
  });

  it('finds a nested .git directory (real nested repo)', async () => {
    const { findGitlinks } = await import('./checks.ts');
    const nestedGit = join(testDir, 'foo', '.git');
    mkdirSync(nestedGit, { recursive: true });
    writeFileSync(join(nestedGit, 'HEAD'), 'ref: refs/heads/main');
    const hits = findGitlinks(testDir);
    expect(hits).toContain(nestedGit);
    expect(hits).toHaveLength(1);
  });

  it('finds a .git file (submodule gitlink pointer)', async () => {
    const { findGitlinks } = await import('./checks.ts');
    const subDir = join(testDir, 'sub');
    mkdirSync(subDir);
    const gitlinkFile = join(subDir, '.git');
    writeFileSync(gitlinkFile, 'gitdir: ../.git/modules/sub');
    const hits = findGitlinks(testDir);
    expect(hits).toContain(gitlinkFile);
    expect(hits).toHaveLength(1);
  });

  it('returns empty for a self-referential symlink cycle (load-bearing: recursive readdirSync follows cycles)', async () => {
    const { findGitlinks } = await import('./checks.ts');
    // Build a cycle: testDir/cycle -> testDir. With { recursive: true } this
    // would yield ~82 entries before libuv's internal cap; the hand-rolled
    // walker must short-circuit at the symlink and return [].
    symlinkSync(testDir, join(testDir, 'cycle'));
    expect(findGitlinks(testDir)).toEqual([]);
  });

  it('collects multiple .git hits under different subdirs', async () => {
    const { findGitlinks } = await import('./checks.ts');
    mkdirSync(join(testDir, 'a', '.git'), { recursive: true });
    mkdirSync(join(testDir, 'b', 'nested'), { recursive: true });
    writeFileSync(join(testDir, 'b', 'nested', '.git'), 'gitdir: ../../.git/modules/b');
    const hits = findGitlinks(testDir);
    expect(hits).toHaveLength(2);
    expect(hits).toContain(join(testDir, 'a', '.git'));
    expect(hits).toContain(join(testDir, 'b', 'nested', '.git'));
  });

  it('does not recurse into regular files (only directories) when walking the tree', async () => {
    // Kills the L104 ConditionalExpression->true mutation: with true, the walker
    // treats every entry as a directory and calls walk(p) for regular files,
    // causing readdirSync(regularFile) to throw ENOENT/ENOTDIR.
    // This test has a regular file alongside a .git file; the walker must return
    // the .git hit without throwing on the regular file.
    const { findGitlinks } = await import('./checks.ts');
    const subDir = join(testDir, 'sub');
    mkdirSync(subDir, { recursive: true });
    // A regular file (NOT named .git) - the walker must check isDirectory() for it.
    writeFileSync(join(subDir, 'README.md'), '# readme\n');
    // A .git gitlink file - should be found.
    writeFileSync(join(subDir, '.git'), 'gitdir: ../.git/modules/sub');
    expect(() => findGitlinks(testDir)).not.toThrow();
    const hits = findGitlinks(testDir);
    expect(hits).toContain(join(subDir, '.git'));
    expect(hits).toHaveLength(1);
  });

  it.skipIf(isWin)('silently skips a subdirectory whose readdirSync throws EACCES', async () => {
    // Two real sibling subtrees: `accessible/foo/.git` (a real hit) plus
    // `locked/` chmodded to 0o000 so readdirSync throws EACCES on entry. The
    // walker's catch (line 90) returns from that subtree without rethrowing
    // and keeps the hit from `accessible/`. Cleanup chmods locked back to
    // 0o700 before rmSync, otherwise teardown fails on EACCES.
    const { findGitlinks } = await import('./checks.ts');
    const accessibleGit = join(testDir, 'accessible', 'foo', '.git');
    mkdirSync(accessibleGit, { recursive: true });
    writeFileSync(join(accessibleGit, 'HEAD'), 'ref: refs/heads/main');
    const lockedDir = join(testDir, 'locked');
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(join(lockedDir, '.git'), 'gitdir: would-be-hit-but-unreadable-parent');
    chmodSync(lockedDir, 0o000);
    try {
      const hits = findGitlinks(testDir);
      // The accessible hit survives; the locked subtree contributes nothing
      // because readdirSync threw before the loop could enumerate its entries.
      expect(hits).toContain(accessibleGit);
      // The locked dir's .git entry is NOT reported (subtree's readdir failed
      // before it could enumerate the .git file).
      expect(hits.some((p) => p.startsWith(lockedDir))).toBe(false);
    } finally {
      // Restore perms so rmSync in afterEach can descend.
      chmodSync(lockedDir, 0o700);
    }
  });
});

describe('probeGitleaks / rebaseBeforePush (mocked child_process)', () => {
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;
  let testHome: string;
  let stderrSpy: MockInstance<(...args: unknown[]) => boolean>;
  let stdoutSpy: MockInstance<(...args: unknown[]) => boolean>;

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-push-checks-mock-'));
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
    // Spy on process.stderr.write so the stderr-forwarding behavior in
    // rebaseBeforePush can be asserted via call history.
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:fs');
    vi.doUnmock('./first-push.ts');
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
    rmSync(testHome, { recursive: true, force: true });
  });

  // probeGitleaks
  it('probeGitleaks throws NomadFatal with install hint on ENOENT', async () => {
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => {
          const err = new Error('spawn gitleaks ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(() => probeGitleaks()).toThrow(/gitleaks not on PATH/);
    expect(() => probeGitleaks()).toThrow(/Install:/);
    const { NomadFatal } = await import('../../core/utils.ts');
    try {
      probeGitleaks();
    } catch (err) {
      expect(err).toBeInstanceOf(NomadFatal);
    }
  });

  it('probeGitleaks returns trimmed version string on success', async () => {
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('v8.18.2\n')),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(probeGitleaks()).toBe('v8.18.2');
  });

  it('probeGitleaks passes --config when REPO_HOME/.gitleaks.toml exists', async () => {
    // Cover the truthy branch of `if (existsSync(tomlPath))` in probeGitleaks.
    // Place a minimal .gitleaks.toml at REPO_HOME (resolves to
    // <testHome>/claude-nomad via process.env.HOME and config.ts) and capture
    // the args passed to gitleaks; the --config flag plus the toml path must
    // be present alongside the `version` subcommand.
    const repoHome = join(testHome, 'claude-nomad');
    mkdirSync(repoHome, { recursive: true });
    writeFileSync(join(repoHome, '.gitleaks.toml'), '[extend]\nuseDefault = true\n');
    let capturedArgs: readonly string[] = [];
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_bin: string, args?: readonly string[]) => {
          capturedArgs = args ?? [];
          return Buffer.from('v8.30.1\n');
        }),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(probeGitleaks()).toBe('v8.30.1');
    expect(capturedArgs).toContain('--config');
    expect(capturedArgs).toContain(join(repoHome, '.gitleaks.toml'));
  });

  it('probeGitleaks passes --config <bundled> when REPO_HOME toml absent but bundled exists', async () => {
    // REPO_HOME toml absent, and the overlay absent too so this exercises the
    // no-overlay fast path it is named for rather than the generation-failure
    // fallback. Everything else (packageRoot's package.json walk, then the
    // bundled toml itself) present.
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof fsModule>();
      return {
        ...actual,
        existsSync: vi.fn((p: unknown) => {
          const s = String(p);
          if (s === join(testHome, 'claude-nomad', '.gitleaks.toml')) return false;
          if (s.endsWith('.gitleaks.overlay.toml')) return false;
          return true;
        }),
      };
    });
    let capturedArgs: readonly string[] = [];
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_bin: string, args?: readonly string[]) => {
          capturedArgs = args ?? [];
          return Buffer.from('v8.30.1\n');
        }),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(probeGitleaks()).toBe('v8.30.1');
    expect(capturedArgs).toContain('--config');
    const configIdx = (capturedArgs as string[]).indexOf('--config');
    const configPath = (capturedArgs as string[])[configIdx + 1];
    expect(configPath).toMatch(/\.gitleaks\.toml$/);
    expect(configPath).not.toBe(join(testHome, 'claude-nomad', '.gitleaks.toml'));
  });

  it('probeGitleaks omits --config when neither toml copy exists', async () => {
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof fsModule>();
      return { ...actual, existsSync: vi.fn((p: unknown) => String(p).endsWith('package.json')) };
    });
    let capturedArgs: readonly string[] = [];
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_bin: string, args?: readonly string[]) => {
          capturedArgs = args ?? [];
          return Buffer.from('v8.30.1\n');
        }),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(probeGitleaks()).toBe('v8.30.1');
    expect(capturedArgs).not.toContain('--config');
  });

  it('probeGitleaks removes the overlay temp config in finally on success', async () => {
    // An overlay exists (no full repo toml, bundled present) so resolveTomlConfig
    // generates a temp config; probeGitleaks must remove it via rmSync in finally.
    const rmSyncSpy = vi.fn();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof fsModule>();
      return {
        ...actual,
        existsSync: vi.fn((p: unknown) => {
          const s = String(p);
          if (s === join(testHome, 'claude-nomad', '.gitleaks.toml')) return false;
          if (s.endsWith('.gitleaks.overlay.toml')) return true;
          return true;
        }),
        readFileSync: vi.fn(
          () => '[[allowlists]]\nregexes = ["MY_TOKEN"]\npaths = ["x.txt"]\ncondition = "AND"\n',
        ),
        rmSync: rmSyncSpy.mockImplementation(actual.rmSync),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return { ...actual, execFileSync: vi.fn(() => Buffer.from('v8.30.1\n')) };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(probeGitleaks()).toBe('v8.30.1');
    expect(rmSyncSpy).toHaveBeenCalledWith(expect.stringContaining('nomad-gitleaks-cfg'), {
      recursive: true,
      force: true,
    });
  });

  it('probeGitleaks removes the overlay temp config in finally even when execFileSync throws', async () => {
    // Same overlay routing, but gitleaks errors (EACCES). The temp must still be
    // cleaned up in finally before the NomadFatal propagates.
    const rmSyncSpy = vi.fn();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof fsModule>();
      return {
        ...actual,
        existsSync: vi.fn((p: unknown) => {
          const s = String(p);
          if (s === join(testHome, 'claude-nomad', '.gitleaks.toml')) return false;
          if (s.endsWith('.gitleaks.overlay.toml')) return true;
          return true;
        }),
        readFileSync: vi.fn(
          () => '[[allowlists]]\nregexes = ["MY_TOKEN"]\npaths = ["x.txt"]\ncondition = "AND"\n',
        ),
        rmSync: rmSyncSpy.mockImplementation(actual.rmSync),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => {
          const err = new Error('permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    expect(() => probeGitleaks()).toThrow(/gitleaks --version failed/);
    expect(rmSyncSpy).toHaveBeenCalledWith(expect.stringContaining('nomad-gitleaks-cfg'), {
      recursive: true,
      force: true,
    });
  });

  it('probeGitleaks throws NomadFatal with "gitleaks --version failed" on non-ENOENT errors', async () => {
    // Distinguish line 119 from the ENOENT branch (line 118). EACCES means
    // the binary exists but the spawn was denied; the message MUST be the
    // explicit "gitleaks --version failed: <reason>" form, not the install
    // hint. This guarantees diagnosability when a sandbox or policy denies
    // execution rather than the binary being absent.
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => {
          const err = new Error('permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }),
      };
    });
    const { probeGitleaks } = await import('./checks.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    expect(() => probeGitleaks()).toThrow(NomadFatal);
    expect(() => probeGitleaks()).toThrow(/gitleaks --version failed/);
    expect(() => probeGitleaks()).toThrow(/permission denied/);
    // Negation: must NOT show the install hint (that branch is ENOENT only).
    try {
      probeGitleaks();
    } catch (err) {
      expect((err as Error).message).not.toMatch(/Install:/);
    }
  });

  it('rebaseBeforePush throws without forwarding stderr when the error carries no stderr buffer', async () => {
    // Cover the falsey `if (e.stderr)` branch. git fails with no captured stderr
    // (e.g., signal-killed before output). The FATAL fires with the standard rebase
    // message and no spurious stderr forwarding lands.
    // The classifyWedge probe (git diff --diff-filter=U) must return empty so the
    // preflight passes and the git pull --rebase call is the one that throws.
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_bin: string, args?: readonly string[]) => {
          const argv = args ?? [];
          // classifyWedge probe: git diff --diff-filter=U -> empty (no unmerged entries).
          if (argv[0] === 'diff' && argv.includes('--diff-filter=U')) return Buffer.from('');
          // git stash list (orphanedAutostashPresent) -> empty (no autostash).
          if (argv[0] === 'stash' && argv[1] === 'list') return Buffer.from('');
          // git pull --rebase: throw with NO .stderr property.
          throw new Error('git terminated');
        }),
      };
    });
    const { rebaseBeforePush } = await import('./checks.ts');
    const stderrCallCountBefore = stderrSpy.mock.calls.length;
    expect(() => rebaseBeforePush('/repo')).toThrow(/rebase failed/);
    // process.stderr.write must NOT have been called at all (no stderr to forward).
    const stderrCallsAfter = stderrSpy.mock.calls.slice(stderrCallCountBefore);
    expect(stderrCallsAfter).toHaveLength(0);
  });

  // rebaseBeforePush
  it('rebaseBeforePush skips the pull when the first-push upstream was just wired', async () => {
    const exec = vi.fn(() => Buffer.from(''));
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return { ...actual, execFileSync: exec };
    });
    vi.doMock('./first-push.ts', () => ({ prepareFirstPush: () => true }));
    const { rebaseBeforePush } = await import('./checks.ts');
    rebaseBeforePush('/repo');
    const pulled = exec.mock.calls.some(
      (c) => (c as unknown as [string, string[]])[1][0] === 'pull',
    );
    expect(pulled).toBe(false);
  });

  it('rebaseBeforePush does not throw on clean rebase', async () => {
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    const { rebaseBeforePush } = await import('./checks.ts');
    expect(() => rebaseBeforePush('/repo')).not.toThrow();
    // Ensure stdoutSpy is referenced (lint-clean) without changing behavior.
    expect(stdoutSpy).toBeDefined();
  });

  it('rebaseBeforePush throws NomadFatal with corrected wording on conflict and forwards stderr', async () => {
    // The classifyWedge probe must return empty (clean repo) so the preflight passes
    // and the conflict surfaces from git pull --rebase (the existing behavior).
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_bin: string, args?: readonly string[]) => {
          const argv = args ?? [];
          // classifyWedge probe: git diff --diff-filter=U -> empty (clean index).
          if (argv[0] === 'diff' && argv.includes('--diff-filter=U')) return Buffer.from('');
          // git stash list -> empty.
          if (argv[0] === 'stash' && argv[1] === 'list') return Buffer.from('');
          // git pull --rebase: throw conflict error with stderr.
          const err = new Error('Command failed') as NodeJS.ErrnoException & {
            stderr?: Buffer;
          };
          err.stderr = Buffer.from('CONFLICT (content): Merge conflict in foo');
          throw err;
        }),
      };
    });
    const { rebaseBeforePush } = await import('./checks.ts');
    expect(() => rebaseBeforePush('/repo')).toThrow(/rebase failed/);
    expect(() => rebaseBeforePush('/repo')).toThrow(/git rebase --continue/);
    // Negation: corrected wording must NOT reference the stash list.
    try {
      rebaseBeforePush('/repo');
    } catch (err) {
      expect((err as Error).message).not.toMatch(/stash/);
    }
    const calls = stderrSpy.mock.calls.map((c: unknown[]) => c[0]);
    const matched = calls.some(
      (chunk: unknown) =>
        (Buffer.isBuffer(chunk) && chunk.toString().includes('CONFLICT')) ||
        (typeof chunk === 'string' && chunk.includes('CONFLICT')),
    );
    expect(matched).toBe(true);
  });
});

// gitleaksInstallHint() composes a platform-aware multi-line scaffold that
// mirrors the install.sh onboarding message. The function reads platform(),
// homedir(), process.arch, and process.env.PATH at call time, so each test
// here mocks node:os and saves/restores the process fields it touches.
describe('gitleaksInstallHint (platform-aware install scaffold)', () => {
  let originalArch: NodeJS.Architecture;
  let originalPath: string | undefined;

  beforeEach(() => {
    originalArch = process.arch;
    originalPath = process.env.PATH;
    vi.resetModules();
  });

  afterEach(() => {
    Object.defineProperty(process, 'arch', { value: originalArch, configurable: true });
    if (originalPath !== undefined) process.env.PATH = originalPath;
    else delete process.env.PATH;
    vi.doUnmock('node:os');
    vi.doUnmock('node:path');
  });

  /** Swap `node:os`'s platform() and homedir() for fixed test values. */
  function mockOs(plat: NodeJS.Platform, home: string): void {
    vi.doMock('node:os', async (importOriginal) => {
      const actual = await importOriginal<typeof osModule>();
      return { ...actual, platform: () => plat, homedir: () => home };
    });
  }

  /** Set process.arch in a way TS-strict mode tolerates. */
  function setArch(value: string): void {
    Object.defineProperty(process, 'arch', { value, configurable: true });
  }

  it('macOS returns the brew one-liner and no Linux scaffold', async () => {
    mockOs('darwin', '/Users/test');
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toMatch(/gitleaks not on PATH/);
    expect(out).toContain('brew install gitleaks');
    expect(out).not.toMatch(/mkdir -p ~\/\.local\/bin/);
  });

  it('Linux + mapped arch (x64) names the linux_x64 tarball', async () => {
    mockOs('linux', '/home/test');
    setArch('x64');
    process.env.PATH = '/home/test/.local/bin:/usr/bin';
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toContain('linux_x64 tarball');
    expect(out).toContain('mkdir -p ~/.local/bin');
  });

  it('Linux + unmapped arch falls back to generic "arch=<x>" wording', async () => {
    mockOs('linux', '/home/test');
    setArch('mips');
    process.env.PATH = '/home/test/.local/bin:/usr/bin';
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toContain('arch=mips');
    expect(out).not.toMatch(/linux_mips tarball/);
  });

  it('Linux + ~/.local/bin missing from PATH adds the PATH-fix step', async () => {
    mockOs('linux', '/home/test');
    setArch('x64');
    process.env.PATH = '/usr/local/bin:/usr/bin'; // no ~/.local/bin
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toMatch(/~\/\.local\/bin is not on PATH/);
    expect(out).toContain('export PATH="$HOME/.local/bin:$PATH"');
  });

  it('Linux + ~/.local/bin already on PATH omits the PATH-fix step', async () => {
    mockOs('linux', '/home/test');
    setArch('x64');
    // gitleaksInstallHint splits process.env.PATH on the real node:path
    // delimiter (';' on an actual win32 host), so a colon-joined PATH must
    // be paired with a mocked colon delimiter to simulate a Linux PATH on
    // any host, mirroring the dedicated delimiter test below.
    vi.doMock('node:path', async (importOriginal) => {
      const actual = await importOriginal<typeof pathModule>();
      return { ...actual, delimiter: ':' };
    });
    process.env.PATH = '/home/test/.local/bin:/usr/bin';
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).not.toMatch(/~\/\.local\/bin is not on PATH/);
  });

  it('Linux + PATH unset entirely falls through the `?? ""` fallback and still emits the PATH-fix step', async () => {
    // Cover the line-53 `??` fallback branch: when PATH is undefined the
    // split runs on the empty string, paths.includes(localBin) returns
    // false, and the PATH-fix step is appended. Mirrors the "missing from
    // PATH" test but with PATH entirely absent rather than set to a value
    // that lacks ~/.local/bin.
    mockOs('linux', '/home/test');
    setArch('x64');
    delete process.env.PATH;
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toMatch(/~\/\.local\/bin is not on PATH/);
    expect(out).toContain('export PATH="$HOME/.local/bin:$PATH"');
  });

  it('win32 returns the winget/scoop hint and none of the Linux numbered steps', async () => {
    mockOs('win32', 'C:/Users/test');
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toMatch(/gitleaks not on PATH/);
    expect(out).toContain('winget install gitleaks.gitleaks');
    expect(out).toContain('scoop install gitleaks');
    expect(out).not.toContain('brew install');
    expect(out).not.toMatch(/mkdir -p ~\/\.local\/bin/);
  });

  it('Unsupported platform returns just the releases link', async () => {
    mockOs('aix', '/home/test');
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).toMatch(/gitleaks not on PATH/);
    expect(out).toContain('https://github.com/gitleaks/gitleaks/releases');
    expect(out).not.toContain('brew install');
    expect(out).not.toContain('winget install');
    expect(out).not.toMatch(/mkdir -p ~\/\.local\/bin/);
  });

  it('the linux PATH-membership check splits using path.delimiter, not a hardcoded colon', async () => {
    // Mock node:path's delimiter to ';' (the win32 value) and build a PATH
    // string using that same separator. If the source still hardcoded
    // `.split(':')` this PATH would parse as one giant entry and the
    // PATH-fix step would wrongly appear; with the delimiter import wired
    // correctly, ~/.local/bin is recognized as present and the step is
    // omitted.
    mockOs('linux', '/home/test');
    setArch('x64');
    vi.doMock('node:path', async (importOriginal) => {
      const actual = await importOriginal<typeof pathModule>();
      return { ...actual, delimiter: ';' };
    });
    process.env.PATH = '/home/test/.local/bin;/usr/bin';
    const { gitleaksInstallHint } = await import('./checks.ts');
    const out = gitleaksInstallHint();
    expect(out).not.toMatch(/~\/\.local\/bin is not on PATH/);
  });
});

// ---------------------------------------------------------------------------
// Real-git helpers for rebaseBeforePush wedge preflight tests
// ---------------------------------------------------------------------------

/** Create a real git repo at `dir` with user identity configured. */
function initPushTestRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
}

/** Write and commit a file in the repo. */
function makePushTestCommit(repo: string, file: string, content: string, message: string): void {
  writeFileSync(join(repo, file), content);
  execFileSync('git', ['add', file], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: repo });
}

/**
 * Build a repo with unmerged stage-2/3 index entries but NO active
 * rebase/merge marker (the torn-down-rebase dead end: a conflicted merge
 * is started, then its marker files are deleted while the unmerged index
 * entries stay behind, so nothing flags the repo as in-progress).
 */
function buildPushUnmergedIndex(dir: string): void {
  initPushTestRepo(dir);
  makePushTestCommit(dir, 'f.txt', 'base\n', 'base');
  execFileSync('git', ['checkout', '-q', '-b', 'br'], { cwd: dir });
  makePushTestCommit(dir, 'f.txt', 'branch-val\n', 'branch');
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir });
  makePushTestCommit(dir, 'f.txt', 'main-val\n', 'main');
  try {
    execFileSync('git', ['merge', '--no-commit', 'br'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Expected conflict.
  }
  // Tear down the merge marker, leaving the unmerged index entries.
  for (const marker of ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG']) {
    try {
      unlinkSync(join(dir, '.git', marker));
    } catch {
      // May not exist.
    }
  }
}

describe('rebaseBeforePush wedge preflight (real-git fixtures)', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-push-wedge-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('throws NomadFatal on an unmerged-index repo BEFORE reaching git pull --rebase', async () => {
    // Build the torn-down-rebase fixture: index is unmerged, no marker.
    buildPushUnmergedIndex(tmp);
    const { rebaseBeforePush } = await import('./checks.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    // Must throw NomadFatal (preflight, not a post-rebase conflict).
    expect(() => rebaseBeforePush(tmp)).toThrow(NomadFatal);
    // Must name the manual recovery step.
    expect(() => rebaseBeforePush(tmp)).toThrow(/git reset --mixed HEAD/);
    // Must point at the pull-side auto-recovery (push has no --force-remote).
    expect(() => rebaseBeforePush(tmp)).toThrow(/nomad pull --force-remote/);
    // Preflight wedge detection carries EXIT.CONFLICT, not a generic failure.
    try {
      rebaseBeforePush(tmp);
      expect.unreachable();
    } catch (err) {
      expect((err as InstanceType<typeof NomadFatal>).code).toBe(EXIT.CONFLICT);
    }
  });

  it('throws NomadFatal on a mid-rebase repo pointing at nomad pull --force-remote', async () => {
    // A repo with .git/rebase-merge present (mid-rebase state).
    initPushTestRepo(tmp);
    makePushTestCommit(tmp, 'a.ts', 'x\n', 'init');
    mkdirSync(join(tmp, '.git', 'rebase-merge'));
    const { rebaseBeforePush } = await import('./checks.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    expect(() => rebaseBeforePush(tmp)).toThrow(NomadFatal);
    expect(() => rebaseBeforePush(tmp)).toThrow(/mid-rebase/);
    expect(() => rebaseBeforePush(tmp)).toThrow(/nomad pull --force-remote/);
    try {
      rebaseBeforePush(tmp);
      expect.unreachable();
    } catch (err) {
      expect((err as InstanceType<typeof NomadFatal>).code).toBe(EXIT.CONFLICT);
    }
  });

  it('throws NomadFatal on a mid-merge repo pointing at nomad pull --force-remote', async () => {
    // A repo with .git/MERGE_HEAD present (mid-merge state).
    initPushTestRepo(tmp);
    makePushTestCommit(tmp, 'a.ts', 'x\n', 'init');
    writeFileSync(join(tmp, '.git', 'MERGE_HEAD'), 'deadbeef\n');
    const { rebaseBeforePush } = await import('./checks.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    expect(() => rebaseBeforePush(tmp)).toThrow(NomadFatal);
    expect(() => rebaseBeforePush(tmp)).toThrow(/mid-merge/);
    expect(() => rebaseBeforePush(tmp)).toThrow(/nomad pull --force-remote/);
    try {
      rebaseBeforePush(tmp);
      expect.unreachable();
    } catch (err) {
      expect((err as InstanceType<typeof NomadFatal>).code).toBe(EXIT.CONFLICT);
    }
  });

  it('does not fire the wedge preflight on a clean committed repo (classifyWedge returns null)', async () => {
    // A clean repo: classifyWedge returns null so the preflight must not throw.
    // The git pull --rebase that follows will fail for lack of a remote/upstream --
    // that's the existing post-preflight behavior. We assert the thrown error is
    // the generic "rebase failed" message, NOT the wedge preflight message.
    initPushTestRepo(tmp);
    makePushTestCommit(tmp, 'a.ts', 'x\n', 'init');
    const { rebaseBeforePush } = await import('./checks.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    // No remote: git pull --rebase fails after the preflight passes.
    // The error must be the generic post-rebase message, not the wedge message.
    let thrown: InstanceType<typeof NomadFatal> | null = null;
    try {
      rebaseBeforePush(tmp);
    } catch (err) {
      thrown = err as InstanceType<typeof NomadFatal>;
    }
    expect(thrown).not.toBeNull();
    expect(thrown).toBeInstanceOf(NomadFatal);
    // Must be the generic rebase-failed message (preflight passed).
    expect(thrown?.message).toMatch(/rebase failed/);
    // Must NOT be the wedge preflight messages.
    expect(thrown?.message).not.toMatch(/git reset --mixed HEAD/);
    expect(thrown?.message).not.toMatch(/mid-rebase|mid-merge/);
    // Post-rebase generic failure stays GENERIC_FAILURE (no stderr string-sniffing).
    expect(thrown?.code).toBe(EXIT.GENERIC_FAILURE);
  });
});
