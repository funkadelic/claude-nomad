import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as scanModule from './gitleaks.ts';
import type * as remapModule from '../../sync/remap.ts';
import type * as configModule from '../../core/config.ts';
import { EXIT } from '../../core/exit-codes.ts';
import { encodePath } from '../../core/utils.json.ts';
import { asOneFolder } from '../../test-support/synced.ts';

/**
 * Probe for a usable gitleaks binary once at suite-load time. Real-binary
 * tests (planted-leak FATAL, clean-scan line) require gitleaks; mocked tests
 * (staged-zero, scan-crash, REPO_HOME non-mutation, temp-cleanup) run without
 * it. Gate the real-binary suite via `describe.skipIf(!hasGitleaks)`.
 */
const hasGitleaks = ((): boolean => {
  try {
    execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Shared sandbox state used by every describe block. */
type PreviewEnv = {
  originalHome: string | undefined;
  originalUserProfile: string | undefined;
  originalNomadHost: string | undefined;
  originalNomadRepo: string | undefined;
  originalExitCode: typeof process.exitCode;
  testHome: string;
  repoUnderHome: string;
  claudeHome: string;
};

/**
 * Create a minimal sandbox: a temp HOME with a `claude-nomad/` repo dir, a
 * `~/.claude/projects/` tree, and a `path-map.json` pointing at an empty
 * projects map. Sets `NOMAD_REPO` so `REPO_HOME` resolves to the temp dir.
 * Resets the module cache so each test loads a fresh `previewPushLeaks`.
 *
 * @returns The sandbox state for teardown.
 */
function makePreviEnv(): PreviewEnv {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalNomadHost = process.env.NOMAD_HOST;
  const originalNomadRepo = process.env.NOMAD_REPO;
  const originalExitCode = process.exitCode;

  const testHome = mkdtempSync(join(tmpdir(), 'nomad-push-preview-test-'));
  process.env.HOME = testHome;
  // os.homedir() reads USERPROFILE on Windows; keep the preview cache in the sandbox.
  process.env.USERPROFILE = testHome;
  process.env.NOMAD_HOST = 'test-host';

  const repoUnderHome = join(testHome, 'claude-nomad');
  const claudeHome = join(testHome, '.claude');

  mkdirSync(repoUnderHome, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });

  // Point NOMAD_REPO at the temp repo so REPO_HOME resolves to it.
  process.env.NOMAD_REPO = repoUnderHome;

  writeFileSync(join(repoUnderHome, 'path-map.json'), JSON.stringify({ projects: {} }) + '\n');

  vi.resetModules();
  return {
    originalHome,
    originalUserProfile,
    originalNomadHost,
    originalNomadRepo,
    originalExitCode,
    testHome,
    repoUnderHome,
    claudeHome,
  };
}

/**
 * Tear down the sandbox: restore all mocks, module mocks, env vars,
 * `process.exitCode`, and remove the temp HOME tree.
 *
 * @param env - The sandbox returned by `makePreviEnv`.
 */
function teardownPreviewEnv(env: PreviewEnv): void {
  vi.restoreAllMocks();
  vi.doUnmock('./gitleaks.ts');
  vi.doUnmock('../../core/config.ts');
  vi.doUnmock('node:child_process');
  vi.doUnmock('node:fs');
  process.exitCode = env.originalExitCode;
  if (env.originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = env.originalHome;
  if (env.originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = env.originalUserProfile;
  if (env.originalNomadHost === undefined) delete process.env.NOMAD_HOST;
  else process.env.NOMAD_HOST = env.originalNomadHost;
  if (env.originalNomadRepo === undefined) delete process.env.NOMAD_REPO;
  else process.env.NOMAD_REPO = env.originalNomadRepo;
  rmSync(env.testHome, { recursive: true, force: true });
}

/**
 * Write a `path-map.json` mapping the encoded dir of `localPath` on
 * `'test-host'` to `logical`, and create a matching session JSONL under
 * `~/.claude/projects/<encoded>/`. Returns the encoded dir name and the session
 * id used.
 */
function plantSession(
  env: PreviewEnv,
  logical: string,
  localPath: string,
  content: string,
): { encodedDir: string; sid: string } {
  // Use the production encoder (not a hand-rolled `/` replace): on win32,
  // localPath is a backslash-separated absolute path, and a `/`-only replace
  // leaves the backslashes and colon intact, turning the "encoded" name into
  // a multi-segment path when joined, not a single directory name.
  const encoded = encodePath(localPath);
  const projectsDir = join(env.claudeHome, 'projects', encoded);
  mkdirSync(projectsDir, { recursive: true });
  const sid = 'test-session-01';
  writeFileSync(join(projectsDir, `${sid}.jsonl`), content);
  // Update the path-map.json to include this mapping.
  const mapContent = { projects: { [logical]: { 'test-host': localPath } } };
  writeFileSync(join(env.repoUnderHome, 'path-map.json'), JSON.stringify(mapContent) + '\n');
  return { encodedDir: encoded, sid };
}

// ---------------------------------------------------------------------------
// Mocked suites: run without the real gitleaks binary.
// ---------------------------------------------------------------------------

describe('previewPushLeaks: nothing staged (no mapped sessions, no extras)', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured: previewPushLeaks no longer logs, but suppress any incidental */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('returns a neutral nothing-to-scan verdict and does not set exitCode 1 when nothing is mapped', async () => {
    // No sessions in path-map (projects: {}), no extras. scanStagedTree must
    // NOT be invoked.
    const scanMock = vi.fn(() => [] as scanModule.Finding[]);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: {} };
    const verdict = previewPushLeaks(map);
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
    expect(verdict.leak).toBe(false);
    expect(verdict.recovery).toBeNull();
    expect(verdict.verdictRow).toMatch(/nothing to scan, no leaks/i);
    // gitleaks must not have been invoked.
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('returns a nothing-to-scan verdict (no scan) when map.projects is not an object', async () => {
    // Covers the `typeof map.projects !== 'object'` guard in stageSessions.
    const scanMock = vi.fn(() => [] as scanModule.Finding[]);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    // Pass a map whose projects field is a string (not an object).
    const map = { projects: 'bad' as unknown as Record<string, Record<string, string>> };
    const verdict = previewPushLeaks(map);
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan, no leaks/i);
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('returns a nothing-to-scan verdict (no scan, no throw) when map.projects is a non-object but extras is present', async () => {
    // Covers the guard in stageExtras: a malformed map with an `extras`
    // block but a non-object `projects` must NOT throw on the
    // `map.projects[logical]` read; it stages nothing and returns clean.
    const scanMock = vi.fn(() => [] as scanModule.Finding[]);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = {
      projects: 'bad' as unknown as Record<string, Record<string, string>>,
      extras: { 'my-project': ['.planning'] },
    };
    expect(() => previewPushLeaks(map)).not.toThrow();
    const verdict = previewPushLeaks(map);
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan, no leaks/i);
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('skips an unmapped local project dir and still returns a nothing-to-scan verdict', async () => {
    // Covers the `!logical` continue in stageSessions: a dir in ~/.claude/projects/
    // that has no reverse-map entry is silently skipped.
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    // Create an unmapped dir under ~/.claude/projects/.
    const unmappedDir = join(env.claudeHome, 'projects', '-unmapped-project-');
    mkdirSync(unmappedDir, { recursive: true });
    writeFileSync(join(unmappedDir, 'session.jsonl'), '{"role":"user"}\n');
    // path-map has no entry for this encoded dir.
    const map = { projects: {} };
    const verdict = previewPushLeaks(map);
    // Nothing staged (dir is not in the reverse map), so no scan.
    expect(scanMock).not.toHaveBeenCalled();
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan, no leaks/i);
  });

  it.each([true, false])('a session push does not send is not staged (%s)', async (isWithheld) => {
    const localPath = join(env.testHome, 'proj');
    const { sid } = plantSession(env, 'p', localPath, '{"a":1}\n');
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const session = join(env.claudeHome, 'projects', encodePath(localPath), `${sid}.jsonl`);
    const withheld = new Set(isWithheld ? [session] : []);
    previewPushLeaks({ projects: { p: { 'test-host': localPath } } }, { withheld });
    expect(scanMock).toHaveBeenCalledTimes(isWithheld ? 0 : 1);
  });

  it.each([true, false])(
    'a file push takes out is not staged in another spelling, if that is one file: %s',
    async (isOneFile) => {
      const localPath = join(env.testHome, 'proj');
      const { sid } = plantSession(env, 'P', localPath, '{"a":1}\n');
      const scanMock = vi.fn((): scanModule.Finding[] | null => []);
      vi.doMock('./gitleaks.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof scanModule>();
        return { ...actual, scanStagedTree: scanMock };
      });
      if (isOneFile) {
        const git = join(env.repoUnderHome, '.git');
        mkdirSync(git);
        vi.doMock('node:fs', asOneFolder(join(env.repoUnderHome, '.GIT'), git));
      }
      const { previewPushLeaks } = await import('./preview.ts');
      const { readSynced } = await import('../../sync/synced-state.ts');
      const synced = { ...readSynced(env.testHome), repo: env.repoUnderHome };
      const taken = new Set([`shared/projects/p/${sid.toUpperCase()}.jsonl`]);
      previewPushLeaks({ projects: { P: { 'test-host': localPath } } }, { synced, taken });
      expect(scanMock).toHaveBeenCalledTimes(isOneFile ? 0 : 1);
    },
  );

  it('returns a clean no-leaks verdict (not a nothing-to-scan row) when a session scans clean', async () => {
    // Covers the empty-findings branch of verdictFromFindings: a mapped session
    // is staged + scanned, scan returns [], so verdictRow is the clean row.
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map);
    expect(scanMock).toHaveBeenCalledOnce();
    expect(verdict.leak).toBe(false);
    expect(verdict.recovery).toBeNull();
    expect(verdict.verdictRow).toMatch(/no leaks/);
    expect(verdict.verdictRow).not.toMatch(/nothing to scan/);
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Skills staging (dry-run leak parity with a real push)
// ---------------------------------------------------------------------------

/** Plant a `~/.claude/skills/<name>/SKILL.md` fixture; returns its path. */
function plantSkill(env: PreviewEnv, name: string, body = 'skill body\n'): string {
  const skillDir = join(env.claudeHome, 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, 'SKILL.md');
  writeFileSync(skillPath, body);
  return skillPath;
}

describe('previewPushLeaks: skills staging', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('stages a non-gsd user skill and scans it (no mapped sessions or extras)', async () => {
    const scanMock = vi.fn((tmpRoot: string): scanModule.Finding[] | null => {
      // Assert the skill was actually copied into the throwaway scan tree while
      // tmpRoot still exists (the finally cleanup removes it after this returns);
      // a nonzero staged count alone would not prove the copy happened.
      expect(existsSync(join(tmpRoot, 'shared', 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
      return [];
    });
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    plantSkill(env, 'my-skill');
    const { previewPushLeaks } = await import('./preview.ts');
    const verdict = previewPushLeaks({ projects: {} });
    // The skill alone lifts staged count above zero, so the scan runs.
    expect(scanMock).toHaveBeenCalledOnce();
    expect(verdict.verdictRow).not.toMatch(/nothing to scan/);
    // shared/skills is written into the throwaway tree, never REPO_HOME/shared.
    const stagedSkill = join(env.repoUnderHome, 'shared', 'skills');
    expect(existsSync(stagedSkill)).toBe(false);
  });

  it('does not stage a gsd-owned skill (nothing to scan)', async () => {
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    plantSkill(env, 'gsd-owned-skill');
    const { previewPushLeaks } = await import('./preview.ts');
    const verdict = previewPushLeaks({ projects: {} });
    expect(scanMock).not.toHaveBeenCalled();
    expect(verdict.verdictRow).toMatch(/nothing to scan/);
  });

  it.skipIf(process.platform === 'win32')(
    'skips a symlinked ~/.claude/skills (symlink-era live link)',
    async () => {
      const scanMock = vi.fn((): scanModule.Finding[] | null => []);
      vi.doMock('./gitleaks.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof scanModule>();
        return { ...actual, scanStagedTree: scanMock };
      });
      // Point ~/.claude/skills at a real dir elsewhere via a symlink.
      const realSkills = join(env.testHome, 'real-skills');
      mkdirSync(join(realSkills, 'my-skill'), { recursive: true });
      writeFileSync(join(realSkills, 'my-skill', 'SKILL.md'), 'body\n');
      symlinkSync(realSkills, join(env.claudeHome, 'skills'));
      const { previewPushLeaks } = await import('./preview.ts');
      const verdict = previewPushLeaks({ projects: {} });
      expect(scanMock).not.toHaveBeenCalled();
      expect(verdict.verdictRow).toMatch(/nothing to scan/);
    },
  );

  it('does not stage the root skills/synced/ folder (nothing to scan)', async () => {
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    plantSkill(env, 'synced');
    const { previewPushLeaks } = await import('./preview.ts');
    const verdict = previewPushLeaks({ projects: {} });
    expect(scanMock).not.toHaveBeenCalled();
    expect(verdict.verdictRow).toMatch(/nothing to scan/);
  });
});

describe('previewPushLeaks: scan crash (null findings)', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('fails closed to LEAK_BLOCKED (not a leak) when scanStagedTree returns null', async () => {
    // Plant a session so staged > 0 (otherwise we never reach scanStagedTree).
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => null),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map);
    // An unparseable report fails closed to the same LEAK_BLOCKED (5) the real
    // push uses, so `$?` parity holds for an unscannable tree.
    expect(process.exitCode).toBe(EXIT.LEAK_BLOCKED);
    // Still surfaced as a ✗ row but NOT a leak (no throw, no phantom
    // drop-session recovery).
    expect(verdict.leak).toBe(false);
    expect(verdict.recovery).toBeNull();
    expect(verdict.verdictRow).toMatch(/scan failed/i);
    expect(verdict.verdictRow).not.toContain('nomad drop-session');
  });

  it('returns a scan-error verdict (not a leak) and sets exitCode 1 when scanStagedTree throws', async () => {
    // Covers the catch branch in previewPushLeaks (gitleaks/git not on PATH).
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          throw Object.assign(new Error('spawn gitleaks ENOENT'), { code: 'ENOENT' });
        }),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map);
    expect(process.exitCode).toBe(1);
    expect(verdict.leak).toBe(false);
    expect(verdict.recovery).toBeNull();
    expect(verdict.verdictRow).toMatch(/scan error/i);
    // ENOENT keeps the "not on PATH" wording (binary genuinely missing).
    expect(verdict.verdictRow).toMatch(/not on PATH/i);
  });

  it('surfaces the real error message (not the PATH hint) on a non-ENOENT scan throw', async () => {
    // A non-ENOENT throw (e.g. EACCES) must not be mislabeled as a missing
    // binary; the verdict row carries the underlying error message instead.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map);
    expect(process.exitCode).toBe(1);
    expect(verdict.leak).toBe(false);
    expect(verdict.recovery).toBeNull();
    expect(verdict.verdictRow).toMatch(/permission denied/);
    expect(verdict.verdictRow).not.toMatch(/not on PATH/i);
  });

  it('maps a raw staging fs error to a staging-failed row, exitCode 1, and removes the temp tree', async () => {
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    const scan = vi.fn();
    vi.doMock('./gitleaks.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanStagedTree: scan,
    }));
    vi.doMock('../../sync/remap.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof remapModule>()),
      copyDirJsonlOnly: vi.fn((_src: string, dst: string) => {
        // Create the temp tree first so the cleanup assertion below can fail.
        mkdirSync(dst, { recursive: true });
        throw Object.assign(new Error('ENOSPC: no space left on device\u001b[2J'), {
          code: 'ENOSPC',
        });
      }),
    }));
    try {
      const { previewPushLeaks } = await import('./preview.ts');
      const verdict = previewPushLeaks({ projects: { [logical]: { 'test-host': localPath } } });
      expect(process.exitCode).toBe(1);
      expect(verdict.leak).toBe(false);
      expect(verdict.verdictRow).toMatch(/staging failed: ENOSPC/);
      expect(verdict.verdictRow).not.toContain('\u001b');
      expect(scan).not.toHaveBeenCalled();
      const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
      expect(readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))).toEqual([]);
    } finally {
      vi.doUnmock('../../sync/remap.ts');
    }
  });

  it('lets an error with no code (a bug) reach the crash report', async () => {
    plantSession(env, 'my-project', join(env.testHome, 'my-project'), '{}\n');
    vi.doMock('../../sync/remap.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof remapModule>()),
      copyDirJsonlOnly: vi.fn(() => {
        throw new TypeError('boom');
      }),
    }));
    try {
      const { previewPushLeaks } = await import('./preview.ts');
      const map = { projects: { 'my-project': { 'test-host': join(env.testHome, 'my-project') } } };
      expect(() => previewPushLeaks(map)).toThrow(TypeError);
    } finally {
      vi.doUnmock('../../sync/remap.ts');
    }
  });

  it('maps a cache path that is a file to a staging-failed row', async () => {
    plantSession(env, 'my-project', join(env.testHome, 'my-project'), '{}\n');
    mkdirSync(join(env.testHome, '.cache'));
    writeFileSync(join(env.testHome, '.cache', 'claude-nomad'), 'not a dir\n');
    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { 'my-project': { 'test-host': join(env.testHome, 'my-project') } } };
    expect(previewPushLeaks(map).verdictRow).toMatch(/staging failed: EEXIST/);
    expect(process.exitCode).toBe(1);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the staging-failed row when the temp tree cannot be removed',
    async () => {
      plantSession(env, 'my-project', join(env.testHome, 'my-project'), '{}\n');
      const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
      mkdirSync(cacheDir, { recursive: true });
      chmodSync(cacheDir, 0o000);
      try {
        const { previewPushLeaks } = await import('./preview.ts');
        const map = {
          projects: { 'my-project': { 'test-host': join(env.testHome, 'my-project') } },
        };
        expect(previewPushLeaks(map).verdictRow).toMatch(/staging failed: EACCES/);
        expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(
          /could not remove the preview copy/,
        );
      } finally {
        chmodSync(cacheDir, 0o755);
      }
    },
  );
});

