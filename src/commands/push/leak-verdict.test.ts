import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { failGlyph, okGlyph } from '../../render/color.ts';
import { EXIT } from '../../core/exit-codes.ts';

import type * as scanModule from './gitleaks.ts';
import type * as checksModule from './checks.ts';

/**
 * Build a minimal `Finding` for a session-path file so `partitionFindings`
 * routes it into the `bySession` bucket.
 *
 * @param sid - The session id embedded in the synthetic file path.
 * @returns A `Finding` whose `File` matches the session-path pattern.
 */
function sessionFinding(sid: string): scanModule.Finding {
  return {
    RuleID: 'generic-api-key',
    File: `shared/projects/foo/${sid}.jsonl`,
    StartLine: 1,
    StartColumn: 1,
    EndColumn: 10,
    Match: 'secret',
    Fingerprint: `fp-${sid}`,
  };
}

/**
 * Build a minimal `Finding` for a non-session file so `partitionFindings`
 * routes it into the `other` bucket (exercising the fallback count path).
 * Takes a fingerprint so callers can build distinct findings that survive the
 * dedupe in `partitionFindings`.
 *
 * @param fp - The synthetic fingerprint (distinct values avoid dedupe collapse).
 * @returns A `Finding` whose `File` does NOT match the session-path pattern.
 */
function otherFinding(fp = 'fp-other'): scanModule.Finding {
  return {
    RuleID: 'generic-api-key',
    File: 'shared/other/file.txt',
    StartLine: 3,
    StartColumn: 1,
    EndColumn: 10,
    Match: 'secret',
    Fingerprint: fp,
  };
}

