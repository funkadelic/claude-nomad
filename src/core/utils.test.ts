import { hostname } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type * as cpModule from 'node:child_process';

/**
 * Core utils.ts coverage: the symbols that STAY in core after the fs/json/
 * lockfile split (HOST resolution from config, and the git wrapper
 * gitOrFatal). The moved helpers are covered by utils.fs.test.ts,
 * utils.fs.backup.test.ts, utils.json.test.ts, utils.lockfile.test.ts, and
 * utils.lockfile.recovery.test.ts. gitOrFatal/NomadFatal load from ./utils.ts.
 */

describe('HOST resolution', () => {
  const originalNomadHost = process.env.NOMAD_HOST;

  function restoreNomadHost(): void {
    if (originalNomadHost === undefined) {
      delete process.env.NOMAD_HOST;
    } else {
      process.env.NOMAD_HOST = originalNomadHost;
    }
  }

  it('uses NOMAD_HOST when set to a non-empty string', async () => {
    process.env.NOMAD_HOST = 'test-host';
    try {
      vi.resetModules();
      const config = await import('./config.ts');
      expect(config.HOST).toBe('test-host');
    } finally {
      restoreNomadHost();
    }
  });

  it('falls back to hostname() when NOMAD_HOST is unset', async () => {
    delete process.env.NOMAD_HOST;
    try {
      vi.resetModules();
      const config = await import('./config.ts');
      expect(config.HOST).toBe(hostname().toLowerCase());
    } finally {
      restoreNomadHost();
    }
  });

  it('falls back to hostname() when NOMAD_HOST is empty string', async () => {
    process.env.NOMAD_HOST = '';
    try {
      vi.resetModules();
      const config = await import('./config.ts');
      expect(config.HOST).toBe(hostname().toLowerCase());
    } finally {
      restoreNomadHost();
    }
  });
});

describe('NomadFatal / die exit-code classification', () => {
  it('NomadFatal without an explicit code defaults to EXIT.GENERIC_FAILURE', async () => {
    const { NomadFatal } = await import('./utils.ts');
    const { EXIT } = await import('./exit-codes.ts');
    const err = new NomadFatal('boom');
    expect(err.code).toBe(EXIT.GENERIC_FAILURE);
  });

  it('NomadFatal with an explicit code exposes exactly that code', async () => {
    const { NomadFatal } = await import('./utils.ts');
    const { EXIT } = await import('./exit-codes.ts');
    const err = new NomadFatal('conflict', { code: EXIT.CONFLICT });
    expect(err.code).toBe(EXIT.CONFLICT);
  });

  it('die without opts throws a NomadFatal defaulting to EXIT.GENERIC_FAILURE', async () => {
    const { die, NomadFatal } = await import('./utils.ts');
    const { EXIT } = await import('./exit-codes.ts');
    try {
      die('boom');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(NomadFatal);
      expect((err as InstanceType<typeof NomadFatal>).code).toBe(EXIT.GENERIC_FAILURE);
    }
  });

  it('die with an explicit code throws a NomadFatal carrying that code', async () => {
    const { die, NomadFatal } = await import('./utils.ts');
    const { EXIT } = await import('./exit-codes.ts');
    try {
      die('leak blocked', { code: EXIT.LEAK_BLOCKED });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(NomadFatal);
      expect((err as InstanceType<typeof NomadFatal>).code).toBe(EXIT.LEAK_BLOCKED);
    }
  });
});

describe('ProcessExit / isProcessExit', () => {
  it('ProcessExit carries the code and embeds it in an exit:<code> message', async () => {
    const { ProcessExit } = await import('./utils.ts');
    const err = new ProcessExit(2);
    expect(err.code).toBe(2);
    expect(err.name).toBe('ProcessExit');
    expect(err.message).toBe('exit:2');
  });

  it('isProcessExit is true for a ProcessExit instance', async () => {
    const { ProcessExit, isProcessExit } = await import('./utils.ts');
    expect(isProcessExit(new ProcessExit(1))).toBe(true);
  });

  it('isProcessExit is false for a plain Error and for a NomadFatal', async () => {
    const { isProcessExit, NomadFatal } = await import('./utils.ts');
    expect(isProcessExit(new Error('boom'))).toBe(false);
    expect(isProcessExit(new NomadFatal('nope'))).toBe(false);
  });

  it('isProcessExit rejects a plain Error spoofing the ProcessExit name', async () => {
    const { isProcessExit } = await import('./utils.ts');
    const spoof = new Error('boom');
    spoof.name = 'ProcessExit';
    // The symbol brand, not the mutable name, is what identifies the sentinel,
    // so a renamed plain Error still routes through crash handling.
    expect(isProcessExit(spoof)).toBe(false);
  });

  it('isProcessExit is false for non-object and null values', async () => {
    const { isProcessExit } = await import('./utils.ts');
    expect(isProcessExit('exit:2')).toBe(false);
    expect(isProcessExit(null)).toBe(false);
  });

  it('isProcessExit is false when reading the brand throws (hostile getter)', async () => {
    const { isProcessExit } = await import('./utils.ts');
    // A thrown value could be a Proxy or an object with a throwing getter on
    // the brand key; the guarded read must degrade to false, not abort the
    // crash funnel.
    const hostile: Record<symbol, unknown> = {};
    Object.defineProperty(hostile, Symbol.for('claude-nomad.ProcessExit'), {
      get() {
        throw new Error('trap');
      },
    });
    expect(isProcessExit(hostile)).toBe(false);
  });
});