describe('previewPushLeaks: REPO_HOME/shared non-mutation', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('does not create or mutate REPO_HOME/shared after a preview', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => []),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    // Plant a session so the staging path runs, even though the scan is mocked clean.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);
    // REPO_HOME/shared must be absent (never created by the preview).
    expect(existsSync(join(env.repoUnderHome, 'shared'))).toBe(false);
  });
});

describe('previewPushLeaks: temp-tree cleanup', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('removes the temp staging tree after a clean-scan preview', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => []),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);
    // The cacheDir itself may exist (created by mkdirSync) but there must be
    // no push-preview-tree-* subdirectory left.
    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });

  it('removes the temp staging tree after a scan-failure (null) preview', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => null),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);
    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });

  it('removes the temp staging tree after a scan ENOENT throw', async () => {
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          const err = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
          throw err;
        }),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);
    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });
});

describe('previewPushLeaks: extras staging', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('stages whitelisted extras into the temp tree (not REPO_HOME/shared)', async () => {
    // Plant a session + a .planning extras dir for the logical project.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const planningDir = join(localPath, '.planning');
    mkdirSync(planningDir, { recursive: true });
    writeFileSync(join(planningDir, 'STATE.md'), '# state\n');

    const mapContent = {
      projects: { [logical]: { 'test-host': localPath } },
      extras: { [logical]: ['.planning'] },
    };
    writeFileSync(join(env.repoUnderHome, 'path-map.json'), JSON.stringify(mapContent) + '\n');

    // Capture both the tree root and whether the whitelisted extras dir is present.
    // NOTE: the check must happen INSIDE the mock because previewPushLeaks cleans the
    // temp tree in its finally block before returning.
    let scannedRoot = '';
    let whitelistedExtrasFoundInTree = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          scannedRoot = dir;
          // Verify the whitelisted .planning extras are staged at the expected path.
          whitelistedExtrasFoundInTree = existsSync(
            join(dir, 'shared', 'extras', logical, '.planning'),
          );
          return [];
        }),
      };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    previewPushLeaks(mapContent);
    // The scanned root must not be under REPO_HOME/shared.
    expect(scannedRoot).not.toBe('');
    expect(scannedRoot).not.toContain(env.repoUnderHome);
    // The whitelisted extras MUST be present in the staged tree (kills L95 BlockStatement mutation).
    expect(whitelistedExtrasFoundInTree).toBe(true);
    // REPO_HOME/shared must remain absent.
    expect(existsSync(join(env.repoUnderHome, 'shared'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'scans the sync repo copy that a project CLAUDE.md links to',
    async () => {
      const proj = join(env.testHome, 'proj');
      const own = join(env.repoUnderHome, 'shared', 'extras', 'p', 'CLAUDE.md');
      mkdirSync(proj, { recursive: true });
      mkdirSync(dirname(own), { recursive: true });
      writeFileSync(own, 'mine\n');
      symlinkSync(own, join(proj, 'CLAUDE.md'));
      let isLink = true;
      vi.doMock('./gitleaks.ts', async (importOriginal) => ({
        ...(await importOriginal<typeof scanModule>()),
        scanStagedTree: (dir: string) => {
          isLink = lstatSync(join(dir, 'shared', 'extras', 'p', 'CLAUDE.md')).isSymbolicLink();
          return [];
        },
      }));
      const { previewPushLeaks } = await import('./preview.ts');
      previewPushLeaks({ projects: { p: { 'test-host': proj } }, extras: { p: ['CLAUDE.md'] } });
      expect(isLink).toBe(false);
    },
  );

  it('stages `.claude` without its never-sync files', async () => {
    const proj = join(env.testHome, 'proj');
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(join(proj, '.claude', 'settings.json'), '{}\n');
    writeFileSync(join(proj, '.claude', 'settings.local.json'), '{}\n');
    let staged: string[] = [];
    vi.doMock('./gitleaks.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanStagedTree: (dir: string) => {
        staged = readdirSync(join(dir, 'shared', 'extras', 'p', '.claude'));
        return [];
      },
    }));
    const { previewPushLeaks } = await import('./preview.ts');
    previewPushLeaks({ projects: { p: { 'test-host': proj } }, extras: { p: ['.claude'] } });
    expect(staged).toEqual(['settings.json']);
  });

  it('skips extras for logicals with no host path (nothing staged, no scan invoked)', async () => {
    const mapContent = {
      projects: { 'other-project': { 'other-host': '/remote/path' } },
      extras: { 'other-project': ['.planning'] },
    };
    let scanCalled = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          scanCalled = true;
          return [];
        }),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    previewPushLeaks(mapContent);
    // Nothing was staged (no host path for 'test-host'), so scanStagedTree must not be called.
    expect(scanCalled).toBe(false);
  });

  it('skips a non-whitelisted extras dirname and does NOT stage its contents', async () => {
    // Covers the `!whitelist.includes(dirname)` continue in stageExtras.
    // Verifies the non-whitelisted directory is absent from the scanned tree root,
    // killing the BlockStatement->{} and BooleanLiteral mutations on that guard.
    // NOTE: the temp tree is cleaned in previewPushLeaks's finally block, so the
    // tree structure must be captured INSIDE the scanStagedTree mock before cleanup.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const notWhitelisted = 'some-random-dir';
    mkdirSync(join(localPath, notWhitelisted), { recursive: true });
    writeFileSync(join(localPath, notWhitelisted, 'secret.txt'), 'data\n');

    const mapContent = {
      projects: { [logical]: { 'test-host': localPath } },
      extras: { [logical]: [notWhitelisted] },
    };
    writeFileSync(join(env.repoUnderHome, 'path-map.json'), JSON.stringify(mapContent) + '\n');

    // Capture whether the non-whitelisted dir exists inside the scan mock (before cleanup).
    let nonWhitelistedFoundInTree = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          // Check INSIDE the mock before cleanup removes the tree.
          const extrasPath = join(dir, 'shared', 'extras', logical, notWhitelisted);
          nonWhitelistedFoundInTree = existsSync(extrasPath);
          return [];
        }),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    previewPushLeaks(mapContent);
    // The non-whitelisted dirname must NOT appear under the extras tree.
    expect(nonWhitelistedFoundInTree).toBe(false);
    // REPO_HOME/shared still absent (only sessions staged into tmp, no extras).
    expect(existsSync(join(env.repoUnderHome, 'shared'))).toBe(false);
  });

  it('returns nothing-to-scan (no scan) when map.projects is null with extras present', async () => {
    // Kills the ConditionalExpression->false mutations on line 47 (stageSessions) and
    // line 87 (stageExtras), and the LogicalOperator && mutation on line 87.
    //
    // The L47 ConditionalExpression->false makes `if (false) return 0` -> guard never fires.
    // Without the early return, the code reaches Object.entries(map.projects) which throws on null.
    // NOTE: stageSessions has an intermediate guard `if (!existsSync(localProjects)) return 0`
    // so we must create the ~/.claude/projects dir to force the code past that guard.
    //
    // The L87 && mutation makes the guard not fire for null -> map.projects[logical] throws.
    // Including `extras` with a project entry ensures stageExtras reaches that path.
    mkdirSync(join(env.claudeHome, 'projects'), { recursive: true });

    const scanMock = vi.fn(() => [] as scanModule.Finding[]);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = {
      projects: null as unknown as Record<string, Record<string, string>>,
      extras: { 'some-project': ['.planning'] },
    };
    // Single direct call: a throw here fails the test, covering the no-throw pin.
    const verdict = previewPushLeaks(map);
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan, no leaks/i);
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('skips extras for a logical absent from map.projects without throwing', async () => {
    // Covers the optional chaining `map.projects[logical]?.[HOST]` on line 93:
    // if the logical is in extras but NOT a key in map.projects, the optional
    // chain returns undefined (no-op), while removing ?. would throw on undefined.
    const scanMock = vi.fn(() => [] as scanModule.Finding[]);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const logical = 'my-project';
    // map.projects is empty (logical is NOT a key), but extras lists it.
    const mapContent = {
      projects: {} as Record<string, Record<string, string>>,
      extras: { [logical]: ['.planning'] },
    };
    // Single direct call: a throw here fails the test, covering the no-throw pin.
    const verdict = previewPushLeaks(mapContent);
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan/i);
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('skips extras whose source path does not exist locally', async () => {
    // Covers the `!existsSync(src)` continue in stageExtras (line 88).
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    // Do NOT create .planning under localPath; source is absent.

    const mapContent = {
      projects: { [logical]: { 'test-host': localPath } },
      extras: { [logical]: ['.planning'] },
    };
    writeFileSync(join(env.repoUnderHome, 'path-map.json'), JSON.stringify(mapContent) + '\n');

    let scanCalled = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          scanCalled = true;
          return [];
        }),
      };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    previewPushLeaks(mapContent);
    // Session was staged, so scan runs. Extras were skipped (src missing).
    expect(scanCalled).toBe(true);
    expect(existsSync(join(env.repoUnderHome, 'shared'))).toBe(false);
  });
});

