import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { g, gitInit } from '../test-support/git.ts';
import type * as scanModule from './push/gitleaks.scan.ts';
import type { Finding } from './push/gitleaks.scan.ts';

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

/** Sandbox state for tests that need a real REPO_HOME on disk. */
type Env = {
  originalNomadRepo: string | undefined;
  repoHome: string;
};

/** Replace the scan that `cmdAllow` runs with `result`. */
function mockScan(result: () => Finding[] | null): Mock {
  const scanStagedTree = vi.fn(result);
  vi.doMock('./push/gitleaks.scan.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof scanModule>()),
    scanStagedTree,
  }));
  return scanStagedTree;
}

/**
 * Create a fresh temp directory as a fake REPO_HOME, point NOMAD_REPO at it,
 * and reset the module cache so constants re-evaluate against the new env.
 */
function makeEnv(): Env {
  const originalNomadRepo = process.env.NOMAD_REPO;
  const repoHome = mkdtempSync(join(tmpdir(), 'nomad-allow-test-'));
  process.env.NOMAD_REPO = repoHome;
  vi.stubEnv('HOME', repoHome);
  vi.resetModules();
  mockScan(() => []);
  return { originalNomadRepo, repoHome };
}

/**
 * Restore the previous NOMAD_REPO value and clean up the temp directory.
 */