describe('gitOrFatal (mocked child_process)', () => {
  let stderrSpy: MockInstance<(...args: unknown[]) => boolean>;

  beforeEach(() => {
    vi.resetModules();
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('node:child_process');
  });

  it('returns void when execFileSync succeeds', async () => {
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return { ...actual, execFileSync: vi.fn(() => Buffer.from('')) };
    });
    const { gitOrFatal } = await import('./utils.ts');
    expect(() => gitOrFatal(['pull'], 'git pull', '/tmp')).not.toThrow();
  });

  it('throws NomadFatal with the context message and forwards stderr on failure', async () => {
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => {
          const err = new Error('Command failed') as Error & { stderr?: Buffer };
          err.stderr = Buffer.from('fatal: not a git repository\n');
          throw err;
        }),
      };
    });
    const { gitOrFatal, NomadFatal } = await import('./utils.ts');
    expect(() => gitOrFatal(['status'], 'git status', '/tmp')).toThrow(NomadFatal);
    expect(() => gitOrFatal(['status'], 'git status', '/tmp')).toThrow('git status failed');
    const forwarded = stderrSpy.mock.calls.some((c) =>
      String(c[0]).includes('not a git repository'),
    );
    expect(forwarded).toBe(true);
  });

  it("prints git's error without the password in the remote URL", async () => {
    const { forwardGitStderr } = await import('./utils.ts');
    forwardGitStderr(Buffer.from("fatal: unable to access 'https://me:123/s3cret@host/x.git/'\n"));
    expect(stderrSpy).toHaveBeenCalledWith("fatal: unable to access 'https://host/x.git/'\n");
  });

  it("escapes control characters in git's error but keeps its line breaks and tabs", async () => {
    const { forwardGitStderr } = await import('./utils.ts');
    forwardGitStderr(Buffer.from('remote: a\u001b[2Jb\r\n\tfile\rx\n'));
    expect(stderrSpy).toHaveBeenCalledWith('remote: a\\u001b[2Jb\n\tfile\\u000dx\n');
  });

  it('escapes control characters in every message printer', async () => {
    const utils = await import('./utils.ts');
    const lines: string[] = [];
    for (const name of ['log', 'error'] as const) {
      vi.spyOn(console, name).mockImplementation((s: unknown) => void lines.push(String(s)));
    }
    for (const print of [utils.log, utils.ok, utils.warn, utils.fail, utils.item]) {
      print('name\u001b[2K');
    }
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line).toContain(String.raw`name\u001b[2K`);
      expect(line).not.toContain('\u001b[2K');
    }
  });

  it('throws NomadFatal without writing to stderr when err.stderr is absent', async () => {
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => {
          throw new Error('Command failed');
        }),
      };
    });
    const { gitOrFatal, NomadFatal } = await import('./utils.ts');
    expect(() => gitOrFatal(['push'], 'git push', '/tmp')).toThrow(NomadFatal);
    expect(() => gitOrFatal(['push'], 'git push', '/tmp')).toThrow('git push failed');
    expect(stderrSpy).not.toHaveBeenCalled();
  });
});

describe('item', () => {
  let logSpy: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints a two-space-indented, glyph-less line for the message', async () => {
    const { item } = await import('./utils.ts');
    item('foo');
    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = String(logSpy.mock.calls[0][0]);
    expect(out).toContain('  foo');
    expect(out).not.toContain('ℹ︎');
  });
});

describe('gitCaptureRaw (mocked child_process)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('node:child_process');
  });

  /**
   * Verify gitCaptureRaw returns stdout without trimming (NUL-safe).
   * The critical property: .trim() would corrupt NUL-delimited records
   * from git diff --name-status -z.
   */
  it('returns stdout as-is without trimming (NUL-preserving)', async () => {
    const rawOutput = 'M\0shared/extras/foo/.planning/a.md\0';
    vi.resetModules();
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return { ...actual, execFileSync: vi.fn(() => Buffer.from(rawOutput)) };
    });
    const { gitCaptureRaw } = await import('./utils.ts');
    const result = gitCaptureRaw(['diff', '--name-status', '-z', 'HEAD~1', 'HEAD']);
    expect(result).toBe(rawOutput);
  });

  /**
   * Verify cwd is forwarded to execFileSync so git runs in the repo directory.
   */
  it('passes cwd to execFileSync when provided', async () => {
    vi.resetModules();
    let capturedOpts: unknown;
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof cpModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_cmd: unknown, _args: unknown, opts: unknown) => {
          capturedOpts = opts;
          return Buffer.from('');
        }),
      };
    });
    const { gitCaptureRaw } = await import('./utils.ts');
    gitCaptureRaw(['status'], '/repo/path');
    expect((capturedOpts as { cwd?: string }).cwd).toBe('/repo/path');
  });
});