describe('previewPushLeaks: path-traversal guard (fail-closed before copy)', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('throws on an unsafe session logical (path separator) before scanning', async () => {
    // An unsafe logical key in map.projects must fail closed via
    // assertSafeLogical in stageSessions, before any copy or scan.
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const localPath = join(env.testHome, 'my-project');
    const map = { projects: { 'foo/bar': { 'test-host': localPath } } };
    expect(() => previewPushLeaks(map)).toThrow(/invalid logical name/i);
    // Fail-closed: the scan must never run.
    expect(scanMock).not.toHaveBeenCalled();
    // No staging tree content escaped (temp tree cleaned by finally).
    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });

  it('refuses a non-directory shared/projects before scanning', async () => {
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanStagedTree: scanMock,
    }));
    const localPath = join(env.testHome, 'my-project');
    const projectsDir = join(env.claudeHome, 'projects', encodePath(localPath));
    mkdirSync(projectsDir, { recursive: true });
    writeFileSync(join(projectsDir, 'a.jsonl'), '{}\n');
    const shared = join(env.repoUnderHome, 'shared');
    rmSync(shared, { recursive: true, force: true });
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'projects'), 'not a dir\n');

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { 'my-project': { 'test-host': localPath } } };
    const changed = new Set([join(projectsDir, 'a.jsonl')]);
    expect(() => previewPushLeaks(map, { selection: { changed, deleted: [] } })).toThrow(
      /not a real directory/,
    );
    expect(scanMock).not.toHaveBeenCalled();
    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });

  it('throws on an unsafe extras logical (..) before scanning', async () => {
    // An unsafe logical in the extras block must fail closed via
    // assertSafeLogical in stageExtras, before any copy or scan.
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const map = {
      // Keep projects safe so the throw originates in stageExtras, not stageSessions.
      projects: {},
      extras: { '../escape': ['.planning'] },
    };
    expect(() => previewPushLeaks(map)).toThrow(/invalid logical name/i);
    expect(scanMock).not.toHaveBeenCalled();
    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });

  it('stages and scans normally for a safe logical (guard does not over-reject)', async () => {
    // The guard must not reject a normal [A-Za-z0-9._-]+ logical.
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });
    const { previewPushLeaks } = await import('./preview.ts');
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    expect(() => previewPushLeaks(map)).not.toThrow();
    expect(scanMock).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// .gitleaksignore staging parity tests.
