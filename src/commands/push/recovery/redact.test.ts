import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as utilsModule from '../../../core/utils.ts';
import type * as utilsFsModule from '../../../core/utils.fs.ts';
import type { PathMap } from '../../../core/config.ts';
import type { Finding, ScanFileOptions } from '../gitleaks.scan.ts';

/**
 * Build a fixture: main transcript + optional subagents dir under a temp
 * CLAUDE_HOME. Returns paths + far-future clock so tests bypass the
 * live-session guard by default.
 */
function makeSubtreeFixture(testHome: string): {
  projectsDir: string;
  transcriptPath: string;
  sessionDir: string;
  farFuture: number;
  map: PathMap;
} {
  const claudeHome = join(testHome, '.claude');
  const projectsDir = join(claudeHome, 'projects', '-home-norm-git-myproject');
  mkdirSync(projectsDir, { recursive: true });
  const transcriptPath = join(projectsDir, 'sid123.jsonl');
  writeFileSync(transcriptPath, '{"text":"real-secret-value"}\n');
  const sessionDir = join(projectsDir, 'sid123');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(testHome, 'path-map.json'),
    JSON.stringify({ projects: { myproject: { 'test-host': '/home/norm/git/myproject' } } }),
  );
  const map: PathMap = {
    projects: { myproject: { 'test-host': '/home/norm/git/myproject' } },
  };
  return {
    projectsDir,
    transcriptPath,
    sessionDir,
    farFuture: Date.now() + 10 * 60 * 1000,
    map,
  };
}

// ---------------------------------------------------------------------------
// applyRedact: subagent-only secret is redacted and whole subtree is staged
// ---------------------------------------------------------------------------

describe('applyRedact: subagent-only secret is redacted and whole subtree is staged', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-redact-sub-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('redacts agent-2.jsonl when the secret is ONLY in the subagent and leaves the other staged files alone', async () => {
    const { projectsDir, transcriptPath, sessionDir, farFuture, map } =
      makeSubtreeFixture(testHome);

    // Set up subagents dir with two agent files.
    const subagentsDir = join(sessionDir, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    const agent1Path = join(subagentsDir, 'agent-1.jsonl');
    const agent2Path = join(subagentsDir, 'agent-2.jsonl');
    writeFileSync(agent1Path, '{"text":"clean"}\n');
    writeFileSync(agent2Path, '{"text":"real-secret-value"}\n');
    // Also write main transcript without the secret.
    writeFileSync(transcriptPath, '{"text":"main-clean"}\n');

    // The copies push staged.
    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    cpSync(projectsDir, stagedProjectDir, { recursive: true });
    // Another machine's newer version, which push kept.
    const newer = '{"text":"main-clean"}\n{"text":"theirs"}\n';
    writeFileSync(join(stagedProjectDir, 'sid123.jsonl'), newer);
    // A file that is not part of this push.
    rmSync(join(stagedProjectDir, 'sid123', 'subagents', 'agent-1.jsonl'));

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    // The trigger finding points at the subagent in the staged tree.
    const trigger: Finding = {
      RuleID: 'test-rule',
      File: `shared/projects/myproject/sid123/subagents/agent-2.jsonl`,
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp1',
    };

    // Scan returns the real secret only for agent-2.jsonl; [] for everything else.
    const stagedRels = new Map<string, string | undefined>();
    const fakeScan = (p: string, opts?: ScanFileOptions): Finding[] => {
      stagedRels.set(p, opts?.stagedRel);
      if (p === agent2Path) {
        return [
          {
            RuleID: 'test-rule',
            File: p,
            StartLine: 1,
            StartColumn: 9,
            EndColumn: 25,
            Match: 'real-secret-value',
            Fingerprint: 'fp1',
          },
        ];
      }
      return [];
    };

    const result = applyRedact(trigger, 'ts-x', map, () => farFuture, fakeScan);

    expect(result).toBe(true);
    // Each file is re-scanned at the logical staged path push uses.
    const stagedBase = join('shared', 'projects', 'myproject');
    expect(stagedRels.get(transcriptPath)).toBe(join(stagedBase, 'sid123.jsonl'));
    expect(stagedRels.get(agent2Path)).toBe(
      join(stagedBase, 'sid123', 'subagents', 'agent-2.jsonl'),
    );
    // agent-2 must have been redacted.
    const agent2Written = readFileSync(agent2Path, 'utf8');
    expect(agent2Written).toContain('[REDACTED:test-rule]');
    expect(agent2Written).not.toContain('real-secret-value');
    expect(readFileSync(join(stagedProjectDir, 'sid123.jsonl'), 'utf8')).toBe(newer);
    expect(existsSync(join(stagedProjectDir, 'sid123', 'subagents', 'agent-1.jsonl'))).toBe(false);
    // The agent-2 staged copy must exist.
    const stagedAgent2 = join(stagedProjectDir, 'sid123', 'subagents', 'agent-2.jsonl');
    expect(existsSync(stagedAgent2)).toBe(true);
    const stagedAgent2Content = readFileSync(stagedAgent2, 'utf8');
    expect(stagedAgent2Content).toContain('[REDACTED:test-rule]');
    expect(stagedAgent2Content).not.toContain('real-secret-value');
    void projectsDir; // keep fixture in scope to avoid unused-variable lint
  });
});

