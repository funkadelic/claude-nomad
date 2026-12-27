/**
 * Caller-level tests for the progress lines shown while push applies the leak
 * recovery choices: the re-scan after every resolution mode, and the Redact step.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EXIT } from '../../../core/exit-codes.ts';
import type { Rewrites } from '../../../sync/remap.base.ts';
import type * as spinnerModule from '../../../render/spinner.ts';
import type * as utilsFsModule from '../../../core/utils.fs.ts';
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
        gitCaptureRaw: () => '',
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

  it('shows no done line when the re-scan crashes', async () => {
    const { resolveLeakFindings } = await import('./recovery.ts');
    await expect(
      resolveLeakFindings(leakVerdict([makeFinding()]), 'ts', map, {
        isTTYCheck: () => true,
        makePrompt: () => () => Promise.resolve('a'),
        printLegend: vi.fn(),
        scanVerdict: scanReturning(leakVerdict([])),
      }),
    ).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
    expect(events).toContain('Re-scanning for secrets...\n');
    expect(events.join('|')).not.toContain('Re-scanning for secrets done');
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

// ---------------------------------------------------------------------------
// Redact step
// ---------------------------------------------------------------------------

const ERASE_LINE = '\r\x1b[K';
const SECRET = 'real-secret-value';

describe('redact progress', () => {
  let testHome: string;
  let events: string[];
  let workerTexts: string[];
  let workersCreated: number;
  const saved: Record<string, string | undefined> = {};
  const map: PathMap = {
    projects: { myproject: { 'test-host': '/home/norm/git/myproject' } },
  };
  /** Clock far enough ahead to pass the active-session guard. */
  const farFuture = (): number => Date.now() + 10 * 60 * 1000;

  beforeEach(() => {
    for (const k of ['HOME', 'NOMAD_REPO', 'NOMAD_HOST', 'CI']) saved[k] = process.env[k];
    testHome = mkdtempSync(join(tmpdir(), 'nomad-redact-progress-'));
    process.env.HOME = testHome;
    process.env.NOMAD_REPO = testHome;
    process.env.NOMAD_HOST = 'test-host';
    process.env.CI = '1';
    events = [];
    workerTexts = [];
    workersCreated = 0;
    vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
      events.push(`err:${String(s)}`);
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => {
      events.push(`log:${String(m)}`);
    });
    vi.spyOn(console, 'error').mockImplementation((m: unknown) => {
      events.push(`err:${String(m)}`);
    });
    vi.resetModules();
    // The sync repo here is no git repo.
    vi.doMock('../../redact/stored.ts', () => ({ storedForms: () => () => undefined }));
    vi.doMock('../../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitOrFatal: vi.fn(), gitCaptureRaw: () => '' };
    });
    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn() };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../render/spinner.ts');
    vi.doUnmock('../../../core/utils.ts');
    vi.doUnmock('../../redact/stored.ts');
    vi.doUnmock('../../../core/utils.fs.ts');
    rmSync(testHome, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** Route the real spinner through a fake terminal and a recording fake worker. */
  function useAnimatedSpinner(): void {
    vi.doMock('../../../render/spinner.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof spinnerModule>();
      return {
        ...actual,
        withSpinner: <T>(label: string, fn: (sp: spinnerModule.SpinnerHandle) => T): T =>
          actual.withSpinner(label, fn, {
            isTTYCheck: () => true,
            env: {},
            out: { write: (s: string) => void events.push(`out:${s}`) },
            makeWorker: () => {
              workersCreated += 1;
              return {
                postMessage: (m: unknown) => {
                  const text = (m as { text?: string }).text;
                  if (text === undefined) return;
                  workerTexts.push(text);
                  events.push(`worker:${text}`);
                },
                terminate: vi.fn(),
                unref: vi.fn(),
              };
            },
          }),
      };
    });
  }

  /** Create a mapped session: a transcript with the secret plus two files under `sid123/`. */
  function makeSession(): { transcript: string } {
    const projectsDir = join(testHome, '.claude', 'projects', '-home-norm-git-myproject');
    mkdirSync(join(projectsDir, 'sid123', 'subagents'), { recursive: true });
    writeFileSync(join(testHome, 'path-map.json'), JSON.stringify(map));
    const transcript = join(projectsDir, 'sid123.jsonl');
    writeFileSync(transcript, `{"text":"${SECRET}"}\n`);
    writeFileSync(join(projectsDir, 'sid123', 'subagents', 'agent-1.jsonl'), '{"text":"ok"}\n');
    writeFileSync(join(projectsDir, 'sid123', 'subagents', 'agent-2.jsonl'), '{"text":"ok"}\n');
    return { transcript };
  }

  /** Plant a staged copy with other content, and make `scan` throw on it. */
  function failingOnStaged(scan: (p: string) => Finding[]): (p: string) => Finding[] {
    const staged = join(testHome, 'shared', 'projects', 'myproject', 'sid123.jsonl');
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, 'theirs');
    return (p) => {
      if (p === staged) throw new Error('disk full');
      return scan(p);
    };
  }

  /** A scan seam that reports `match` in `target` and nothing elsewhere. */
  function scanHit(target: string, match = SECRET): (p: string) => Finding[] {
    return (p) =>
      p === target ? [{ ...makeFinding(), File: p, Match: match, Fingerprint: 'fp-local' }] : [];
  }

  /** Index of the first recorded event matching `pred`, or -1. */
  const idx = (pred: (e: string) => boolean): number => events.findIndex(pred);
  /** Index of the check-mark line for `label`, or -1. */
  const doneIdx = (label: string): number => idx((e) => e.includes(`${label} (`));

  it('counts files while redacting, then shows the done lines in order (interactive)', async () => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { resolveLeakFindings } = await import('./recovery.ts');
    const rewrites: Rewrites = new Map();
    await resolveLeakFindings(leakVerdict([makeFinding()]), 'ts', map, {
      isTTYCheck: () => true,
      makePrompt: () => () => Promise.resolve('r'),
      rewrites,
      printLegend: vi.fn(),
      nowMs: farFuture,
      scan: scanHit(transcript),
      scanVerdict: () => CLEAN,
    });
    expect([...rewrites.keys()]).toEqual([transcript]);
    const counts = workerTexts.filter((t) => t.includes('scanning file'));
    expect(counts.map((t) => t.replace('\x1b[K', ''))).toEqual([
      'Redacting secrets  scanning file 1/3',
      'Redacting secrets  scanning file 2/3',
      'Redacting secrets  scanning file 3/3',
    ]);
    expect(workerTexts.some((t) => /sid123|jsonl|agent-|nomad-redact/.test(t))).toBe(false);
    expect(doneIdx('Redacting secrets')).toBeGreaterThan(-1);
    expect(doneIdx('Redacting secrets')).toBeLessThan(doneIdx('Re-scanning for secrets'));
  });

  it('prints plain start and done lines for both steps, with no per-file lines', async () => {
    const { transcript } = makeSession();
    const { resolveLeakFindings } = await import('./recovery.ts');
    await resolveLeakFindings(leakVerdict([makeFinding()]), 'ts', map, {
      isTTYCheck: () => true,
      makePrompt: () => () => Promise.resolve('r'),
      printLegend: vi.fn(),
      nowMs: farFuture,
      scan: scanHit(transcript),
      scanVerdict: () => CLEAN,
    });
    const err = events.filter((e) => e.startsWith('err:')).join('');
    expect(err).toContain('Redacting secrets...\n');
    expect(err).toContain('Redacting secrets done (');
    expect(err).toContain('Re-scanning for secrets...\n');
    expect(err).toContain('Re-scanning for secrets done (');
    expect(err).not.toContain('scanning file');
    expect(err).not.toContain('\x1b');
    expect(err).not.toContain('\r');
  });

  it('shows both steps under --redact-all', async () => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { resolveLeakFindings } = await import('./recovery.ts');
    await resolveLeakFindings(leakVerdict([makeFinding()]), 'ts', map, {
      redactAll: true,
      nowMs: farFuture,
      scan: scanHit(transcript),
      scanVerdict: () => CLEAN,
    });
    expect(doneIdx('Redacting secrets')).toBeGreaterThan(-1);
    expect(doneIdx('Redacting secrets')).toBeLessThan(doneIdx('Re-scanning for secrets'));
  });

  it.each([
    ['a failed transcript scan', (t: string) => (p: string) => (p === t ? null : [])],
    [
      'a failed session file scan',
      (_t: string) => (p: string) => (p.endsWith('agent-2.jsonl') ? null : []),
    ],
    ['nothing found', (_t: string) => () => []],
  ])('ends %s with no check mark, and clears the line before the refusal', async (_n, mk) => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { applyRedact } = await import('./redact.ts');
    const ok = applyRedact(makeFinding(), 'ts', map, farFuture, mk(transcript));
    expect(ok).toBe(false);
    expect(doneIdx('Redacting secrets')).toBe(-1);
    const clear = idx((e) => e === `out:${ERASE_LINE}`);
    const refusal = idx((e) => e.startsWith('log:'));
    expect(clear).toBeGreaterThan(-1);
    expect(clear).toBeLessThan(refusal);
  });

  it('warns about an unlocated finding after the spinner line, which has no check mark', async () => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { applyRedact } = await import('./redact.ts');
    const ok = applyRedact(makeFinding(), 'ts', map, farFuture, scanHit(transcript, 'not-in-file'));
    expect(ok).toBe(false);
    const warning = idx((e) => e.includes('no redaction applied'));
    expect(warning).toBeGreaterThan(-1);
    expect(doneIdx('Redacting secrets')).toBe(-1);
    expect(idx((e) => e === `out:${ERASE_LINE}`)).toBeLessThan(warning);
  });

  it('escapes a newline in the file name of the no-redaction warning', async () => {
    const { transcript } = makeSession();
    const { redactLocalFile } = await import('./redact-file.ts');
    const scan = scanHit(transcript, 'not-in-file');
    redactLocalFile(
      { path: transcript, stagedRel: 'shared/x.md', label: 'a\nb.md', ts: 'ts' },
      scan,
    );
    const warning = String.raw`no redaction applied to a\u000ab.md:`;
    expect(idx((e) => e.includes(warning))).toBeGreaterThan(-1);
  });

  it('shows no check mark when redacting the staged copy fails', async () => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { applyRedact } = await import('./redact.ts');
    const scan = failingOnStaged(scanHit(transcript));
    expect(() => applyRedact(makeFinding(), 'ts', map, farFuture, scan)).toThrow('disk full');
    expect(doneIdx('Redacting secrets')).toBe(-1);
    expect(idx((e) => e === `out:${ERASE_LINE}`)).toBeGreaterThan(-1);
  });

  it('still prints a held warning when a later write fails', async () => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { applyRedact } = await import('./redact.ts');
    const scan = failingOnStaged(scanHit(transcript, 'not-in-file'));
    expect(() => applyRedact(makeFinding(), 'ts', map, farFuture, scan)).toThrow('disk full');
    expect(idx((e) => e.includes('no redaction applied'))).toBeGreaterThan(-1);
    expect(doneIdx('Redacting secrets')).toBe(-1);
  });

  it('refuses an active session without starting a spinner', async () => {
    useAnimatedSpinner();
    const { transcript } = makeSession();
    const { applyRedact } = await import('./redact.ts');
    const ok = applyRedact(makeFinding(), 'ts', map, () => Date.now(), scanHit(transcript));
    expect(ok).toBe(false);
    expect(workersCreated).toBe(0);
  });

  describe.each([
    ['memory file', 'memory'],
    ['skill file', 'skill'],
  ] as const)('%s', (_name, kind) => {
    /** Create the local file, return a trigger finding and the redact call. */
    async function setup(): Promise<{
      local: string;
      call: (scan: (p: string) => Finding[] | null) => boolean;
    }> {
      const dir =
        kind === 'memory'
          ? join(testHome, '.claude', 'projects', '-home-norm-git-myproject', 'memory')
          : join(testHome, '.claude', 'skills', 'myskill');
      mkdirSync(dir, { recursive: true });
      const local = join(dir, kind === 'memory' ? 'note.md' : 'SKILL.md');
      writeFileSync(local, `${SECRET}\n`);
      if (kind === 'memory') {
        const { applyMemoryRedact } = await import('./memory.ts');
        const f = makeFinding({ File: 'shared/projects/myproject/memory/note.md' });
        return { local, call: (scan) => applyMemoryRedact(f, 'ts', map, scan) };
      }
      const { applySkillRedact } = await import('./skills.ts');
      const f = makeFinding({ File: 'shared/skills/myskill/SKILL.md' });
      return { local, call: (scan) => applySkillRedact(f, 'ts', scan) };
    }

    it('shows no check mark when redacting the staged copy fails', async () => {
      useAnimatedSpinner();
      const { local, call } = await setup();
      writeFileSync(join(testHome, 'shared'), 'a file, not a folder');
      expect(call(scanHit(local))).toBe(false);
      expect(readFileSync(local, 'utf8')).toContain(SECRET);
      expect(doneIdx('Redacting secrets')).toBe(-1);
    });

    it.each([
      ['a hit', true, (l: string) => scanHit(l)],
      ['a failed scan', false, () => () => null],
      ['an empty scan', false, () => () => []],
    ])('shows a check mark only for %s', async (_n, expected, mk) => {
      useAnimatedSpinner();
      const { local, call } = await setup();
      expect(call(mk(local))).toBe(expected);
      expect(doneIdx('Redacting secrets') > -1).toBe(expected);
      expect(workerTexts.some((t) => t.includes('scanning file 1/1'))).toBe(true);
    });
  });
});