function teardownEnv(env: Env): void {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('./allow.ts');
  vi.doUnmock('./redact/core.ts');
  vi.doUnmock('./push/gitleaks.scan.ts');
  if (env.originalNomadRepo === undefined) {
    delete process.env.NOMAD_REPO;
  } else {
    process.env.NOMAD_REPO = env.originalNomadRepo;
  }
  rmSync(env.repoHome, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// cmdAllow
// ---------------------------------------------------------------------------

describe('cmdAllow', () => {
  let env: Env;

  beforeEach(() => {
    env = makeEnv();
  });

  afterEach(() => {
    teardownEnv(env);
  });

  it('appends each valid fingerprint via appendGitleaksIgnore', async () => {
    const { cmdAllow } = await import('./allow.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');

    cmdAllow(['a:b:1', 'c:d:2']);

    const content = readFileSync(ignPath, 'utf8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    expect(lines).toContain('a:b:1');
    expect(lines).toContain('c:d:2');
    expect(lines).toHaveLength(2);
  });

  it('is idempotent: calling twice with the same fingerprint leaves one line', async () => {
    const { cmdAllow } = await import('./allow.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');

    cmdAllow(['a:b:1']);
    cmdAllow(['a:b:1']);

    const content = readFileSync(ignPath, 'utf8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    expect(lines.filter((l) => l === 'a:b:1')).toHaveLength(1);
  });

  /** A finding in a skill file; the test repo has no such file, so no value can be shown. */
  const finding = (StartLine: number, RuleID = 'r'): Finding => ({
    RuleID,
    File: 'f\u001b.md',
    StartLine,
    StartColumn: 1,
    EndColumn: 9,
    Match: 'REDACTED',
    Fingerprint: `f\u001b.md:${RuleID}:${StartLine}`,
    TextHash: `h${StartLine}`,
  });
  const ignored = (): string => readFileSync(join(env.repoHome, '.gitleaksignore'), 'utf8');

  it('writes the hash of what the last push found, and shows it', async () => {
    const scan = mockScan(() => [finding(1), finding(2), finding(1, 'other')]);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { cmdAllow } = await import('./allow.ts');

    cmdAllow([finding(1).Fingerprint]);

    expect(scan).toHaveBeenCalledExactlyOnceWith(env.repoHome, true, true);
    expect(ignored()).toBe('# nomad-allow h1 f\u001b.md:r:1\nf\u001b.md:r:1\n');
    const said = printed.mock.calls.join('\n');
    expect(said).toContain('allowed: r');
    expect(said).toContain(String.raw`file:  f\u001b.md:1`);
    expect(said).toContain('the text that the last push scanned');
  });

  it('shows a shortened value from the staged file, and none of its neighbour', async () => {
    const value = ['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_');
    const other = 'neighbour-secret';
    gitInit(env.repoHome);
    writeFileSync(join(env.repoHome, 'f.md'), `${other} ${value}\n`);
    g(['add', '.'], env.repoHome);
    writeFileSync(join(env.repoHome, 'f.md'), 'edited\n');
    const start = other.length + 2;
    const found = {
      ...finding(1),
      File: 'f.md',
      StartColumn: start,
      EndColumn: start + value.length - 1,
    };
    const beside = { ...finding(1, 'other'), File: 'f.md', EndColumn: other.length };
    mockScan(() => [found, beside]);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { cmdAllow } = await import('./allow.ts');

    cmdAllow([found.Fingerprint]);

    const said = printed.mock.calls.join('\n');
    expect(said).toContain('value: ghp_...2zA4');
    expect(said).not.toContain(value);
    expect(said).not.toContain(other);
  });

  it('warns about an entry that the last push did not ask about, but not twice', async () => {
    const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { cmdAllow } = await import('./allow.ts');
    const entry = 'x\u001by:d:2';

    cmdAllow([entry, entry]);
    expect(warned).toHaveBeenCalledOnce();
    expect(warned).toHaveBeenCalledWith(expect.stringContaining(String.raw`added x\u001by:d:2`));
    expect(printed).not.toHaveBeenCalled();
    cmdAllow([entry]);
    expect(warned).toHaveBeenCalledOnce();
    expect(printed.mock.calls.join()).toContain(String.raw`already in .gitleaksignore: x\u001by`);
    expect(printed.mock.calls.join()).toContain('covers only the text that was allowed');
    expect(ignored()).toBe(`${entry}\n`);
  });

  it.each<[string, () => null, string]>([
    ['the scan fails', () => null, 'the scan failed, so nothing was allowed'],
    [
      'gitleaks is not installed',
      () => {
        throw Object.assign(new Error('spawn'), { code: 'ENOENT' });
      },
      'gitleaks not on PATH',
    ],
    [
      'the config is rejected',
      () => {
        throw new Error('bad overlay');
      },
      'bad overlay',
    ],
  ])('says why and writes nothing when %s', async (_name, result, message) => {
    mockScan(result);
    const { cmdAllow } = await import('./allow.ts');
    expect(() => cmdAllow(['a:b:1'])).toThrow(message);
    expect(existsSync(join(env.repoHome, '.gitleaksignore'))).toBe(false);
    // The lock is free again.
    expect(existsSync(join(env.repoHome, '.cache', 'claude-nomad', 'nomad.lock'))).toBe(false);
  });

  it('does nothing while another nomad runs, and says so', async () => {
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { acquireLock, releaseLock } = await import('../core/utils.lockfile.ts');
    const { cmdAllow } = await import('./allow.ts');
    const handle = acquireLock('push');
    try {
      expect(() => cmdAllow(['a:b:1'])).toThrow('process.exit called');
    } finally {
      releaseLock(handle);
    }
    expect(warned.mock.calls.join()).toContain('nothing was allowed');
    expect(existsSync(join(env.repoHome, '.gitleaksignore'))).toBe(false);
  });

  it('exits non-zero and writes nothing for an invalid fingerprint', async () => {
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((_code?: string | number | null) => {
        throw new Error('process.exit called');
      });
    const { cmdAllow } = await import('./allow.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');

    expect(() => cmdAllow(['bad\nfingerprint'])).toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(existsSync(ignPath)).toBe(false);

    exitSpy.mockRestore();
  });

  it('dies when REPO_HOME is not cloned', async () => {
    // Point NOMAD_REPO at a path that does not exist.
    const originalNomadRepo = process.env.NOMAD_REPO;
    process.env.NOMAD_REPO = join(tmpdir(), 'nomad-allow-no-repo-' + Date.now());
    vi.resetModules();

    const { cmdAllow } = await import('./allow.ts');
    expect(() => cmdAllow(['a:b:1'])).toThrow();

    if (originalNomadRepo === undefined) {
      delete process.env.NOMAD_REPO;
    } else {
      process.env.NOMAD_REPO = originalNomadRepo;
    }
  });

  it('writes nothing when any fingerprint in the batch is invalid', async () => {
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((_code?: string | number | null) => {
        throw new Error('process.exit called');
      });
    const { cmdAllow } = await import('./allow.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');

    // A valid fingerprint precedes an invalid one; the batch validates fully
    // before any write, so a single bad value blocks the entire batch.
    writeFileSync(ignPath, '', 'utf8');

    expect(() => cmdAllow(['a:b:1', 'bad\nvalue', 'c:d:2'])).toThrow('process.exit called');

    const lines = readFileSync(ignPath, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0);
    // Validate-all-then-write: neither valid value is written when one is bad.
    expect(lines).not.toContain('a:b:1');
    expect(lines).not.toContain('c:d:2');

    exitSpy.mockRestore();
  });
});