// ---------------------------------------------------------------------------
// applyRedact: live-session guard fires on newest subagent mtime
// ---------------------------------------------------------------------------

describe('applyRedact: live-session guard fires on newest subagent mtime', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-redact-live-sub-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    vi.doUnmock('../../../core/utils.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('returns false and writes nothing when agent file is within 5 minutes even if main is old', async () => {
    const { transcriptPath, sessionDir, map } = makeSubtreeFixture(testHome);

    const subagentsDir = join(sessionDir, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    const agentPath = join(subagentsDir, 'agent-1.jsonl');
    writeFileSync(agentPath, '{"text":"clean"}\n');

    const backupSpy = vi.fn();
    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: backupSpy };
    });

    const { applyRedact } = await import('./redact.ts');

    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid123/subagents/agent-1.jsonl',
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp1',
    };

    const originalContent = readFileSync(transcriptPath, 'utf8');
    // Clock is 1 second after the agent file's mtime -> within 5-minute threshold.
    const liveClock = () => statSync(agentPath).mtimeMs + 1000;

    const result = applyRedact(trigger, 'ts-x', map, liveClock);

    expect(result).toBe(false);
    expect(backupSpy).not.toHaveBeenCalled();
    expect(readFileSync(transcriptPath, 'utf8')).toBe(originalContent);
  });
});

// ---------------------------------------------------------------------------
// applyRedact: .meta.json is copied but not redacted
// ---------------------------------------------------------------------------

describe('applyRedact: .meta.json is copied as-is and never carries [REDACTED:', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-meta-json-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('leaves the staged .meta.json unchanged', async () => {
    const { projectsDir, transcriptPath, sessionDir, farFuture, map } =
      makeSubtreeFixture(testHome);
    writeFileSync(transcriptPath, '{"text":"main-clean"}\n');

    const subagentsDir = join(sessionDir, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    const agentPath = join(subagentsDir, 'agent-1.jsonl');
    const metaPath = join(subagentsDir, 'agent-1.meta.json');
    writeFileSync(agentPath, '{"text":"real-secret-value"}\n');
    writeFileSync(metaPath, '{"metadata":"original"}\n');

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    cpSync(projectsDir, stagedProjectDir, { recursive: true });

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid123/subagents/agent-1.jsonl',
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp1',
    };

    const fakeScan = (p: string): Finding[] => {
      if (p === agentPath) {
        return [
          {
            RuleID: 'test-rule',
            File: p,
            StartLine: 1,
            StartColumn: 9,
            EndColumn: 25,
            Match: 'real-secret-value',
            Fingerprint: 'fp1',
          },
        ];
      }
      return [];
    };

    const result = applyRedact(trigger, 'ts-x', map, () => farFuture, fakeScan);
    expect(result).toBe(true);

    const stagedMeta = join(stagedProjectDir, 'sid123', 'subagents', 'agent-1.meta.json');
    expect(existsSync(stagedMeta)).toBe(true);
    // It must never carry [REDACTED: in its content.
    const metaContent = readFileSync(stagedMeta, 'utf8');
    expect(metaContent).not.toContain('[REDACTED:');
    expect(metaContent).toContain('original');
  });
});