// ---------------------------------------------------------------------------

describe('previewPushLeaks: gitleaksignore staging parity', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('copies REPO_HOME/.gitleaksignore into tmpRoot before scanning when the file exists', async () => {
    // Write a .gitleaksignore into the temp repo (REPO_HOME).
    writeFileSync(join(env.repoUnderHome, '.gitleaksignore'), '# test allowlist\n');

    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    // Capture the tmpRoot that scanStagedTree receives and assert the ignore
    // file is present at that point (before the finally removes the tree).
    let ignorePresentDuringScan = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          ignorePresentDuringScan = existsSync(join(dir, '.gitleaksignore'));
          return [];
        }),
      };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);

    expect(ignorePresentDuringScan).toBe(true);
  });

  it('does not throw and runs normally when REPO_HOME/.gitleaksignore is absent', async () => {
    // No .gitleaksignore in REPO_HOME; previewPushLeaks must not error.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    let scanCalled = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((): scanModule.Finding[] | null => {
          scanCalled = true;
          return [];
        }),
      };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    expect(() => previewPushLeaks(map)).not.toThrow();
    expect(scanCalled).toBe(true);
  });

  it('removes the copied .gitleaksignore with the tmpRoot in the finally', async () => {
    // Write a .gitleaksignore into the temp repo (REPO_HOME).
    writeFileSync(join(env.repoUnderHome, '.gitleaksignore'), '# test allowlist\n');

    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user","text":"hello"}\n');

    // Capture tmpRoot to verify it was cleaned up, including the copied file.
    let capturedTmpRoot = '';
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          capturedTmpRoot = dir;
          return [];
        }),
      };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);

    // After previewPushLeaks returns, the entire tmpRoot (and the copied file
    // inside it) must be gone.
    expect(capturedTmpRoot).not.toBe('');
    expect(existsSync(join(capturedTmpRoot, '.gitleaksignore'))).toBe(false);
    expect(existsSync(capturedTmpRoot)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Selective staging (ManifestDiff.changed) -- mocked gitleaks.
// ---------------------------------------------------------------------------

describe('previewPushLeaks: selective staging via selection.changed', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('stages only the changed file and passes to gitleaks when selection matches the project dir', async () => {
    // Plant a session dir with two files; only one is in selection.changed.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    const encoded = encodePath(localPath);
    const projectsDir = join(env.claudeHome, 'projects', encoded);
    mkdirSync(projectsDir, { recursive: true });
    writeFileSync(join(projectsDir, 'session-a.jsonl'), '{"role":"user"}\n');
    writeFileSync(join(projectsDir, 'session-b.jsonl'), '{"role":"assistant"}\n');
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: { [logical]: { 'test-host': localPath } } }) + '\n',
    );

    // Also plant a path that does NOT belong to this project to exercise the
    // filter false branch inside stageSessionDir.
    const otherPath = join(env.testHome, 'other-project', 'unrelated.jsonl');
    const changedSet = new Set([join(projectsDir, 'session-a.jsonl'), otherPath]);

    let stagedFiles: string[] = [];
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          // Capture what is actually staged in the temp tree.
          const sharesProjectsDir = join(dir, 'shared', 'projects', logical);
          if (existsSync(sharesProjectsDir)) {
            stagedFiles = readdirSync(sharesProjectsDir);
          }
          return [];
        }),
      };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map, { selection: { changed: changedSet, deleted: [] } });

    // Only session-a.jsonl was in selection.changed for this dir; session-b is absent.
    expect(stagedFiles).toEqual(['session-a.jsonl']);
    expect(verdict.leak).toBe(false);
  });

  it('stages the whole project when the real repo copy would be mirrored', async () => {
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    const projectsDir = join(env.claudeHome, 'projects', encodePath(localPath));
    mkdirSync(join(projectsDir, 'a'), { recursive: true });
    writeFileSync(join(projectsDir, 'a', 'x.jsonl'), '{"x":1}\n');
    writeFileSync(join(projectsDir, 'a', 'y.jsonl'), '{"y":1}\n');
    // The repo holds a file where this host now has a directory, so push mirrors.
    const repoDst = join(env.repoUnderHome, 'shared', 'projects', logical);
    mkdirSync(repoDst, { recursive: true });
    writeFileSync(join(repoDst, 'a'), 'old\n');

    let staged: string[] = [];
    vi.doMock('./gitleaks.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
        staged = readdirSync(join(dir, 'shared', 'projects', logical, 'a')).sort();
        return [];
      }),
    }));

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const changed = new Set([join(projectsDir, 'a', 'x.jsonl')]);
    previewPushLeaks(map, { selection: { changed, deleted: [] } });

    expect(staged).toEqual(['x.jsonl', 'y.jsonl']);
  });

  /** Cap staging at 16 bytes; returns the session dir and the mapped `projects` map. */
  const capAt16 = (): { projectsDir: string; map: configModule.PathMap } => {
    vi.doMock('../../core/config.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof configModule>()),
      MAX_SESSION_FILE_BYTES: 16,
    }));
    const localPath = join(env.testHome, 'my-project');
    const projectsDir = join(env.claudeHome, 'projects', encodePath(localPath));
    mkdirSync(projectsDir, { recursive: true });
    return { projectsDir, map: { projects: { 'my-project': { 'test-host': localPath } } } };
  };

  it('does not stage a changed file over the per-file cap', async () => {
    const { projectsDir, map } = capAt16();
    const small = join(projectsDir, 'small.jsonl');
    const big = join(projectsDir, 'big.jsonl');
    writeFileSync(small, '{}\n');
    writeFileSync(big, 'x'.repeat(64));
    let stagedFiles: string[] = [];
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          stagedFiles = readdirSync(join(dir, 'shared', 'projects', 'my-project'));
          return [];
        }),
      };
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { previewPushLeaks } = await import('./preview.ts');
    previewPushLeaks(map, { selection: { changed: new Set([small, big]), deleted: [] } });
    expect(stagedFiles).toEqual(['small.jsonl']);
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(`not syncing ${big}`);
  });

  it('returns nothing-to-scan without scanning when every changed file is over the cap', async () => {
    const { projectsDir, map } = capAt16();
    const big = join(projectsDir, 'big.jsonl');
    writeFileSync(big, 'x'.repeat(64));
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanStagedTree: scanMock,
    }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { previewPushLeaks } = await import('./preview.ts');
    const verdict = previewPushLeaks(map, { selection: { changed: new Set([big]), deleted: [] } });
    expect(scanMock).not.toHaveBeenCalled();
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan/i);
  });

  it('returns nothing-to-scan on a cold start when every file is over the cap', async () => {
    const { projectsDir, map } = capAt16();
    writeFileSync(join(projectsDir, 'big.jsonl'), 'x'.repeat(64));
    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanStagedTree: scanMock,
    }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { previewPushLeaks } = await import('./preview.ts');
    const verdict = previewPushLeaks(map);
    expect(scanMock).not.toHaveBeenCalled();
    expect(verdict.verdictRow).toMatch(/nothing to scan/i);
  });

  it('returns nothing-to-scan when selection.changed has no files for the mapped dir', async () => {
    // The dir is in the reverse map, but selection.changed points elsewhere.
    // stageSessionDir must return false -> staged=0 -> nothing-to-scan verdict.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    plantSession(env, logical, localPath, '{"role":"user"}\n');

    // Changed set has a file under a completely different root.
    const unrelatedPath = join(env.testHome, 'other-root', 'session.jsonl');
    const changedSet = new Set([unrelatedPath]);

    const scanMock = vi.fn((): scanModule.Finding[] | null => []);
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return { ...actual, scanStagedTree: scanMock };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map, { selection: { changed: changedSet, deleted: [] } });

    // Nothing staged for this dir -> scanStagedTree not called.
    expect(scanMock).not.toHaveBeenCalled();
    expect(verdict.leak).toBe(false);
    expect(verdict.verdictRow).toMatch(/nothing to scan/i);
  });

  it('stages a nested subdirectory file at the correct native-joined destination', async () => {
    // win32 path-audit regression: stageSessionDir
    // builds the destination as join(dstDir, relative(localDir, src)). This
    // is a pure local-fs destination (not a repo-tracked/git-facing string --
    // git itself computes the real repo-relative path when staging), so it
    // must NOT be forward-slash-normalized; join() already produces the
    // correct native separator on every platform, including a real win32
    // host (verified by the windows-latest CI leg, not locally reproducible
    // on this test host). A nested (multi-segment) relative path exercises
    // the case that would break if this site were manually string-built
    // instead of routed through join()/relative().
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    const encoded = encodePath(localPath);
    const projectsDir = join(env.claudeHome, 'projects', encoded);
    const nestedDir = join(projectsDir, 'subdir');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, 'nested.jsonl'), '{"role":"user"}\n');
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: { [logical]: { 'test-host': localPath } } }) + '\n',
    );

    const changedSet = new Set([join(nestedDir, 'nested.jsonl')]);

    let stagedNestedFileExists = false;
    vi.doMock('./gitleaks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof scanModule>();
      return {
        ...actual,
        scanStagedTree: vi.fn((dir: string): scanModule.Finding[] | null => {
          const expected = join(dir, 'shared', 'projects', logical, 'subdir', 'nested.jsonl');
          stagedNestedFileExists = existsSync(expected);
          return [];
        }),
      };
    });

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map, { selection: { changed: changedSet, deleted: [] } });

    expect(stagedNestedFileExists).toBe(true);
    expect(verdict.leak).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Real-gitleaks integration tests (skipped when gitleaks is not on PATH).
