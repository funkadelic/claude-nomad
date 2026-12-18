/**
 * Caller-level tests for the progress lines shown while push applies the leak
 * recovery choices: the re-scan after every resolution mode, and the Redact step.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EXIT } from '../../../core/exit-codes.ts';
import type * as utilsModule from '../../../core/utils.ts';
import type { PathMap } from '../../../core/config.ts';
import type { Finding } from '../gitleaks.scan.ts';
import type { LeakVerdict } from '../leak-verdict.ts';

/**
 * Build a gitleaks finding for a session transcript.
 *
 * @param over Fields to override on the default finding.
 * @returns A finding whose fingerprint is unique per rule and line.
 */
function makeFinding(over: Partial<Finding> = {}): Finding {
  return {
    RuleID: 'github-pat',
    File: 'shared/projects/myproject/sid123.jsonl',
    StartLine: 1,
    StartColumn: 9,
    EndColumn: 25,
    Match: 'REDACTED',
    Fingerprint: 'shared/projects/myproject/sid123.jsonl:github-pat:1',
    ...over,
  };
}

/**
 * Build a leaking verdict that carries the given findings.
 *
 * @param findings Findings the recovery menu will resolve.
 * @returns A leak verdict.
 */
function leakVerdict(findings: Finding[]): LeakVerdict {
  return { leak: true, verdictRow: 'leak', recovery: 'recover', findings };
}

const CLEAN: LeakVerdict = { leak: false, verdictRow: 'clean', recovery: null, findings: [] };

describe('recovery re-scan progress', () => {
  let testHome: string;
  let events: string[];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ['HOME', 'NOMAD_REPO', 'NOMAD_HOST', 'CI']) saved[k] = process.env[k];
    testHome = mkdtempSync(join(tmpdir(), 'nomad-progress-'));
    process.env.HOME = testHome;
    process.env.NOMAD_REPO = testHome;
    process.env.NOMAD_HOST = 'test-host';
    process.env.CI = '1';
    events = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
      events.push(String(s));
      return true;
    });
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.resetModules();
    vi.doMock('../../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitOrFatal: vi.fn((args: readonly string[]) => {
          events.push(`git ${args.join(' ')}`);
        }),
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.ts');
    rmSync(testHome, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** Scan seam that records its call and returns `verdict`. */
  const scanReturning = (verdict: LeakVerdict) => (): LeakVerdict => {
    events.push('scanVerdict');
    return verdict;
  };

  const map: PathMap = { projects: {} };

  it('shows the re-scan around the git add and scan after an interactive Allow', async () => {
    const { resolveLeakFindings } = await import('./recovery.ts');
    await resolveLeakFindings(leakVerdict([makeFinding()]), 'ts', map, {
      isTTYCheck: () => true,
      makePrompt: () => () => Promise.resolve('a'),
      printLegend: vi.fn(),
      scanVerdict: scanReturning(CLEAN),
    });
    const text = events.join('|');
    const start = events.findIndex((e) => e === 'Re-scanning for secrets...\n');
    const add = events.indexOf('git add -A');
    const scan = events.indexOf('scanVerdict');
    const done = events.findIndex((e) => e.startsWith('Re-scanning for secrets done ('));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(add);
    expect(add).toBeLessThan(scan);
    expect(scan).toBeLessThan(done);
    expect(text).not.toContain('Redacting secrets');
  });

  it.each([
    ['redactAll', { redactAll: true }, []],
    ['allowAll', { allowAll: true }, [makeFinding()]],
    ['allowRule', { allowRule: 'github-pat' }, [makeFinding()]],
  ] as const)('shows the re-scan under %s', async (_name, mode, findings) => {
    const { resolveLeakFindings } = await import('./recovery.ts');
    await resolveLeakFindings(leakVerdict([...findings]), 'ts', map, {
      ...mode,
      scanVerdict: scanReturning(CLEAN),
    });
    expect(events).toContain('Re-scanning for secrets...\n');
    expect(events.some((e) => e.startsWith('Re-scanning for secrets done ('))).toBe(true);
    expect(events.join('|')).not.toContain('Redacting secrets');
  });

  it('still blocks when the re-scan leaks, and prints no clean text', async () => {
    const { resolveLeakFindings } = await import('./recovery.ts');
    const finding = makeFinding();
    await expect(
      resolveLeakFindings(leakVerdict([finding]), 'ts', map, {
        allowAll: true,
        scanVerdict: scanReturning(leakVerdict([finding])),
      }),
    ).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
    const text = events.join('|');
    expect(text).not.toContain('no leaks');
    expect(text).not.toContain('clean');
  });
});