// ---------------------------------------------------------------------------
// applyRedact: unsafe logical key is rejected via assertSafeLogical
// ---------------------------------------------------------------------------

describe('applyRedact: assertSafeLogical rejects an unsafe logical key', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-unsafe-logical-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    vi.doUnmock('../../../core/utils.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('throws NomadFatal before any copy when logical key contains path traversal', async () => {
    // Build a real transcript so resolveLiveTranscript can find it.
    const claudeHome = join(testHome, '.claude');
    const encodedDir = join(claudeHome, 'projects', '-home-norm-git-myproject');
    mkdirSync(encodedDir, { recursive: true });
    const transcriptPath = join(encodedDir, 'sid-unsafe.jsonl');
    writeFileSync(transcriptPath, '{"text":"real-secret-value"}\n');
    writeFileSync(
      join(testHome, 'path-map.json'),
      JSON.stringify({ projects: { myproject: { 'test-host': '/home/norm/git/myproject' } } }),
    );

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');
    const { NomadFatal } = await import('../../../core/utils.ts');

    // A map with an unsafe logical key (contains path separator).
    const unsafeMap: PathMap = {
      projects: { '../../escape': { 'test-host': '/home/norm/git/myproject' } },
    };

    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid-unsafe.jsonl',
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp-unsafe',
    };

    const fakeScan = (p: string): Finding[] => {
      if (p === transcriptPath) {
        return [
          {
            RuleID: 'test-rule',
            File: p,
            StartLine: 1,
            StartColumn: 9,
            EndColumn: 25,
            Match: 'real-secret-value',
            Fingerprint: 'fp-unsafe',
          },
        ];
      }
      return [];
    };

    const farFuture = Date.now() + 10 * 60 * 1000;
    expect(() => applyRedact(trigger, 'ts-x', unsafeMap, () => farFuture, fakeScan)).toThrow(
      NomadFatal,
    );
  });
});

// ---------------------------------------------------------------------------
// applyRedact: clean agent (scan returns []) is skipped, not abort
// ---------------------------------------------------------------------------

describe('applyRedact: clean agent file does not abort the whole operation', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-clean-agent-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('redacts both copies when main has findings but agent is clean', async () => {
    const { projectsDir, transcriptPath, sessionDir, farFuture, map } =
      makeSubtreeFixture(testHome);
    // Main has the secret; agent is clean.
    writeFileSync(transcriptPath, '{"text":"real-secret-value"}\n');

    const subagentsDir = join(sessionDir, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    const agentPath = join(subagentsDir, 'agent-1.jsonl');
    writeFileSync(agentPath, '{"text":"clean"}\n');

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    cpSync(projectsDir, stagedProjectDir, { recursive: true });

    const backupSpy = vi.fn();
    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: backupSpy, freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp1',
    };

    // Main scan returns a finding; agent scan returns [].
    const fakeScan = (p: string): Finding[] => {
      if (p === transcriptPath) {
        return [
          {
            RuleID: 'test-rule',
            File: p,
            StartLine: 1,
            StartColumn: 9,
            EndColumn: 25,
            Match: 'real-secret-value',
            Fingerprint: 'fp1',
          },
        ];
      }
      return [];
    };

    const result = applyRedact(trigger, 'ts-x', map, () => farFuture, fakeScan);
    expect(result).toBe(true);
    // Main is rewritten.
    const mainContent = readFileSync(transcriptPath, 'utf8');
    expect(mainContent).toContain('[REDACTED:test-rule]');
    // Agent file is unchanged (clean scan, no write).
    expect(readFileSync(agentPath, 'utf8')).toBe('{"text":"clean"}\n');
    expect(readFileSync(join(stagedProjectDir, 'sid123.jsonl'), 'utf8')).toBe(mainContent);
  });
});