describe('push-leak-verdict: pure row + verdict builders', () => {
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    vi.resetModules();
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.doUnmock('./gitleaks.ts');
    vi.doUnmock('./checks.ts');
  });

  it('noLeaksRow embeds the ok glyph; failRow embeds the fail glyph', async () => {
    const { noLeaksRow, failRow } = await import('./leak-verdict.ts');
    expect(noLeaksRow()).toContain(okGlyph);
    expect(noLeaksRow()).toContain('no leaks');
    expect(failRow('boom')).toContain(failGlyph);
    expect(failRow('boom')).toContain('boom');
  });

  it('leakVerdictRow counts affected sessions when findings match the session path', async () => {
    const { leakVerdictRow } = await import('./leak-verdict.ts');
    const row = leakVerdictRow([sessionFinding('s1'), sessionFinding('s2')]);
    expect(row).toContain(failGlyph);
    expect(row).toContain('gitleaks detected secrets in 2 session transcript(s)');
  });

  it('leakVerdictRow counts distinct non-session locations and says "location(s)"', async () => {
    const { leakVerdictRow } = await import('./leak-verdict.ts');
    const row = leakVerdictRow([otherFinding('a'), otherFinding('b'), otherFinding('c')]);
    expect(row).toContain('gitleaks detected secrets in 3 location(s)');
    expect(row).not.toContain('session transcript');
  });

  it('leakVerdictRow dedupes duplicate findings before counting sessions (count consistency)', async () => {
    // Defect #4: duplicate findings (same Fingerprint) must not inflate the
    // session count in the verdict row. Three copies of the same session finding
    // must report 1 session, not 3.
    const { leakVerdictRow } = await import('./leak-verdict.ts');
    const f = sessionFinding('sid-dup');
    const row = leakVerdictRow([f, f, f]);
    expect(row).toContain('gitleaks detected secrets in 1 session transcript(s)');
  });

  it('verdictFromFindings(null) is a non-leak scan-failed verdict that fails closed to LEAK_BLOCKED', async () => {
    const { verdictFromFindings } = await import('./leak-verdict.ts');
    const v = verdictFromFindings(null);
    expect(v.leak).toBe(false);
    expect(v.recovery).toBeNull();
    expect(v.verdictRow).toContain('scan failed, no parseable report');
    expect(v.findings).toEqual([]);
    // An unparseable report fails closed with the same LEAK_BLOCKED (5) code the
    // real push uses for an unscannable tree, so `$?` parity holds; it stays
    // leak=false so the dry-run neither throws nor offers a phantom drop hint.
    expect(process.exitCode).toBe(EXIT.LEAK_BLOCKED);
  });

  it('verdictFromFindings([]) is a clean no-leaks verdict and does not set exitCode 1', async () => {
    const { verdictFromFindings } = await import('./leak-verdict.ts');
    const v = verdictFromFindings([]);
    expect(v.leak).toBe(false);
    expect(v.recovery).toBeNull();
    expect(v.verdictRow).toContain('no leaks');
    expect(v.findings).toEqual([]);
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
  });

  it('verdictFromFindings(findings) is a leak verdict with recovery and sets exitCode LEAK_BLOCKED', async () => {
    const { verdictFromFindings } = await import('./leak-verdict.ts');
    const f = sessionFinding('abc');
    const v = verdictFromFindings([f]);
    expect(v.leak).toBe(true);
    expect(v.verdictRow).toContain('gitleaks detected secrets in 1 session transcript(s)');
    expect(v.recovery ?? '').toContain('nomad drop-session abc');
    expect(v.findings).toEqual([f]);
    // A confirmed dry-run leak now exits with the same LEAK_BLOCKED (5) code a
    // real push throws, so a scripted `$? == 5` pre-flight buckets it correctly.
    expect(process.exitCode).toBe(EXIT.LEAK_BLOCKED);
  });

  it('verdictScanError is a non-leak ✗ verdict that sets exitCode 1', async () => {
    const { verdictScanError } = await import('./leak-verdict.ts');
    const v = verdictScanError('scan error (git or gitleaks not on PATH)');
    expect(v.leak).toBe(false);
    expect(v.recovery).toBeNull();
    expect(v.verdictRow).toContain('scan error');
    expect(v.findings).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe('push-leak-verdict: scanPushVerdict (real-push scan path)', () => {
  let originalExitCode: typeof process.exitCode;
  let errSpy: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    vi.resetModules();
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.doUnmock('./gitleaks.ts');
    vi.doUnmock('./checks.ts');
  });

  it('returns a clean no-leaks verdict when the staged scan finds nothing', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: vi.fn((): scanModule.Finding[] | null => []) };
    });
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    const v = scanPushVerdict('/repo');
    expect(v.leak).toBe(false);
    expect(v.recovery).toBeNull();
    expect(v.verdictRow).toContain('no leaks');
    expect(v.findings).toEqual([]);
  });

  it('returns a leak verdict (✗ row + recovery body) when the staged scan finds secrets', async () => {
    const f = sessionFinding('zzz');
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => [f]),
      };
    });
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    const v = scanPushVerdict('/repo');
    expect(v.leak).toBe(true);
    expect(v.verdictRow).toContain('gitleaks detected secrets in 1 session transcript(s)');
    expect(v.recovery ?? '').toContain('nomad drop-session zzz');
    expect(v.findings).toEqual([f]);
  });

  it('ignores findings in gsd files and keeps the rest', async () => {
    const mine = [
      'shared/hooks/my-hook.js',
      'shared/commands/gsd-x.md',
      'shared/agents/lib/x.md',
      'shared/extras/p/.claude/hooks/gsd-x.js',
    ].map((File) => ({ ...otherFinding(`fp-${File}`), File }));
    const gsd = ['shared/hooks/gsd-a.js', 'shared/agents/gsd-b.md', 'shared/hooks/lib/c.js'].map(
      (File) => ({ ...otherFinding(`fp-${File}`), File }),
    );
    let found: scanModule.Finding[] = [...gsd, ...mine];
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: vi.fn((): scanModule.Finding[] | null => found) };
    });
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    expect(scanPushVerdict('/repo').findings).toEqual(mine);
    found = gsd;
    expect(scanPushVerdict('/repo')).toMatchObject({ leak: false, findings: [] });
  });

  it('returns a leak verdict with the scan-failed recovery string on a null report', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: vi.fn((): scanModule.Finding[] | null => null) };
    });
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    const v = scanPushVerdict('/repo');
    expect(v.leak).toBe(true);
    expect(v.verdictRow).toContain('scan failed, no parseable report');
    expect(v.recovery ?? '').toContain('gitleaks scan failed: no parseable JSON report');
    expect(v.findings).toEqual([]);
  });

  it('maps an ENOENT scan throw to the install-hint recovery as a leak verdict', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          throw Object.assign(new Error('spawn gitleaks ENOENT'), { code: 'ENOENT' });
        }),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof checksModule>();
      return {
        ...actual,
        gitleaksInstallHint: vi.fn(() => 'install gitleaks: brew install gitleaks'),
      };
    });
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    const v = scanPushVerdict('/repo');
    expect(v.leak).toBe(true);
    expect(v.verdictRow).toContain('gitleaks not found');
    expect(v.recovery ?? '').toContain('install gitleaks');
    expect(v.findings).toEqual([]);
  });

  it('rethrows a non-ENOENT scan error (e.g. a TypeError) unchanged', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          throw new TypeError('synthetic non-ENOENT failure');
        }),
      };
    });
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    expect(() => scanPushVerdict('/repo')).toThrow(TypeError);
    // Sanity: the spy exists so console.error is suppressed in the suite.
    expect(errSpy).toBeDefined();
  });
});

describe('withUnsentLeak', () => {
  const exitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = exitCode;
  });
  const clean = { leak: false, verdictRow: 'no leaks', recovery: null, findings: [] };

  it('leaves the verdict as it is without a reason', async () => {
    const { withUnsentLeak } = await import('./leak-verdict.ts');
    expect(withUnsentLeak(clean, null)).toBe(clean);
    expect(process.exitCode).toBe(exitCode);
  });

  it('never leaves a clean row above the reason, and exits as for a leak', async () => {
    const { withUnsentLeak } = await import('./leak-verdict.ts');
    const verdict = withUnsentLeak(clean, 'by hand');
    expect(verdict.verdictRow).toContain('commits that were not sent yet would stop the push');
    expect(verdict.recovery).toBe('by hand');
    expect(process.exitCode).toBe(EXIT.LEAK_BLOCKED);
  });

  it('keeps what the preview found', async () => {
    const { withUnsentLeak } = await import('./leak-verdict.ts');
    const found = { leak: true, verdictRow: 'leak', recovery: 'body', findings: [] };
    expect(withUnsentLeak(found, 'by hand')).toMatchObject({
      verdictRow: 'leak',
      recovery: 'body\n\nby hand',
    });
  });
});