// ---------------------------------------------------------------------------

describe.skipIf(!hasGitleaks)('previewPushLeaks: real gitleaks integration', () => {
  let env: PreviewEnv;

  beforeEach(() => {
    env = makePreviEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* captured */
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* captured */
    });
  });

  afterEach(() => {
    teardownPreviewEnv(env);
  });

  it('planted leak produces buildSessionAwareFatal body and sets exitCode LEAK_BLOCKED', async () => {
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    // Assemble a real-looking PAT from split fragments so no contiguous
    // PAT-shaped token sits in source-controlled bytes.
    const fakePat = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
    const { sid } = plantSession(
      env,
      logical,
      localPath,
      `{"role":"user","text":"token=${fakePat}"}\n`,
    );

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map);

    // A confirmed dry-run leak exits LEAK_BLOCKED (5), matching a real push.
    expect(process.exitCode).toBe(EXIT.LEAK_BLOCKED);
    expect(verdict.leak).toBe(true);
    // The one-line verdict row names the affected session count.
    expect(verdict.verdictRow).toMatch(/gitleaks detected secrets in \d+ session transcript/);
    // The recovery body carries the session-aware drop-session hint.
    expect(verdict.recovery).not.toBeNull();
    expect(verdict.recovery ?? '').toContain(`nomad drop-session ${sid}`);
    // The verdict row itself is a clean one-liner, not the no-leaks row.
    expect(verdict.verdictRow).not.toMatch(/no leaks/i);
  });

  it('removes the temp staging tree after a planted-leak preview', async () => {
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    const fakePat = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
    plantSession(env, logical, localPath, `{"role":"user","text":"token=${fakePat}"}\n`);

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    previewPushLeaks(map);

    const cacheDir = join(env.testHome, '.cache', 'claude-nomad');
    const remaining = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((n) => n.startsWith('push-preview-tree-'))
      : [];
    expect(remaining).toHaveLength(0);
  });

  it('clean staged tree returns a no-leaks verdict and does not set exitCode 1', async () => {
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    // Content with no secrets.
    plantSession(env, logical, localPath, '{"role":"user","text":"hello world"}\n');

    const { previewPushLeaks } = await import('./preview.ts');
    const map = { projects: { [logical]: { 'test-host': localPath } } };
    const verdict = previewPushLeaks(map);

    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
    expect(verdict.leak).toBe(false);
    expect(verdict.recovery).toBeNull();
    expect(verdict.verdictRow).toMatch(/no leaks/);
  });

  it('delta scan finds the same secret as full scan for a nested memory/notes.md file', async () => {
    // Prove that scanning only selection.changed produces identical findings to
    // a full scan when the changed file is a nested .md containing a secret.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    const encoded = encodePath(localPath);
    const projectsDir = join(env.claudeHome, 'projects', encoded);
    mkdirSync(join(projectsDir, 'memory'), { recursive: true });
    const fakePat = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
    const notesPath = join(projectsDir, 'memory', 'notes.md');
    writeFileSync(notesPath, `# notes\ntoken=${fakePat}\n`);
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: { [logical]: { 'test-host': localPath } } }) + '\n',
    );
    const map = { projects: { [logical]: { 'test-host': localPath } } };

    vi.resetModules();
    const { previewPushLeaks: plFull } = await import('./preview.ts');
    const fullVerdict = plFull(map);
    process.exitCode = env.originalExitCode;

    vi.resetModules();
    const { previewPushLeaks: plDelta } = await import('./preview.ts');
    const deltaVerdict = plDelta(map, {
      selection: { changed: new Set([notesPath]), deleted: [] },
    });

    // Both must find a leak.
    expect(fullVerdict.leak).toBe(true);
    expect(deltaVerdict.leak).toBe(true);
    // Fingerprints must be identical: the delta scan is not a subset.
    const fullFPs = fullVerdict.findings.map((f) => f.Fingerprint).sort();
    const deltaFPs = deltaVerdict.findings.map((f) => f.Fingerprint).sort();
    expect(deltaFPs).toEqual(fullFPs);
  });

  it('.gitleaksignore suppresses a finding in delta scan (fingerprint honored)', async () => {
    // Write a secret into memory/notes.md, run a full scan, allow what it finds,
    // then verify the delta scan returns clean.
    const logical = 'my-project';
    const localPath = join(env.testHome, 'my-project');
    const encoded = encodePath(localPath);
    const projectsDir = join(env.claudeHome, 'projects', encoded);
    mkdirSync(join(projectsDir, 'memory'), { recursive: true });
    const fakePat = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
    const notesPath = join(projectsDir, 'memory', 'notes.md');
    writeFileSync(notesPath, `# notes\ntoken=${fakePat}\n`);
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: { [logical]: { 'test-host': localPath } } }) + '\n',
    );
    const map = { projects: { [logical]: { 'test-host': localPath } } };

    // Full scan: collect fingerprints.
    vi.resetModules();
    const { previewPushLeaks: plFull } = await import('./preview.ts');
    const fullVerdict = plFull(map);
    process.exitCode = env.originalExitCode;
    expect(fullVerdict.findings.length).toBeGreaterThan(0);

    const { appendGitleaksIgnore } = await import('../redact/core.ts');
    appendGitleaksIgnore(fullVerdict.findings, env.repoUnderHome);

    vi.resetModules();
    const { previewPushLeaks: plDelta } = await import('./preview.ts');
    const deltaVerdict = plDelta(map, {
      selection: { changed: new Set([notesPath]), deleted: [] },
    });

    // The .gitleaksignore must suppress all findings in the delta scan.
    expect(deltaVerdict.leak).toBe(false);
    expect(deltaVerdict.findings).toHaveLength(0);
  });
});