// ---------------------------------------------------------------------------
// applyRedact: no subagents dir at all - falls back to main-only behavior
// ---------------------------------------------------------------------------

describe('applyRedact: no subagents dir - works as before (main only)', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-no-subagents-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('returns true when only the main transcript has findings and no session dir exists', async () => {
    const claudeHome = join(testHome, '.claude');
    const projectsDir = join(claudeHome, 'projects', '-home-norm-git-myproject');
    mkdirSync(projectsDir, { recursive: true });
    const transcriptPath = join(projectsDir, 'sid-nodir.jsonl');
    writeFileSync(transcriptPath, '{"text":"real-secret-value"}\n');
    writeFileSync(
      join(testHome, 'path-map.json'),
      JSON.stringify({ projects: { myproject: { 'test-host': '/home/norm/git/myproject' } } }),
    );
    const map: PathMap = {
      projects: { myproject: { 'test-host': '/home/norm/git/myproject' } },
    };
    const farFuture = Date.now() + 10 * 60 * 1000;

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    mkdirSync(stagedProjectDir, { recursive: true });
    cpSync(transcriptPath, join(stagedProjectDir, 'sid-nodir.jsonl'));

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid-nodir.jsonl',
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp1',
    };

    const fakeScan = (p: string): Finding[] => {
      if (p === transcriptPath) {
        return [
          {
            RuleID: 'test-rule',
            File: p,
            StartLine: 1,
            StartColumn: 9,
            EndColumn: 25,
            Match: 'real-secret-value',
            Fingerprint: 'fp1',
          },
        ];
      }
      return [];
    };

    const result = applyRedact(trigger, 'ts-x', map, () => farFuture, fakeScan);
    expect(result).toBe(true);
    const mainContent = readFileSync(transcriptPath, 'utf8');
    expect(mainContent).toContain('[REDACTED:test-rule]');
    expect(readFileSync(join(stagedProjectDir, 'sid-nodir.jsonl'), 'utf8')).toBe(mainContent);
  });
});

// ---------------------------------------------------------------------------
// applyRedact: secret in tool-results/*.txt is redacted (regression coverage)
// ---------------------------------------------------------------------------

describe('applyRedact: secret in tool-results/*.txt is staged as scrubbed', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-toolresults-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('staged tool-results/x.txt does not contain the secret after applyRedact', async () => {
    const { projectsDir, transcriptPath, sessionDir, farFuture, map } =
      makeSubtreeFixture(testHome);

    // Main transcript is clean; secret is ONLY in tool-results/x.txt.
    writeFileSync(transcriptPath, '{"text":"main-clean"}\n');

    const toolResultsDir = join(sessionDir, 'tool-results');
    mkdirSync(toolResultsDir, { recursive: true });
    const toolFilePath = join(toolResultsDir, 'x.txt');
    writeFileSync(toolFilePath, 'output containing real-secret-value\n');

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    cpSync(projectsDir, stagedProjectDir, { recursive: true });

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    // Trigger finding points at the tool file in the staged tree.
    const trigger: Finding = {
      RuleID: 'test-rule',
      File: `shared/projects/myproject/sid123/tool-results/x.txt`,
      StartLine: 1,
      StartColumn: 10,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp-tool',
    };

    // Main scan returns []; tool-results file scan returns a finding.
    const fakeScan = (p: string): Finding[] => {
      if (p === toolFilePath) {
        return [
          {
            RuleID: 'test-rule',
            File: p,
            StartLine: 1,
            StartColumn: 10,
            EndColumn: 25,
            Match: 'real-secret-value',
            Fingerprint: 'fp-tool',
          },
        ];
      }
      return [];
    };

    const result = applyRedact(trigger, 'ts-x', map, () => farFuture, fakeScan);

    expect(result).toBe(true);
    // Local tool-results file must have been redacted.
    expect(readFileSync(toolFilePath, 'utf8')).toContain('[REDACTED:test-rule]');
    expect(readFileSync(toolFilePath, 'utf8')).not.toContain('real-secret-value');
    // The staged copy of tool-results/x.txt must NOT contain the secret.
    const stagedToolFile = join(stagedProjectDir, 'sid123', 'tool-results', 'x.txt');
    expect(existsSync(stagedToolFile)).toBe(true);
    const stagedContent = readFileSync(stagedToolFile, 'utf8');
    expect(stagedContent).toContain('[REDACTED:test-rule]');
    expect(stagedContent).not.toContain('real-secret-value');
    void projectsDir;
  });

  /** A session with one secret here, and `staged` as its copy in the sync repo. */
  const plantStaged = (staged: string) => {
    const { projectsDir, transcriptPath, farFuture, map } = makeSubtreeFixture(testHome);
    const file = join(testHome, 'shared', 'projects', 'myproject', 'sid123.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, staged);
    const hit = (Match: string): Finding => ({
      RuleID: 'r',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 9,
      Match,
      Fingerprint: 'fp',
    });
    const run = async (scan: (p: string) => Finding[] | null): Promise<boolean> => {
      const { applyRedact } = await import('./redact.ts');
      return applyRedact(hit('x'), 'ts-x', map, () => farFuture, scan);
    };
    return { projectsDir, transcriptPath, file, hit, run };
  };

  it("also redacts a secret that only another machine's newer copy has", async () => {
    const { transcriptPath, file, hit, run } = plantStaged('real-secret-value\nother-secret\nb\n');
    const scan = (p: string): Finding[] => [hit(p === file ? 'other-secret' : 'real-secret-value')];
    expect(await run(scan)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('[REDACTED:r]\n[REDACTED:r]\nb\n');
    expect(readFileSync(transcriptPath, 'utf8')).toBe('{"text":"[REDACTED:r]"}\n');
  });

  it('refuses when that copy still has a secret, and names it', async () => {
    const { file, hit, run } = plantStaged('real-secret-value\nencoded\n');
    const said = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const scan = (p: string): Finding[] => [hit(p === file ? 'decoded' : 'real-secret-value')];
    expect(await run(scan)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('[REDACTED:r]\nencoded\n');
    expect(said.mock.calls.flat().join('\n')).toContain(`Edit ${file} yourself`);
  });

  it('refuses when that copy cannot be scanned, and leaves it as it is', async () => {
    const { file, hit, run } = plantStaged('real-secret-value\nb\n');
    expect(await run((p) => (p === file ? null : [hit('real-secret-value')]))).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('real-secret-value\nb\n');
  });

  it('stops before it changes anything when the staged folder is a file', async () => {
    const { transcriptPath, hit, run } = plantStaged('x');
    rmSync(join(testHome, 'shared'), { recursive: true });
    writeFileSync(join(testHome, 'shared'), 'a file');
    await expect(run(() => [hit('real-secret-value')])).rejects.toThrow('is not a real directory');
    expect(readFileSync(transcriptPath, 'utf8')).toContain('real-secret-value');
  });

  it('refuses when a file changed meanwhile, but redacts the others', async () => {
    const { projectsDir, transcriptPath, file, hit, run } = plantStaged('real-secret-value\n');
    const other = join(projectsDir, 'sid123', 'a.txt');
    writeFileSync(other, 'real-secret-value\n');
    const live = {
      ...hit('x'),
      get Match() {
        writeFileSync(other, 'real-secret-value\nnew line\n');
        return 'real-secret-value';
      },
    };
    expect(await run((p) => (p === other ? [live] : [hit('real-secret-value')]))).toBe(false);
    expect(readFileSync(other, 'utf8')).toBe('real-secret-value\nnew line\n');
    for (const p of [transcriptPath, file]) {
      expect(readFileSync(p, 'utf8')).toContain('[REDACTED:r]');
    }
  });

  // Creating a file link needs extra rights on Windows, which has no FIFO and no such mode either.
  it.skipIf(process.platform === 'win32').each<[string, (file: string, outside: string) => void]>([
    ['a link', (file, outside) => symlinkSync(outside, file)],
    ['a pipe', (file) => execFileSync('mkfifo', [file])],
  ])('leaves %s in place of the staged file alone', async (_name, make) => {
    const { file, hit, run } = plantStaged('');
    const outside = join(testHome, 'outside.txt');
    writeFileSync(outside, 'real-secret-value\n');
    rmSync(file);
    make(file, outside);
    expect(await run(() => [hit('real-secret-value')])).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('real-secret-value\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails when the staged file cannot be opened',
    async () => {
      const { file, hit, run } = plantStaged('real-secret-value\n');
      chmodSync(file, 0o400);
      await expect(run(() => [hit('real-secret-value')])).rejects.toThrow('EACCES');
    },
  );

  // A folder link needs no extra rights on Windows as a junction.
  it('does not write through a link in the staged tree', async () => {
    const { projectsDir, sessionDir, farFuture, map } = makeSubtreeFixture(testHome);
    writeFileSync(join(sessionDir, 'x.txt'), 'real-secret-value\n');
    const outside = join(testHome, 'outside');
    cpSync(sessionDir, outside, { recursive: true });
    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    cpSync(projectsDir, stagedProjectDir, { recursive: true });
    rmSync(join(stagedProjectDir, 'sid123'), { recursive: true });
    symlinkSync(outside, join(stagedProjectDir, 'sid123'), 'junction');
    const { applyRedact } = await import('./redact.ts');
    const finding: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 17,
      Match: 'real-secret-value',
      Fingerprint: 'fp',
    };
    expect(
      applyRedact(
        finding,
        'ts-x',
        map,
        () => farFuture,
        () => [finding],
      ),
    ).toBe(true);
    expect(readFileSync(join(outside, 'x.txt'), 'utf8')).toBe('real-secret-value\n');
    const main = readFileSync(join(stagedProjectDir, 'sid123.jsonl'), 'utf8');
    expect(main).toContain('REDACTED');
  });
});

// ---------------------------------------------------------------------------
// applyRedact: live guard fires when tool-results file is within 5 minutes
// ---------------------------------------------------------------------------

describe('applyRedact: live guard fires when tool-results file is within 5 minutes', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-toolresults-live-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    vi.doUnmock('../../../core/utils.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('returns false and writes nothing when tool-results file is within 5 minutes', async () => {
    const { transcriptPath, sessionDir, map } = makeSubtreeFixture(testHome);
    writeFileSync(transcriptPath, '{"text":"main"}\n');

    const toolResultsDir = join(sessionDir, 'tool-results');
    mkdirSync(toolResultsDir, { recursive: true });
    const toolFilePath = join(toolResultsDir, 'x.txt');
    writeFileSync(toolFilePath, 'active output\n');

    const backupSpy = vi.fn();
    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: backupSpy };
    });

    const { applyRedact } = await import('./redact.ts');

    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid123/tool-results/x.txt',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 10,
      Match: 'REDACTED',
      Fingerprint: 'fp-live',
    };

    const originalContent = readFileSync(transcriptPath, 'utf8');
    // Clock is 1 second after the tool-results file's mtime -> within threshold.
    const liveClock = () => statSync(toolFilePath).mtimeMs + 1000;

    const result = applyRedact(trigger, 'ts-x', map, liveClock);

    expect(result).toBe(false);
    expect(backupSpy).not.toHaveBeenCalled();
    expect(readFileSync(transcriptPath, 'utf8')).toBe(originalContent);
  });
});

// ---------------------------------------------------------------------------
// applyRedact: scan null on main file -> returns false
// ---------------------------------------------------------------------------

describe('applyRedact: scan null on main file returns false (existing behavior preserved)', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-scan-null-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    vi.doUnmock('../../../core/utils.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('returns false when the main scan returns null (scan failed)', async () => {
    const { transcriptPath, sessionDir, farFuture, map } = makeSubtreeFixture(testHome);
    const subagentsDir = join(sessionDir, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(join(subagentsDir, 'agent-1.jsonl'), '{"text":"clean"}\n');

    const backupSpy = vi.fn();
    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: backupSpy };
    });
    const logSpy = vi.fn();
    vi.doMock('../../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, log: logSpy };
    });

    const { applyRedact } = await import('./redact.ts');
    const trigger: Finding = {
      RuleID: 'test-rule',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 9,
      EndColumn: 25,
      Match: 'REDACTED',
      Fingerprint: 'fp1',
    };
    const originalContent = readFileSync(transcriptPath, 'utf8');

    // Scan always returns null.
    const result = applyRedact(
      trigger,
      'ts-x',
      map,
      () => farFuture,
      () => null,
    );

    expect(result).toBe(false);
    expect(backupSpy).not.toHaveBeenCalled();
    expect(readFileSync(transcriptPath, 'utf8')).toBe(originalContent);
    expect(logSpy).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// applyRedact: branch coverage for sid=null, localPath=null, nothing to redact,
// and no matching project
// ---------------------------------------------------------------------------

describe('applyRedact: branch coverage', () => {
  let testHome: string;
  let originalNomadRepo: string | undefined;
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;

  beforeEach(() => {
    originalNomadRepo = process.env.NOMAD_REPO;
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-branch-cov-'));
    process.env.NOMAD_REPO = testHome;
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../../core/utils.fs.ts');
    vi.doUnmock('../../../core/utils.ts');
    rmSync(testHome, { recursive: true, force: true });
    if (originalNomadRepo !== undefined) process.env.NOMAD_REPO = originalNomadRepo;
    else delete process.env.NOMAD_REPO;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
  });

  it('returns false when sessionIdFromFinding returns null (finding has no session id)', async () => {
    const { applyRedact } = await import('./redact.ts');
    const map: PathMap = { projects: {} };
    // A finding whose File does not contain a recognizable session id pattern.
    const trigger: Finding = {
      RuleID: 'r',
      File: 'shared/projects',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 5,
      Match: 'REDACTED',
      Fingerprint: 'fp',
    };
    const result = applyRedact(trigger, 'ts', map, () => Date.now() + 999999);
    expect(result).toBe(false);
  });

  it('returns false when the local transcript cannot be resolved (no path-map)', async () => {
    // NOMAD_REPO exists but has no path-map.json -> resolveLiveTranscript returns null.
    writeFileSync(join(testHome, 'placeholder'), '');
    const { applyRedact } = await import('./redact.ts');
    const map: PathMap = { projects: { myproject: { 'test-host': '/home/norm/git/myproject' } } };
    const trigger: Finding = {
      RuleID: 'r',
      File: 'shared/projects/myproject/sid-no-transcript.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 5,
      Match: 'REDACTED',
      Fingerprint: 'fp',
    };
    const result = applyRedact(trigger, 'ts', map, () => Date.now() + 999999);
    expect(result).toBe(false);
  });

  it('returns false when all files are clean (nothing to redact)', async () => {
    const { transcriptPath, sessionDir, farFuture, map } = makeSubtreeFixture(testHome);
    writeFileSync(transcriptPath, '{"text":"clean"}\n');
    mkdirSync(join(sessionDir, 'subagents'), { recursive: true });
    writeFileSync(join(sessionDir, 'subagents', 'agent-1.jsonl'), '{"text":"clean"}\n');

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    mkdirSync(stagedProjectDir, { recursive: true });

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');
    const trigger: Finding = {
      RuleID: 'r',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 5,
      Match: 'REDACTED',
      Fingerprint: 'fp',
    };

    // Scan returns [] for all files.
    const result = applyRedact(
      trigger,
      'ts-x',
      map,
      () => farFuture,
      () => [],
    );
    expect(result).toBe(false);
  });

  it('returns false and rewrites nothing when a subtree file scan fails', async () => {
    const { transcriptPath, sessionDir, farFuture, map } = makeSubtreeFixture(testHome);
    writeFileSync(transcriptPath, '{"text":"main-secret"}\n');
    const agentPath = join(sessionDir, 'subagents', 'agent-1.jsonl');
    mkdirSync(dirname(agentPath), { recursive: true });
    writeFileSync(agentPath, '{"text":"agent"}\n');
    mkdirSync(join(testHome, 'shared', 'projects', 'myproject'), { recursive: true });

    const { applyRedact } = await import('./redact.ts');
    const trigger: Finding = {
      RuleID: 'r',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 5,
      Match: 'REDACTED',
      Fingerprint: 'fp',
    };
    const mainFinding: Finding = { ...trigger, Match: 'main-secret', File: transcriptPath };
    const result = applyRedact(
      trigger,
      'ts-x',
      map,
      () => farFuture,
      (p) => (p === agentPath ? null : [mainFinding]),
    );
    expect(result).toBe(false);
    expect(readFileSync(transcriptPath, 'utf8')).toContain('main-secret');
  });

  it('skips a project that has no entry for the current host', async () => {
    const { transcriptPath, sessionDir, farFuture } = makeSubtreeFixture(testHome);
    writeFileSync(transcriptPath, '{"text":"real-secret-value"}\n');
    mkdirSync(join(sessionDir, 'subagents'), { recursive: true });

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    mkdirSync(stagedProjectDir, { recursive: true });

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    // A map where the only project has a different host (no 'test-host' entry).
    const noHostMap: PathMap = {
      projects: { myproject: { 'other-host': '/home/other/git/myproject' } },
    };
    const trigger: Finding = {
      RuleID: 'r',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 5,
      Match: 'REDACTED',
      Fingerprint: 'fp',
    };

    const fakeScan = (_p: string): Finding[] => [
      {
        RuleID: 'r',
        File: _p,
        StartLine: 1,
        StartColumn: 9,
        EndColumn: 25,
        Match: 'real-secret-value',
        Fingerprint: 'fp',
      },
    ];

    const result = applyRedact(trigger, 'ts-x', noHostMap, () => farFuture, fakeScan);
    // abs is undefined for this host -> the project is skipped -> !copied -> false.
    expect(result).toBe(false);
  });

  it('returns false when the local path does not match any project in the map', async () => {
    const { transcriptPath, sessionDir, farFuture } = makeSubtreeFixture(testHome);
    writeFileSync(transcriptPath, '{"text":"real-secret-value"}\n');
    mkdirSync(join(sessionDir, 'subagents'), { recursive: true });

    const stagedProjectDir = join(testHome, 'shared', 'projects', 'myproject');
    mkdirSync(stagedProjectDir, { recursive: true });

    vi.doMock('../../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFsModule>();
      return { ...actual, backupBeforeWrite: vi.fn(), freshBackupTs: () => 'ts-x' };
    });

    const { applyRedact } = await import('./redact.ts');

    // Map that points to a DIFFERENT host path - won't match localPath.
    const otherMap: PathMap = {
      projects: { myproject: { 'test-host': '/some/other/path' } },
    };
    const trigger: Finding = {
      RuleID: 'r',
      File: 'shared/projects/myproject/sid123.jsonl',
      StartLine: 1,
      StartColumn: 1,
      EndColumn: 5,
      Match: 'REDACTED',
      Fingerprint: 'fp',
    };

    const fakeScan = (_p: string): Finding[] => [
      {
        RuleID: 'r',
        File: _p,
        StartLine: 1,
        StartColumn: 9,
        EndColumn: 25,
        Match: 'real-secret-value',
        Fingerprint: 'fp',
      },
    ];

    const result = applyRedact(trigger, 'ts-x', otherMap, () => farFuture, fakeScan);
    expect(result).toBe(false);
  });
});
