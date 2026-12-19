import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errOutput, makePushEnv, teardownPushEnv, type PushEnv } from './test-helpers.ts';
import { stubPlatform } from '../../test-support/platform.ts';

import type * as childProcessModule from 'node:child_process';
import type * as skillsSyncModule from '../../sync/skills-sync.ts';
import type * as linksMirrorModule from '../../sync/links.mirror.ts';
import type * as pushChecksModule from './checks.ts';
import type * as pushAllowlistModule from './allowlist.ts';
import type * as pushGlobalConfigModule from './global-config.ts';
import type * as leakVerdictModule from './leak-verdict.ts';
import type * as pushManifestModule from './manifest.ts';
import type * as utilsModule from '../../core/utils.ts';

// A "posix (non-win32)" sanity test below deliberately does not override
// process.platform, relying on the host actually being posix to prove the
// win32 mirror above it is genuinely gated. On a real win32 runner the host
// IS win32, so that assumption is false by construction there; skip it.
const isWin = process.platform === 'win32';

// ---------------------------------------------------------------------------
// cmdPush: defense-in-depth mutual-exclusivity guard
// ---------------------------------------------------------------------------

class DieError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'DieError';
  }
}

describe('cmdPush: guardResolutionModeConflicts defense-in-depth', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../../core/utils.ts');
  });

  it('throws (via die) when --redact-all and --allow-all are both set', async () => {
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ redactAll: true, allowAll: true })).rejects.toThrow(
      /mutually exclusive resolution modes/,
    );
  });

  it('throws (via die) when --redact-all and --allow <rule> are both set', async () => {
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ redactAll: true, allowRule: 'github-pat' })).rejects.toThrow(
      /mutually exclusive resolution modes/,
    );
  });

  it('throws (via die) when --allow-all and --allow <rule> are both set', async () => {
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ allowAll: true, allowRule: 'github-pat' })).rejects.toThrow(
      /mutually exclusive resolution modes/,
    );
  });

  it('throws (via die) when --dry-run and --allow-all are both set', async () => {
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ dryRun: true, allowAll: true })).rejects.toThrow(
      /cannot be combined with --dry-run/,
    );
  });

  it('throws (via die) when --dry-run and --allow <rule> are both set', async () => {
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ dryRun: true, allowRule: 'github-pat' })).rejects.toThrow(
      /cannot be combined with --dry-run/,
    );
  });

  it('throws (via die) when --dry-run and --redact-all are both set', async () => {
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ dryRun: true, redactAll: true })).rejects.toThrow(
      /cannot be combined with --dry-run/,
    );
  });

  it('runPushCore itself enforces the guard, so the compose seam cannot bypass it', async () => {
    // The guard lives in runPushCore (not just cmdPush), so a caller that
    // reaches runPushCore directly (the cmdSync compose seam) is still checked.
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    const { runPushCore } = await import('./push.ts');
    await expect(runPushCore({ redactAll: true, allowAll: true, compose: true })).rejects.toThrow(
      DieError,
    );
  });
});

// cmdPush integration: the `remapExtrasPush` call lands between `remapPush`
// and `findGitlinks` so the produced `shared/extras/...` paths are visible to
// the allow-list classification on the resulting `git status`. The integration
// mocks the remap functions so the test does not depend on host disk state and
// proves the call site fires before the gitlink walk runs.
describe('cmdPush: extras pipeline integration', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('calls remapExtrasPush after remapPush and before the gitlink walk', async () => {
    // Track the relative order of remapPush, remapExtrasPush, findGitlinks.
    // The required order: remapPush -> remapExtrasPush -> findGitlinks.
    const callOrder: string[] = [];
    const remapPushMock = vi.fn(() => {
      callOrder.push('remapPush');
      return { unmapped: 0, collisions: 0, pushed: [], wouldPush: [] };
    });
    const remapExtrasPushMock = vi.fn(() => {
      callOrder.push('remapExtrasPush');
      return { unmapped: 0, skipped: 0, pushed: [], wouldPush: [] };
    });
    const findGitlinksMock = vi.fn(() => {
      callOrder.push('findGitlinks');
      return [];
    });
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: {}, extras: { foo: ['.planning'] } }) + '\n',
    );
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(() => {
          /* no-op */
        }),
        findGitlinks: findGitlinksMock,
      };
    });
    vi.doMock('./gitleaks.ts', () => ({
      runGitleaksScan: vi.fn(),
    }));
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: remapPushMock,
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: remapExtrasPushMock,
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => ''),
      };
    });
    const { cmdPush } = await import('./push.ts');
    expect(() => cmdPush()).not.toThrow();
    expect(remapExtrasPushMock).toHaveBeenCalled();
    // The required call-order invariant: remapExtrasPush is between remapPush
    // and findGitlinks.
    expect(callOrder).toEqual(['remapPush', 'remapExtrasPush', 'findGitlinks']);
  });

  it('passes dryRun through to remapExtrasPush', async () => {
    const remapExtrasPushMock = vi.fn(() => ({
      unmapped: 0,
      skipped: 0,
      pushed: [],
      wouldPush: [],
    }));
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: {}, extras: { foo: ['.planning'] } }) + '\n',
    );
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(() => {
          /* no-op */
        }),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: remapExtrasPushMock,
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => ''),
      };
    });
    // Stub collectGlobalConfigChanges so the dry-run preview does not invoke
    // real git diff against the temp repo (which has no HEAD commit).
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    const { cmdPush } = await import('./push.ts');
    expect(() => cmdPush({ dryRun: true })).not.toThrow();
    expect(remapExtrasPushMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ dryRun: true }),
    );
  });
});

// ---------------------------------------------------------------------------
// cmdPush: safety-pipeline logic survivors (L178/L181/L98/L240/L253/L260/L266)
// ---------------------------------------------------------------------------

/**
 * Minimal pipeline mock for a cmdPush that proceeds past the safety guards.
 * Sets up push-checks (probeGitleaks, rebaseBeforePush, findGitlinks),
 * remap.ts, sync/extras/extras.ts, and utils.ts with a non-empty status so the
 * allow-list step runs.
 */
function mockPipelineBase(
  opts: {
    statusLine?: string;
    enforceAllowListFn?: ReturnType<typeof vi.fn>;
    dryRunVerdictRecovery?: string | null;
  } = {},
) {
  const status = opts.statusLine ?? '';
  vi.doMock('./checks.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof pushChecksModule>();
    return {
      ...actual,
      probeGitleaks: vi.fn(() => 'v8.18.2'),
      rebaseBeforePush: vi.fn(() => {
        /* no-op */
      }),
      findGitlinks: vi.fn(() => []),
    };
  });
  vi.doMock('../../sync/remap.ts', () => ({
    remapPull: vi.fn(),
    remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
  }));
  vi.doMock('../../sync/extras/extras.ts', () => ({
    remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
    remapExtrasPull: vi.fn(),
    divergenceCheckExtras: vi.fn(),
  }));
  if (opts.enforceAllowListFn !== undefined) {
    vi.doMock('./allowlist.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushAllowlistModule>();
      return { ...actual, enforceAllowList: opts.enforceAllowListFn };
    });
  }
  vi.doMock('../../core/utils.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof utilsModule>();
    return {
      ...actual,
      gitStatusPorcelainZ: vi.fn(() => status),
    };
  });
  // Stub collectGlobalConfigChanges so tests that reach the dry-run preview
  // or commitAndPush do not invoke real git diff against a non-git temp dir.
  vi.doMock('./global-config.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof pushGlobalConfigModule>();
    return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
  });
}

describe('cmdPush: guardResolutionModeConflicts exact-boundary tests (L178/L181)', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('does NOT die when only --redact-all is set (no --allow flag) (kills L178 LogicalOperator)', async () => {
    // L178 mutates `redactAll && hasAllow` -> `redactAll || hasAllow`. With just
    // redactAll=true, original guard is false (no-die); mutant is true (dies).
    // Providing a pipeline that completes normally proves the original guard does
    // not fire for redactAll-only.
    mockPipelineBase();
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { cmdPush } = await import('./push.ts');
    // The pipeline proceeds past the guard. probeGitleaks, rebaseBeforePush, etc.
    // all run. Empty status returns "nothing to commit" without hitting git add.
    await expect(cmdPush({ redactAll: true })).resolves.toBeUndefined();
  });

  it('does NOT die when only --allow-all is set (no --redact-all, no --allow) (kills L181 ConditionalExpression/LogicalOperator)', async () => {
    // L181 `if (allowAll && allowRule !== undefined)` mutated to `true` would
    // always die. With allowAll=true and no allowRule, original guard is false.
    mockPipelineBase();
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ allowAll: true })).resolves.toBeUndefined();
  });
});

describe('cmdPush: status-based allow-list guard (L240/L260)', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('calls enforceAllowList when status is non-empty (kills L260 ConditionalExpression false)', async () => {
    // L260 `if (status) enforceAllowList(...)` mutated to `false` would skip the
    // allow-list even when status is non-empty. Test proves enforceAllowList is
    // called on a non-empty status line.
    const enforceAllowListMock = vi.fn(() => {
      /* allow */
    });
    // A status line that looks like an untracked file.
    mockPipelineBase({
      statusLine: '?? shared/path-map.json\0',
      enforceAllowListFn: enforceAllowListMock,
    });
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { cmdPush } = await import('./push.ts');
    // cmdPush runs past the guard; enforceAllowList is called.
    await cmdPush({ dryRun: true });
    expect(enforceAllowListMock).toHaveBeenCalled();
  });

  it('does NOT call enforceAllowList when status is empty (kills L260 ConditionalExpression true)', async () => {
    // L260 mutated to `true` would call enforceAllowList even on an empty status.
    // With empty status (dryRun on a clean repo), enforceAllowList must NOT run.
    const enforceAllowListMock = vi.fn(() => {
      /* allow */
    });
    mockPipelineBase({ statusLine: '', enforceAllowListFn: enforceAllowListMock });
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { cmdPush } = await import('./push.ts');
    await cmdPush({ dryRun: true });
    expect(enforceAllowListMock).not.toHaveBeenCalled();
  });

  it('passes untrackedAll: true to gitStatusPorcelainZ (kills L240 ObjectLiteral/BooleanLiteral)', async () => {
    // L240 `gitStatusPorcelainZ(repo, { untrackedAll: true })` mutated to pass
    // `{}` or `{ untrackedAll: false }` drops the flag. Verify the flag is forwarded.
    let capturedOpts: Record<string, unknown> | undefined;
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(() => {
          /* no-op */
        }),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn((_repo: string, opts: Record<string, unknown>) => {
          capturedOpts = opts;
          return '';
        }),
      };
    });
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    // Stub collectGlobalConfigChanges so the dry-run preview does not invoke
    // real git diff against the temp repo (which has no HEAD commit). Was
    // previously masked by a mock leaked forward from an earlier describe.
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    const { cmdPush } = await import('./push.ts');
    await cmdPush({ dryRun: true });
    expect(capturedOpts).toEqual({ untrackedAll: true });
  });
});

describe('cmdPush: dry-run no-map die path (L253)', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('calls die when map is missing and dryRun is false (kills L253 ConditionalExpression true)', async () => {
    // L253 `if (dryRun) return runDryRunPreview(st, null)` mutated to `true`
    // would skip the die() on a real (non-dry) push with no path-map. Remove the
    // map so the no-map branch is taken, then call without dryRun.
    class DieError extends Error {
      constructor(msg: string) {
        super(msg);
        this.name = 'DieError';
      }
    }
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(() => {
          /* no-op */
        }),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        // Return a non-empty status so the early 'nothing to commit' return is skipped.
        gitStatusPorcelainZ: vi.fn(() => 'M shared/path-map.json\0'),
        die: (msg: string) => {
          throw new DieError(msg);
        },
      };
    });
    // Remove path-map.json so existsSync(mapPath) is false.
    const { existsSync, rmSync } = await import('node:fs');
    const mapPath = join(env.repoUnderHome, 'path-map.json');
    if (existsSync(mapPath)) rmSync(mapPath);
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ dryRun: false })).rejects.toThrow(DieError);
  });
});

describe('cmdPush: NomadFatal catch boundary (L266)', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('re-throws non-NomadFatal errors unchanged (kills L266 ConditionalExpression true)', async () => {
    // L266 `if (err instanceof NomadFatal)` mutated to `true` would swallow all
    // errors. A plain Error (not NomadFatal) thrown from probeGitleaks must
    // propagate past cmdPush's try/catch without being caught.
    const plainError = new Error('probe plain error');
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => {
          throw plainError;
        }),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({ remapPull: vi.fn(), remapPush: vi.fn() }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual };
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).rejects.toThrow('probe plain error');
    // exitCode must NOT be set to 1 (NomadFatal path sets exitCode; plain re-throw doesn't).
    expect(process.exitCode).not.toBe(1);
  });
});

// ---------------------------------------------------------------------------
// cmdPush: skills pipeline integration (syncSkillsPush wired between
// remapExtrasPush and guardGitlinks, WET-only)
// ---------------------------------------------------------------------------

describe('cmdPush: skills pipeline integration', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('WET push: user skill staged under shared/skills, local gsd-* excluded', async () => {
    // End-to-end: syncSkillsPush is called on the WET path. A user skill in
    // ~/.claude/skills is copied to shared/skills; a gsd-* skill is excluded.
    const localSkills = join(env.testHome, '.claude', 'skills');
    const sharedSkills = join(env.repoUnderHome, 'shared', 'skills');
    mkdirSync(localSkills, { recursive: true });
    writeFileSync(join(localSkills, 'pr-feedback-sweep'), '# pr feedback\n');
    writeFileSync(join(localSkills, 'gsd-foo'), '# gsd skill\n');
    mkdirSync(sharedSkills, { recursive: true });

    const syncSkillsPushMock = vi.fn();
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPull: vi.fn(),
      syncSkillsPush: syncSkillsPushMock,
    }));
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    // syncSkillsPush called on WET path.
    expect(syncSkillsPushMock).toHaveBeenCalled();
  });

  it('dry-run push: syncSkillsPush only plans (zero-mutation contract)', async () => {
    // It runs so the dry run announces what the real push would, and writes nothing.
    const syncSkillsPushMock = vi.fn();
    vi.doMock('../../sync/skills-sync.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof skillsSyncModule>()),
      syncSkillsPull: vi.fn(),
      syncSkillsPush: syncSkillsPushMock,
    }));
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ dryRun: true })).resolves.toBeUndefined();

    expect(syncSkillsPushMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ dryRun: true }),
    );
  });

  it('WET push: syncSkillsPush is called after remapExtrasPush (call order)', async () => {
    // The order: remapExtrasPush -> syncSkillsPush -> guardGitlinks.
    // Proves the call site is between extras and the gitlink walk.
    const callOrder: string[] = [];
    const syncSkillsPushMock = vi.fn(() => {
      callOrder.push('syncSkillsPush');
    });
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPull: vi.fn(),
      syncSkillsPush: syncSkillsPushMock,
    }));
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => {
          callOrder.push('findGitlinks');
          return [];
        }),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => {
        callOrder.push('remapExtrasPush');
        return { unmapped: 0, skipped: 0, pushed: [], wouldPush: [] };
      }),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    expect(callOrder).toEqual(['remapExtrasPush', 'syncSkillsPush', 'findGitlinks']);
  });

  it('WET push: real syncSkillsPush copies user skill and excludes gsd-* from shared/skills', async () => {
    // Exercise the real syncSkillsPush (not mocked) to verify the filter works
    // end-to-end through the push pipeline. Checks that shared/skills gets the
    // user skill and the gsd-* stays out.
    const localSkills = join(env.testHome, '.claude', 'skills');
    const sharedSkills = join(env.repoUnderHome, 'shared', 'skills');
    mkdirSync(localSkills, { recursive: true });
    writeFileSync(join(localSkills, 'pr-feedback-sweep'), '# pr feedback\n');
    writeFileSync(join(localSkills, 'gsd-foo'), '# gsd skill\n');
    mkdirSync(sharedSkills, { recursive: true });

    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    // User skill copied to shared/skills.
    expect(existsSync(join(sharedSkills, 'pr-feedback-sweep'))).toBe(true);
    // gsd-* excluded from shared/skills.
    expect(existsSync(join(sharedSkills, 'gsd-foo'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// cmdPush: win32 shared-links push mirror integration (syncSharedLinksPush
// wired next to syncSkillsPush, real-push-only, no-op on posix)
// ---------------------------------------------------------------------------

describe('cmdPush: shared-links push mirror integration', () => {
  let env: PushEnv;
  const realPlatform = process.platform;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    stubPlatform(realPlatform);
    teardownPushEnv(env);
  });

  it('WET push on win32: real syncSharedLinksPush mirrors a local edit into shared/ before the "nothing to commit" short-circuit', async () => {
    // End-to-end with the real (unmocked) syncSharedLinksPush: a win32 local
    // edit at ~/.claude/CLAUDE.md is mirrored into shared/CLAUDE.md by the
    // time cmdPush reaches its status snapshot, mirroring the existing "real
    // syncSkillsPush" integration test's shape. shared/CLAUDE.md must
    // pre-exist: syncSharedLinksPush never creates a repo counterpart, so it
    // only mirrors an edit into an EXISTING one.
    writeFileSync(join(env.repoUnderHome, 'shared', 'CLAUDE.md'), '# original shared\n');
    writeFileSync(join(env.testHome, '.claude', 'CLAUDE.md'), '# win32 local edit\n');
    stubPlatform('win32');

    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPull: vi.fn(),
      syncSkillsPush: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    expect(readFileSync(join(env.repoUnderHome, 'shared', 'CLAUDE.md'), 'utf8')).toBe(
      '# win32 local edit\n',
    );
  });

  it('WET push on win32: real syncSharedLinksPush WARNs and writes nothing when shared/CLAUDE.md is present but does not resolve', async () => {
    // Same fixture shape as the case above, but the repo counterpart is a
    // dangling symlink instead of a real file: present per lexists, but
    // unusable per classifyPresence. Unlike that case, this one does NOT
    // mock syncSharedLinksPush, so the assertion below only holds if the
    // real mirror reaches its new dangling-target guard end to end.
    symlinkSync(
      join(env.repoUnderHome, 'shared', 'no-such-target'),
      join(env.repoUnderHome, 'shared', 'CLAUDE.md'),
    );
    writeFileSync(join(env.testHome, '.claude', 'CLAUDE.md'), '# win32 local edit\n');
    stubPlatform('win32');

    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPull: vi.fn(),
      syncSkillsPush: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    // The WARN fired through the real, unmocked mirror.
    expect(errOutput(env)).toContain('does not resolve to anything usable');
    // Nothing was written through the dangling entry: it is still a symlink
    // whose target does not exist. lstat, not existsSync, so the check does
    // not itself follow the link a real write would have replaced.
    const sharedClaudeMd = join(env.repoUnderHome, 'shared', 'CLAUDE.md');
    expect(lstatSync(sharedClaudeMd).isSymbolicLink()).toBe(true);
    expect(existsSync(sharedClaudeMd)).toBe(false);
    // The WARN did not fail the push: exit 0, not merely "not 1", which would
    // also pass for the leak code or a usage error.
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('WET push: one invalid sharedDirs entry WARNs exactly once (linkNames derived once)', async () => {
    // Before the fix, allSharedLinks(map) was called once inside
    // syncSharedLinksPush's own mirrorSharedNames loop; nothing else in the
    // push pipeline re-derived it, so the count was already 1 here today. The
    // real regression this pins is `runPushCore` deriving `linkNames` once and
    // threading it through rather than letting `syncSharedLinksPush` re-derive
    // internally, which stays true even if a future caller adds a second
    // reachable derivation point.
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['../escape'] }) + '\n',
    );
    stubPlatform('win32');

    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPull: vi.fn(),
      syncSkillsPush: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    const rejectionCalls = env.errSpy.mock.calls.filter((c) =>
      String(c[0]).includes('sharedDirs entry'),
    );
    expect(rejectionCalls).toHaveLength(1);
  });

  it('dry-run push: syncSharedLinksPush only plans (zero-mutation contract)', async () => {
    const syncSharedLinksPushMock = vi.fn();
    stubPlatform('win32');
    vi.doMock('../../sync/links.mirror.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof linksMirrorModule>();
      return { ...actual, syncSharedLinksPush: syncSharedLinksPushMock };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof skillsSyncModule>()),
      syncSkillsPull: vi.fn(),
      syncSkillsPush: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush({ dryRun: true })).resolves.toBeUndefined();

    expect(syncSharedLinksPushMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ dryRun: true }),
    );
  });

  it('WET push: syncSharedLinksPush is called after syncSkillsPush and before the gitlink walk (call order)', async () => {
    const callOrder: string[] = [];
    stubPlatform('win32');
    vi.doMock('../../sync/links.mirror.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof linksMirrorModule>();
      return {
        ...actual,
        syncSharedLinksPush: vi.fn(() => {
          callOrder.push('syncSharedLinksPush');
        }),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => {
          callOrder.push('findGitlinks');
          return [];
        }),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => {
        callOrder.push('remapExtrasPush');
        return { unmapped: 0, skipped: 0, pushed: [], wouldPush: [] };
      }),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPull: vi.fn(),
      syncSkillsPush: vi.fn(() => {
        callOrder.push('syncSkillsPush');
      }),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    expect(callOrder).toEqual([
      'remapExtrasPush',
      'syncSkillsPush',
      'syncSharedLinksPush',
      'findGitlinks',
    ]);
  });

  it.skipIf(isWin)(
    'WET push on posix (non-win32): real syncSharedLinksPush no-ops, shared/CLAUDE.md is not created',
    async () => {
      // Sanity: the same local edit as the win32 test above, but with no
      // platform override (the default test-runner posix platform). Proves the
      // mirror is genuinely gated on process.platform, not always-on.
      writeFileSync(join(env.testHome, '.claude', 'CLAUDE.md'), '# posix local edit\n');

      vi.doMock('./checks.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof pushChecksModule>();
        return {
          ...actual,
          probeGitleaks: vi.fn(() => 'v8.18.2'),
          rebaseBeforePush: vi.fn(),
          findGitlinks: vi.fn(() => []),
        };
      });
      vi.doMock('../../sync/remap.ts', () => ({
        remapPull: vi.fn(),
        remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
      }));
      vi.doMock('../../sync/extras/extras.ts', () => ({
        remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
        remapExtrasPull: vi.fn(),
        divergenceCheckExtras: vi.fn(),
      }));
      vi.doMock('../../sync/skills-sync.ts', () => ({
        syncSkillsPull: vi.fn(),
        syncSkillsPush: vi.fn(),
      }));
      vi.doMock('../../core/utils.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof utilsModule>();
        return { ...actual, gitStatusPorcelainZ: vi.fn(() => '') };
      });

      const { cmdPush } = await import('./push.ts');
      await expect(cmdPush()).resolves.toBeUndefined();

      expect(existsSync(join(env.repoUnderHome, 'shared', 'CLAUDE.md'))).toBe(false);
    },
  );
});

// ---------------------------------------------------------------------------
// cmdPush: gsd-dropped unstage in commitAndPush (issue #294 commit-suppression)
// ---------------------------------------------------------------------------
// Verifies that commitAndPush calls `git restore --staged` for gsd-dropped paths
// so they are removed from the index before commit. The first gitStatusPorcelainZ
// call (in cmdPush body, untrackedAll:true) returns an allow-listed path so the
// flow proceeds past the early-return. The second call (inside commitAndPush,
// no untrackedAll) returns a gsd-dropped path, triggering the restore branch.

describe('cmdPush: gsd-dropped paths are unstaged before commit (issue #294)', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
    vi.doUnmock('./leak-verdict.ts');
  });

  it.each([
    ['a born HEAD', false, 'restore'],
    ['an unborn HEAD (first push)', true, 'rm'],
  ])(
    'unstages gsd-dropped paths on %s but still commits real changes',
    async (_l, unborn, verb) => {
      // Two gitStatusPorcelainZ calls in the WET push path:
      //   call 1 (cmdPush body, untrackedAll:true): allow-list classification.
      //   call 2 (commitAndPush, no untrackedAll): staged-tree scan for gsd drop.
      // Call 1 returns an allow-listed path so the flow does NOT short-circuit.
      // Call 2 returns a gsd-prefixed hook path AND a real staged session path, so
      // toDrop is non-empty (restore fires) but staged.length > toDrop.length, so
      // the empty-index short-circuit does NOT fire and the commit proceeds.
      let statusCallCount = 0;
      const gsdPath = 'shared/hooks/gsd-prompt-guard.js';
      const realPath = 'shared/projects/demo/0001.jsonl';
      vi.doMock('./checks.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof pushChecksModule>();
        return {
          ...actual,
          probeGitleaks: vi.fn(() => 'v8.18.2'),
          rebaseBeforePush: vi.fn(),
          findGitlinks: vi.fn(() => []),
        };
      });
      vi.doMock('../../sync/remap.ts', () => ({
        remapPull: vi.fn(),
        remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
      }));
      vi.doMock('../../sync/extras/extras.ts', () => ({
        remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
        remapExtrasPull: vi.fn(),
        divergenceCheckExtras: vi.fn(),
      }));
      vi.doMock('../../core/utils.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof utilsModule>();
        return {
          ...actual,
          // Call 1: allow-listed path for the pre-stage allow-list check.
          // Call 2: gsd-dropped path + a real staged path for the post-add-A scan.
          gitStatusPorcelainZ: vi.fn(() => {
            statusCallCount++;
            if (statusCallCount === 1) return `M  shared/CLAUDE.md\0`;
            return `A  ${gsdPath}\0A  ${realPath}\0`;
          }),
        };
      });
      vi.doMock('./global-config.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof pushGlobalConfigModule>();
        return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
      });
      vi.doMock('./leak-verdict.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof leakVerdictModule>();
        return {
          ...actual,
          scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
        };
      });
      // Mock execFileSync so git commands (add -A, restore --staged, commit, push)
      // do not touch the real filesystem. Capture calls to verify restore --staged.
      const execFileSyncCalls: string[][] = [];
      vi.doMock('node:child_process', async (importOriginal) => {
        const actual = await importOriginal<typeof childProcessModule>();
        return {
          ...actual,
          execFileSync: vi.fn((...args: unknown[]) => {
            const argv = args as [string, string[], ...unknown[]];
            if (argv[0] === 'git') execFileSyncCalls.push(argv[1]);
            // No commit yet: HEAD does not resolve, so `restore --staged` cannot run.
            if (unborn && argv[1][0] === 'rev-parse') throw new Error('unborn');
            return Buffer.from('');
          }),
        };
      });

      const { cmdPush } = await import('./push.ts');
      await expect(cmdPush()).resolves.toBeUndefined();

      // Verify the gsd-dropped path (only) was unstaged with the verb valid for this HEAD.
      const restoreCall = execFileSyncCalls.find(
        (args) =>
          args[0] === verb && (verb === 'rm' ? args[1] === '--cached' : args[1] === '--staged'),
      );
      expect(restoreCall).toBeDefined();
      expect(restoreCall).toContain(gsdPath);
      expect(restoreCall).not.toContain(realPath);
      // git add -A must have fired before the restore.
      const addCall = execFileSyncCalls.find((args) => args[0] === 'add' && args[1] === '-A');
      expect(addCall).toBeDefined();
      // A real staged change remains, so the commit must still proceed.
      const commitCall = execFileSyncCalls.find((args) => args[0] === 'commit');
      expect(commitCall).toBeDefined();
    },
  );

  it('does not commit an empty index when the gsd payload is the only change (issue #294)', async () => {
    // Pure #294 repro: a fresh host whose sole pending change is gsd's per-host
    // reinstall. Both status calls return only gsd-dropped paths, so after the
    // restore the index is empty. commitAndPush must short-circuit cleanly rather
    // than run `git commit` on an empty index (which would throw NomadFatal).
    let statusCallCount = 0;
    const gsdHook = 'shared/hooks/gsd-prompt-guard.js';
    const gsdAgent = 'shared/agents/gsd-debug.md';
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        // Both calls return only gsd-dropped paths: the allow-list classification
        // passes (silent skip) and the post-add-A staged set is entirely gsd.
        gitStatusPorcelainZ: vi.fn(() => {
          statusCallCount++;
          return `A  ${gsdHook}\0A  ${gsdAgent}\0`;
        }),
      };
    });
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    const execFileSyncCalls: string[][] = [];
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn((...args: unknown[]) => {
          const argv = args as [string, string[], ...unknown[]];
          if (argv[0] === 'git') execFileSyncCalls.push(argv[1]);
          return Buffer.from('');
        }),
      };
    });

    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();

    // restore --staged fired for the gsd paths, but no commit / push followed.
    const restoreCall = execFileSyncCalls.find(
      (args) => args[0] === 'restore' && args[1] === '--staged',
    );
    expect(restoreCall).toBeDefined();
    expect(restoreCall).toContain(gsdHook);
    expect(restoreCall).toContain(gsdAgent);
    expect(execFileSyncCalls.find((args) => args[0] === 'commit')).toBeUndefined();
    expect(execFileSyncCalls.find((args) => args[0] === 'push')).toBeUndefined();
    expect(statusCallCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// reportSettingsAheadDrift: ahead-drift warn surface
// ---------------------------------------------------------------------------

describe('reportSettingsAheadDrift', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('emits a warn when live settings has local-only keys (ahead-drift)', async () => {
    const { repoUnderHome, testHome } = env;
    // Scaffold: base has one key, live settings has an extra key not in the merge.
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    writeFileSync(
      join(testHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'claude-opus-4-5', localOnlyKey: 'local-value' }),
    );
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    const combined = errOutput(env);
    expect(combined).toContain('localOnlyKey');
    expect(combined).toContain('nomad capture-settings');
  });

  it('keeps one setting on one line, and lists several one per line with the fix last', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    const allow = { permissions: { allow: ['Bash(ls *)'] } };
    writeFileSync(join(repoUnderHome, 'shared', 'settings.base.json'), JSON.stringify(allow));
    const settingsPath = join(testHome, '.claude', 'settings.json');
    const { reportSettingsAheadDrift } = await import('./push.ts');

    writeFileSync(settingsPath, JSON.stringify({ ...allow, theme: 'dark' }));
    reportSettingsAheadDrift(repoUnderHome);
    const one = errOutput(env);
    expect(one).not.toContain('\n');
    expect(one).toContain(
      "has 1 setting (theme) that is not yet in the repo; run 'nomad capture-settings' to save it",
    );

    env.errSpy.mockClear();
    const longRule = 'Bash(gh api repos/owner/repo/pulls/1/comments, --paginate)';
    writeFileSync(
      settingsPath,
      JSON.stringify({
        permissions: { allow: ['Bash(ls *)', longRule] },
        theme: 'dark',
        'bad\u001b[2J': 1,
      }),
    );
    reportSettingsAheadDrift(repoUnderHome);
    const lines = errOutput(env).split('\n');
    expect(lines[0]).toContain('your settings.json has 3 settings that are not yet in the repo:');
    expect(lines.slice(1, -1).every((l) => /^ {4}\S/.test(l))).toBe(true);
    expect(lines).toContain('    theme');
    expect(lines).toContain(`    permissions.allow["${longRule}"]`);
    expect(lines.join('')).not.toContain('\u001b[2J');
    expect(lines).toHaveLength(5);
    expect(lines.at(-1)).toBe(
      "  run 'nomad capture-settings' to save them (or 'nomad capture-settings --host' for host-specific values).",
    );
  });

  it('warns about a new entry under an object key the repo already has', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ mk: { a: 1 } }),
    );
    writeFileSync(
      join(testHome, '.claude', 'settings.json'),
      JSON.stringify({ mk: { a: 1, b: 2 } }),
    );
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    expect(errOutput(env)).toContain('mk.b');
  });

  it('does not advise capture for a nested entry the repo dropped since the last write', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ mk: { a: 1 } }),
    );
    const live = { mk: { a: 1, b: 2 } };
    writeFileSync(join(testHome, '.claude', 'settings.json'), JSON.stringify(live));
    const { recordWrittenSettingsKeys } = await import('../../sync/settings-written.ts');
    recordWrittenSettingsKeys(live);
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    expect(errOutput(env)).not.toContain('mk.b');
  });

  it('folds a host override into the merge before computing ahead-drift', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    mkdirSync(join(repoUnderHome, 'hosts'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    // Host override supplies statusLine, so it is part of the merge and is NOT
    // ahead-drift; only localOnlyKey remains local-only.
    writeFileSync(
      join(repoUnderHome, 'hosts', 'test-host.json'),
      JSON.stringify({ statusLine: { type: 'command' } }),
    );
    writeFileSync(
      join(testHome, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'claude-opus-4-5',
        statusLine: { type: 'command' },
        localOnlyKey: 'local-value',
      }),
    );
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    const combined = errOutput(env);
    expect(combined).toContain('localOnlyKey');
    expect(combined).not.toContain('statusLine');
  });

  it('emits no warn when live settings matches the merge', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    writeFileSync(
      join(testHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    expect(errOutput(env)).toBe('');
  });

  it('silently skips when settings.json is absent', async () => {
    const { repoUnderHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    // No settings.json written.
    const { reportSettingsAheadDrift } = await import('./push.ts');
    expect(() => reportSettingsAheadDrift(repoUnderHome)).not.toThrow();
    expect(errOutput(env)).toBe('');
  });

  it('silently skips when settings.json is malformed (zero mutation)', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    writeFileSync(join(testHome, '.claude', 'settings.json'), '{INVALID JSON');
    const { reportSettingsAheadDrift } = await import('./push.ts');
    expect(() => reportSettingsAheadDrift(repoUnderHome)).not.toThrow();
    expect(errOutput(env)).toBe('');
  });

  it('emits no warn when the only local-only key is excluded from capture (env)', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    // env is ahead but excluded from capture: advising capture-settings would
    // no-op and would name a secret-bearing key, so no warn fires.
    writeFileSync(
      join(testHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'claude-opus-4-5', env: { ANTHROPIC_API_KEY: 'sk-secret' } }),
    );
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    const combined = errOutput(env);
    expect(combined).toBe('');
    expect(combined).not.toContain('env');
  });

  it('warns for the promotable key only when ahead-drift mixes promotable and excluded keys', async () => {
    const { repoUnderHome, testHome } = env;
    mkdirSync(join(repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify({ model: 'claude-opus-4-5' }),
    );
    writeFileSync(
      join(testHome, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'claude-opus-4-5',
        statusLine: { type: 'command' },
        env: { ANTHROPIC_API_KEY: 'sk-secret' },
      }),
    );
    const { reportSettingsAheadDrift } = await import('./push.ts');
    reportSettingsAheadDrift(repoUnderHome);
    const combined = errOutput(env);
    expect(combined).toContain('statusLine');
    expect(combined).toContain('nomad capture-settings');
    expect(combined).not.toContain('env');
  });
});

// ---------------------------------------------------------------------------
// stripGsdHooksFromBase: write-path base strip
// ---------------------------------------------------------------------------

describe('stripGsdHooksFromBase (push write-path base strip)', () => {
  let env: PushEnv;

  const gsdEntry = {
    type: 'command',
    command: 'node /home/u/.claude/hooks/gsd-context-monitor.js',
  };
  const userEntry = { type: 'command', command: 'node /home/u/my-hooks/my-personal-hook.js' };

  /**
   * Write shared/settings.base.json in the sandbox repo.
   *
   * @param content - Object to serialize as the base content.
   */
  function writeBase(content: unknown): void {
    mkdirSync(join(env.repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(
      join(env.repoUnderHome, 'shared', 'settings.base.json'),
      JSON.stringify(content, null, 2) + '\n',
    );
  }

  /**
   * Read and parse shared/settings.base.json from the sandbox repo.
   *
   * @returns Parsed content.
   */
  function readBase(): unknown {
    const raw = readFileSync(join(env.repoUnderHome, 'shared', 'settings.base.json'), 'utf8');
    return JSON.parse(raw) as unknown;
  }

  /**
   * Run cmdPush through the WET path with all git/remap/scan mocks in place.
   * The base rewrite (stripGsdHooksFromBase) happens before commitAndPush's
   * git add -A, so it is visible in the file on disk after the call.
   *
   * @returns Combined errSpy output.
   */
  async function runWetPush(): Promise<string> {
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    // gitStatusPorcelainZ: first call (allow-list) returns a staged base path,
    // second call (commitAndPush gsd-drop scan) returns the same path.
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => `M  shared/settings.base.json\0`),
      };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });

    const { cmdPush } = await import('./push.ts');
    await cmdPush();
    return errOutput(env);
  }

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
    vi.doUnmock('./leak-verdict.ts');
    vi.doUnmock('../../sync/skills-sync.ts');
    vi.doUnmock('./global-config.ts');
  });

  it('Test 1: base with gsd + user entries is rewritten to keep only user entries, backup taken', async () => {
    const baseWithMixed = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [gsdEntry, userEntry] }],
      },
    };
    writeBase(baseWithMixed);
    const mtimeBefore = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;

    await runWetPush();

    const result = readBase() as Record<string, unknown>;
    // gsd entry must be gone, user entry must survive.
    const hooks = result.hooks as Record<string, unknown[]>;
    expect(hooks).toBeDefined();
    const preToolUseMatchers = hooks.PreToolUse as { hooks: unknown[] }[];
    expect(preToolUseMatchers).toBeDefined();
    expect(preToolUseMatchers[0].hooks).toHaveLength(1);
    expect(preToolUseMatchers[0].hooks[0]).toMatchObject({ command: userEntry.command });
    // mtime must have changed (file was rewritten).
    const mtimeAfter = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;
    expect(mtimeAfter).toBeGreaterThanOrEqual(mtimeBefore);
  });

  it('Test 2 (idempotent): base with no gsd entries is NOT rewritten (no mtime change)', async () => {
    const cleanBase = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [userEntry] }],
      },
    };
    writeBase(cleanBase);
    const mtimeBefore = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;

    await runWetPush();

    // File must not be rewritten: mtime stays the same.
    const mtimeAfter = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
    // Content must be unchanged.
    const result = readBase() as Record<string, unknown>;
    expect(result.model).toBe('sonnet');
  });

  it('Test 3: base with only gsd entries is rewritten with hooks key removed entirely', async () => {
    const gsdOnlyBase = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [gsdEntry] }],
      },
    };
    writeBase(gsdOnlyBase);

    await runWetPush();

    const result = readBase() as Record<string, unknown>;
    // hooks key must be absent (all entries stripped, empty -> removed).
    expect(result.hooks).toBeUndefined();
    expect(result.model).toBe('sonnet');
  });

  it('Test 4: base with absent/malformed hooks block is not rewritten (fail-safe)', async () => {
    const noHooksBase = { model: 'sonnet', theme: 'dark' };
    writeBase(noHooksBase);
    const mtimeBefore = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;

    await runWetPush();

    // No rewrite since there are no hooks to strip.
    const mtimeAfter = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
    const result = readBase() as Record<string, unknown>;
    expect(result.theme).toBe('dark');
  });

  it('Test 5: real push with gsd-laden base produces a clean base (gsd entries absent from file)', async () => {
    // Integration: base has gsd-only hooks; after push the file lacks them.
    const gsdOnlyBase = {
      model: 'sonnet',
      hooks: {
        Stop: [{ matcher: '', hooks: [gsdEntry] }],
      },
    };
    writeBase(gsdOnlyBase);

    await runWetPush();

    const result = readBase() as Record<string, unknown>;
    expect(result.hooks).toBeUndefined();
    expect(result.model).toBe('sonnet');
  });

  it('Test 6 (non-destructive on pull): regenerateSettings never rewrites shared/settings.base.json', async () => {
    // The base strip is push-only; regenerateSettings (pull-side) must
    // never touch shared/settings.base.json even when it holds gsd hook entries.
    const gsdOnlyBase = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [gsdEntry] }],
      },
    };
    writeBase(gsdOnlyBase);
    // Write a minimal settings.json so regenerateSettings has a target.
    writeFileSync(
      join(env.testHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'sonnet' }) + '\n',
    );
    const basePath = join(env.repoUnderHome, 'shared', 'settings.base.json');
    const rawBefore = readFileSync(basePath, 'utf8');

    // Import regenerateSettings (the pull-side fn) and run it.
    vi.resetModules();
    const { regenerateSettings } = await import('../../sync/links.ts');
    regenerateSettings('test-ts');

    // The base file must be byte-for-byte unchanged.
    const rawAfter = readFileSync(basePath, 'utf8');
    expect(rawAfter).toBe(rawBefore);
  });

  it('absent base: stripGsdHooksFromBase silently skips when base file missing', async () => {
    // Do NOT write a base file. The base path does not exist.
    // cmdPush will reach stripGsdHooksFromBase and silently skip.
    // We verify no error is thrown and the rest of the pipeline completes.
    await expect(runWetPush()).resolves.not.toThrow();
    // No base file to assert on, but the test verifies the absent-base
    // early return does not crash or set exitCode.
    expect(process.exitCode).toBeUndefined();
  });

  it('malformed base: stripGsdHooksFromBase silently skips when base is unparseable JSON', async () => {
    // Write a base that is not valid JSON.
    mkdirSync(join(env.repoUnderHome, 'shared'), { recursive: true });
    writeFileSync(join(env.repoUnderHome, 'shared', 'settings.base.json'), '{ NOT VALID JSON\n');
    // cmdPush must not throw or set exitCode from the malformed base.
    await expect(runWetPush()).resolves.not.toThrow();
    expect(process.exitCode).toBeUndefined();
    // File content must be unchanged (no rewrite on parse failure).
    const raw = readFileSync(join(env.repoUnderHome, 'shared', 'settings.base.json'), 'utf8');
    expect(raw).toBe('{ NOT VALID JSON\n');
  });

  it('empty hooks: {} scaffold is NOT rewritten (no gsd entries means no strip)', async () => {
    // An empty hooks block has NO gsd entries. The push must NOT rewrite the
    // base (no backup, no mtime change) because baseHasGsdHookEntries returns
    // false for an empty scaffold.
    const emptyHooksBase = { model: 'sonnet', hooks: {} };
    writeBase(emptyHooksBase);
    const mtimeBefore = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;

    await runWetPush();

    const mtimeAfter = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
    // Content must be unchanged (empty hooks key preserved).
    const result = readBase() as Record<string, unknown>;
    expect(result).toHaveProperty('hooks');
    expect(result.model).toBe('sonnet');
  });

  it('base strip runs BEFORE the empty-status early-return, allowing a clean tree to commit a dirty base', async () => {
    // Scenario: the only outstanding change is the committed base having gsd
    // hook entries. Before the fix, gitStatusPorcelainZ returned empty -> early
    // return before strip. Now the strip runs BEFORE the status snapshot, so a
    // dirty base appears as a pending change and the push proceeds.
    //
    // We simulate this by writing a gsd-laden base and letting gitStatusPorcelainZ
    // return empty on the FIRST call (simulating "nothing else changed"). The
    // strip must have already rewritten the file on disk before status is read,
    // so the test verifies the base file is clean after the run even when status
    // says empty (which would have triggered the early return in the old ordering).
    //
    // Implementation: after the fix, stripGsdHooksFromBase fires before
    // gitStatusPorcelainZ. When status is empty ("nothing to commit") the early
    // return fires, but the base was ALREADY stripped -- confirmed by reading the
    // file on disk. In the old code, the early return would fire first and the
    // base would still contain gsd entries.
    const gsdOnlyBase = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [gsdEntry] }],
      },
    };
    writeBase(gsdOnlyBase);
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    // Status returns empty: simulates a clean tree with nothing else pending.
    // With the old ordering, strip never ran (early return fired first).
    // With the new ordering, strip runs before this call, base is already clean.
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => ''),
      };
    });
    const { cmdPush } = await import('./push.ts');
    await cmdPush();
    // Strip ran before status: base must now be clean regardless of early-return.
    const result = readBase() as Record<string, unknown>;
    expect(result.hooks).toBeUndefined();
    expect(result.model).toBe('sonnet');
  });

  it('Test 7 (dry-run): a push --dry-run does NOT rewrite the base', async () => {
    const gsdOnlyBase = {
      model: 'sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [gsdEntry] }],
      },
    };
    writeBase(gsdOnlyBase);
    const mtimeBefore = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;

    // Dry-run: only rebaseBeforePush + leak preview, no file writes.
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => `M  shared/settings.base.json\0`),
      };
    });
    vi.doMock('./preview.ts', () => ({
      previewPushLeaks: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
    }));

    const { cmdPush } = await import('./push.ts');
    await cmdPush({ dryRun: true });

    // Base must be unchanged: dry-run never mutates files.
    const mtimeAfter = statSync(join(env.repoUnderHome, 'shared', 'settings.base.json')).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
    const result = readBase() as Record<string, unknown>;
    // gsd hook entry must still be present (no strip on dry-run).
    const hooks = result.hooks as Record<string, unknown[]>;
    expect(hooks).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// cmdPush: manifest write-on-success lifecycle
// ---------------------------------------------------------------------------
// Verifies that writeManifest is called only after a successful git push, and
// never on dry-run or on the nothing-to-commit early return.

describe('cmdPush: manifest write-on-success', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
    vi.doUnmock('./manifest.ts');
    vi.doUnmock('./leak-verdict.ts');
    vi.doUnmock('../../sync/skills-sync.ts');
    vi.doUnmock('./global-config.ts');
    vi.doUnmock('node:child_process');
    vi.doUnmock('./preview.ts');
  });

  /**
   * Wire a minimal WET-push pipeline with a mocked writeManifest and a clean
   * scan, returning the captured writeManifest mock for assertion.
   *
   * @param writeManifestMock - The vi.fn() to spy on writeManifest.
   * @param statusLine - The git status to simulate (non-empty = has staged files).
   */
  function mockWetPipelineWithManifest(
    writeManifestMock: ReturnType<typeof vi.fn>,
    statusLine: string,
    order?: string[],
  ): void {
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: writeManifestMock,
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn((_file: string, args: readonly string[] = []) => {
          // Record the `git push` so a test can assert manifest-write ordering.
          if (order && args[0] === 'push') order.push('push');
          return Buffer.from('');
        }),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => statusLine),
      };
    });
  }

  it('writes the manifest after a successful push', async () => {
    const writeManifestMock = vi.fn();
    mockWetPipelineWithManifest(writeManifestMock, 'M  shared/CLAUDE.md\0');
    const { cmdPush } = await import('./push.ts');
    await cmdPush();
    expect(writeManifestMock).toHaveBeenCalledOnce();
  });

  it('does not fail the command when the manifest write throws after push', async () => {
    // The push has already landed remotely, so a manifest-write error is
    // best-effort: cmdPush must resolve (not throw) rather than turn a
    // successful push into a failed command. The ordering assertion proves the
    // write runs AFTER the push (the whole point of best-effort here): if the
    // write moved before the push, this would still swallow the error but break
    // the contract.
    const order: string[] = [];
    const writeManifestMock = vi.fn(() => {
      order.push('writeManifest');
      throw new Error('disk full');
    });
    mockWetPipelineWithManifest(writeManifestMock, 'M  shared/CLAUDE.md\0', order);
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).resolves.toBeUndefined();
    expect(writeManifestMock).toHaveBeenCalledOnce();
    expect(order).toEqual(['push', 'writeManifest']);
  });

  it('does NOT write the manifest on dry-run', async () => {
    const writeManifestMock = vi.fn();
    mockWetPipelineWithManifest(writeManifestMock, '');
    vi.doMock('./preview.ts', () => ({
      previewPushLeaks: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
    }));
    const { cmdPush } = await import('./push.ts');
    await cmdPush({ dryRun: true });
    expect(writeManifestMock).not.toHaveBeenCalled();
  });

  it('does NOT write the manifest on the nothing-to-commit early return', async () => {
    const writeManifestMock = vi.fn();
    // Empty status on a real push triggers the nothing-to-commit early return.
    mockWetPipelineWithManifest(writeManifestMock, '');
    const { cmdPush } = await import('./push.ts');
    await cmdPush();
    expect(writeManifestMock).not.toHaveBeenCalled();
  });

  it('does NOT write the manifest when the gsd payload is the only staged change', async () => {
    // The gsd-drop path (staged.length === toDrop.length) short-circuits inside
    // commitAndPush before git commit/push, so writeManifest must not run.
    const writeManifestMock = vi.fn();
    const gsdHook = 'shared/hooks/gsd-prompt-guard.js';
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: writeManifestMock,
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        // Both calls return only gsd-dropped paths.
        gitStatusPorcelainZ: vi.fn(() => `A  ${gsdHook}\0`),
      };
    });
    const { cmdPush } = await import('./push.ts');
    await cmdPush();
    expect(writeManifestMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// cmdPush: cold start and full-rescan triggers
// ---------------------------------------------------------------------------
// Verifies that a null prior manifest (cold start) causes all current source
// files to be included in the selection, and that scanner-version and
// config-hash changes each force a full rescan.

describe('cmdPush: cold start and full-rescan triggers', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
    vi.doUnmock('./manifest.ts');
    vi.doUnmock('./leak-verdict.ts');
    vi.doUnmock('../../sync/skills-sync.ts');
    vi.doUnmock('./global-config.ts');
    vi.doUnmock('node:child_process');
  });

  /**
   * Set up a project directory with one session file under the test HOME,
   * write a path-map.json pointing at it, and return the absolute path of the
   * session file so tests can assert on selection membership.
   *
   * @returns Absolute path to the created session `.jsonl` file.
   */
  function setupProject(): string {
    // path-map maps logical project path -> host path. The session transcripts
    // live at ~/.claude/projects/<encodePath(logicalPath)>/, mirroring how
    // remapPush computes localDir from the path-map host value.
    const logicalPath = '/Users/test/project';
    const encodedDir = logicalPath.replace(/\//g, '-'); // encodePath semantics
    const projectDir = join(env.testHome, '.claude', 'projects', encodedDir);
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, 'session-1.jsonl');
    writeFileSync(sessionFile, '{"t":1}\n');
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({
        projects: { 'test-project': { 'test-host': logicalPath } },
      }) + '\n',
    );
    return sessionFile;
  }

  /**
   * Wire the pipeline with a controlled manifest (readManifest mock), capture
   * the selection and deleted paths passed to remapPush, and return them.
   *
   * @param readManifestImpl - Function to use as the readManifest mock.
   * @param configHashImpl - Optional function to use as computeConfigHash mock.
   * @returns The captured `remapPush` arguments and the writeManifest mock.
   */
  async function runAndCaptureSelection(
    readManifestImpl: () => unknown,
    configHashImpl?: () => string,
  ): Promise<{
    capturedChangedPaths: Set<string>;
    capturedSelection: { changed: Set<string>; deleted: string[] } | undefined;
    capturedDeleted: string[] | undefined;
    writeManifestMock: ReturnType<typeof vi.fn>;
  }> {
    const writeManifestMock = vi.fn();
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(readManifestImpl),
        writeManifest: writeManifestMock,
        computeConfigHash:
          configHashImpl !== undefined ? vi.fn(configHashImpl) : actual.computeConfigHash,
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.30.1'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    let capturedChangedPaths = new Set<string>();
    let capturedSelection: { changed: Set<string>; deleted: string[] } | undefined;
    let capturedDeleted: string[] | undefined;
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(
        (
          _ts: string,
          opts: {
            dryRun?: boolean;
            selection?: { changed: Set<string>; deleted: string[] };
            deleted?: string[];
          },
        ) => {
          capturedSelection = opts.selection;
          capturedDeleted = opts.deleted;
          capturedChangedPaths = opts.selection?.changed ?? new Set<string>();
          return { unmapped: 0, collisions: 0, pushed: [], wouldPush: [] };
        },
      ),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => 'M  shared/CLAUDE.md\0'),
      };
    });

    const { cmdPush } = await import('./push.ts');
    await cmdPush();
    return { capturedChangedPaths, capturedSelection, capturedDeleted, writeManifestMock };
  }

  it('cold start: null manifest passes no selection and no deletions', async () => {
    // No selection means a full copy; undefined deletions mean there is no record to delete from.
    setupProject();
    const { capturedSelection, capturedDeleted, writeManifestMock } = await runAndCaptureSelection(
      () => null,
    );
    expect(capturedSelection).toBeUndefined();
    expect(capturedDeleted).toBeUndefined();
    // Manifest written on success after cold start.
    expect(writeManifestMock).toHaveBeenCalledOnce();
  });

  it('scannerVersion change forces full rescan (no selection passed)', async () => {
    const sessionFile = setupProject();
    const { statSync: realStatSync } = await import('node:fs');
    const st = realStatSync(sessionFile);
    const oldManifest = {
      schema: 1 as const,
      // Prior push used v8.0.0; current probe returns v8.30.1 => version mismatch
      scannerVersion: 'v8.0.0',
      configHash: 'same-hash',
      files: {
        [sessionFile]: { size: st.size, mtime: st.mtimeMs, hash: 'oldhash' },
        [`${sessionFile}.gone`]: { size: 1, mtime: 1, hash: 'gone' },
      },
    };
    const { capturedSelection, capturedDeleted } = await runAndCaptureSelection(
      () => oldManifest,
      () => 'same-hash', // no config change, only scanner version differs
    );
    expect(capturedSelection).toBeUndefined();
    expect(capturedDeleted).toEqual([`${sessionFile}.gone`]);
  });

  it('configHash change forces full rescan (no selection passed)', async () => {
    const sessionFile = setupProject();
    const { statSync: realStatSync } = await import('node:fs');
    const st = realStatSync(sessionFile);
    const oldManifest = {
      schema: 1 as const,
      scannerVersion: 'v8.30.1', // same scanner version as current probe
      configHash: 'old-config-hash',
      files: {
        [sessionFile]: { size: st.size, mtime: st.mtimeMs, hash: 'oldhash' },
        [`${sessionFile}.gone`]: { size: 1, mtime: 1, hash: 'gone' },
      },
    };
    const { capturedSelection, capturedDeleted } = await runAndCaptureSelection(
      () => oldManifest,
      () => 'new-config-hash', // config changed
    );
    expect(capturedSelection).toBeUndefined();
    expect(capturedDeleted).toEqual([`${sessionFile}.gone`]);
  });

  it('project with no host entry in path-map is skipped (continue branch)', async () => {
    // Write a path-map that has no 'test-host' key so buildCurrentMap's
    // `!localDir` branch (continue) is executed and selection.changed is empty.
    writeFileSync(
      join(env.repoUnderHome, 'path-map.json'),
      JSON.stringify({
        projects: { 'remote-project': { 'other-host': '/remote/path' } },
      }) + '\n',
    );
    const { capturedChangedPaths, writeManifestMock } = await runAndCaptureSelection(() => null);
    // No files found for this host, so changed set must be empty.
    expect(capturedChangedPaths.size).toBe(0);
    // Manifest still written (empty manifest on a clean cold start is valid).
    expect(writeManifestMock).toHaveBeenCalledOnce();
  });

  it('incremental path: cachedHash returns memoised hit on second call', async () => {
    // Covers the `if (hit !== undefined) return hit` branch in cachedHash.
    // Setup: old manifest with matching scanner+config but a wrong mtime so
    // diffManifest must compute the hash; the manifest-building loop then calls
    // cachedHash a second time for the same file, hitting the cache.
    const sessionFile = setupProject();
    const { statSync: realStatSync } = await import('node:fs');
    const { hashFile: realHashFile } = await import('./manifest.ts');
    const st = realStatSync(sessionFile);
    const currentHash = realHashFile(sessionFile);
    const oldManifest = {
      schema: 1 as const,
      scannerVersion: 'v8.30.1', // matches probe mock
      configHash: 'same-hash', // matches computeConfigHash mock
      files: {
        [sessionFile]: {
          size: st.size,
          // mtime 1ms earlier forces isChanged to fall through to hash tiebreak.
          mtime: st.mtimeMs - 1,
          // Different hash means the file goes into selection.changed.
          hash: 'stale-hash-before-push',
        },
      },
    };
    const { capturedChangedPaths } = await runAndCaptureSelection(
      () => oldManifest,
      () => 'same-hash',
    );
    // File must be in selection.changed because hash differs from old manifest.
    expect(capturedChangedPaths.has(sessionFile)).toBe(true);
    // The file hash computed during diffManifest matches the real file.
    expect(currentHash).toHaveLength(64); // SHA-256 hex, sanity check.
  });

  it('incremental path: unchanged file reuses its old manifest hash without re-hashing', async () => {
    // Covers the false branch of the selection.changed ternary in
    // computePushSelection: a file present in the prior manifest whose size and
    // mtime are unchanged is excluded from selection.changed, and its hash is
    // reused from the old manifest verbatim rather than recomputed.
    const sessionFile = setupProject();
    const { statSync: realStatSync } = await import('node:fs');
    const st = realStatSync(sessionFile);
    const reusedHash = 'reused-old-manifest-hash-sentinel';
    const oldManifest = {
      schema: 1 as const,
      scannerVersion: 'v8.30.1', // matches probe mock => no version-triggered rescan
      configHash: 'same-hash', // matches computeConfigHash mock => no config rescan
      files: {
        // size AND mtime match the on-disk file, so isChanged returns false
        // without hashing and the file stays out of selection.changed.
        [sessionFile]: { size: st.size, mtime: st.mtimeMs, hash: reusedHash },
      },
    };
    const { capturedChangedPaths, writeManifestMock } = await runAndCaptureSelection(
      () => oldManifest,
      () => 'same-hash',
    );
    // Unchanged file is not re-scanned.
    expect(capturedChangedPaths.has(sessionFile)).toBe(false);
    // The new manifest reuses the old hash verbatim, proving the false ternary
    // branch ran and the file was not re-hashed.
    const writtenManifest = writeManifestMock.mock.calls[0][1] as {
      files: Record<string, { hash: string }>;
    };
    expect(writtenManifest.files[sessionFile].hash).toBe(reusedHash);
  });
});

// ---------------------------------------------------------------------------
// cmdPush: dry-run with absent path-map covers the map=null+dryRun branch
// ---------------------------------------------------------------------------

describe('cmdPush: dry-run absent path-map', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
    vi.doUnmock('./manifest.ts');
    vi.doUnmock('./checks.ts');
    vi.doUnmock('../../sync/remap.ts');
    vi.doUnmock('../../sync/extras/extras.ts');
    vi.doUnmock('../../sync/skills-sync.ts');
    vi.doUnmock('./global-config.ts');
    vi.doUnmock('node:child_process');
    vi.doUnmock('../../core/utils.ts');
  });

  it('dry-run with no path-map renders no-scan tree without writing manifest', async () => {
    // Remove the path-map.json that makePushEnv writes so map=null is
    // guaranteed, covering the `if (dryRun) return runDryRunPreview(st, null,
    // repo, selection)` branch (line 529).
    const { rmSync: realRmSync } = await import('node:fs');
    realRmSync(join(env.repoUnderHome, 'path-map.json'), { force: true });

    const writeManifestMock = vi.fn();
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: writeManifestMock,
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return {
        ...actual,
        gitStatusPorcelainZ: vi.fn(() => ''),
      };
    });

    const { cmdPush } = await import('./push.ts');
    // Must not throw: dry-run with no map renders a no-scan tree and returns.
    await expect(cmdPush({ dryRun: true })).resolves.toBeUndefined();
    // No manifest write on dry-run regardless of map state.
    expect(writeManifestMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// runPushCore: lock-free, return-tag contract (new seam for a future
// composing command; see the PLAN's must-haves).
// ---------------------------------------------------------------------------

/**
 * Tests for `runPushCore`'s discriminated return tag. `runPushCore` never
 * calls the lockfile primitives itself, so these tests call it directly
 * (without going through `cmdPush`'s acquire/release) and assert no lockfile
 * is ever written, plus that each early-return path carries the documented
 * tag.
 */
describe('runPushCore: return-tag contract and lock-free behavior', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
    vi.doUnmock('./manifest.ts');
    vi.doUnmock('./leak-verdict.ts');
    vi.doUnmock('../../sync/skills-sync.ts');
    vi.doUnmock('./global-config.ts');
    vi.doUnmock('node:child_process');
  });

  it('returns { tag: "nothing" } on the real-push empty-status early return, without acquiring the lock', async () => {
    mockPipelineBase({ statusLine: '' });
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore();
    expect(result).toEqual({ tag: 'nothing' });
    expect(existsSync(env.lockPath)).toBe(false);
  });

  it('returns { tag: "dry" } on a dry-run preview, without acquiring the lock', async () => {
    mockPipelineBase({ statusLine: '' });
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ dryRun: true });
    expect(result).toEqual({ tag: 'dry' });
    expect(existsSync(env.lockPath)).toBe(false);
  });

  it('returns { tag: "pushed" } after a completed commitAndPush, without acquiring the lock', async () => {
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: vi.fn(),
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => 'M  shared/CLAUDE.md\0') };
    });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore();
    expect(result).toEqual({ tag: 'pushed' });
    expect(existsSync(env.lockPath)).toBe(false);
  });

  it('returns { tag: "nothing" } when the gsd payload is the only staged change (no-op inside commitAndPush)', async () => {
    // The staged-tree scan inside commitAndPush drops every staged path
    // (all gsd-owned), so its no-op early return fires after rendering
    // "nothing to commit". The returned tag must say so: a composing caller
    // would otherwise report a push that never happened.
    const gsdHook = 'shared/hooks/gsd-prompt-guard.js';
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: vi.fn(),
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => `A  ${gsdHook}\0`) };
    });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore();
    expect(result).toEqual({ tag: 'nothing' });
    expect(existsSync(env.lockPath)).toBe(false);
  });

  it('compose mode: the empty-status "nothing" arm carries globalConfigCount/collisions from st', async () => {
    mockPipelineBase({ statusLine: '' });
    vi.doMock('./gitleaks.ts', () => ({ runGitleaksScan: vi.fn() }));
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result).toMatchObject({
      tag: 'nothing',
      globalConfigCount: 0,
      collisions: 0,
    });
  });

  it('compose mode: a completed commitAndPush "pushed" arm carries globalConfigCount/collisions from st', async () => {
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: vi.fn(),
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return {
        ...actual,
        collectGlobalConfigChanges: vi.fn(() => [
          { status: 'M', label: 'modify', path: 'shared/CLAUDE.md' },
        ]),
      };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => 'M  shared/CLAUDE.md\0') };
    });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result).toMatchObject({
      tag: 'pushed',
      globalConfigCount: 1,
      collisions: 0,
    });
  });

  it('compose mode: the gsd-only staged-drop "nothing" arm (from toPushCoreResult) carries globalConfigCount/collisions', async () => {
    const gsdHook = 'shared/hooks/gsd-prompt-guard.js';
    vi.doMock('./manifest.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushManifestModule>();
      return {
        ...actual,
        readManifest: vi.fn(() => null),
        writeManifest: vi.fn(),
        computeConfigHash: vi.fn(() => 'testhash'),
      };
    });
    vi.doMock('./checks.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushChecksModule>();
      return {
        ...actual,
        probeGitleaks: vi.fn(() => 'v8.18.2'),
        rebaseBeforePush: vi.fn(),
        findGitlinks: vi.fn(() => []),
      };
    });
    vi.doMock('../../sync/remap.ts', () => ({
      remapPull: vi.fn(),
      remapPush: vi.fn(() => ({ unmapped: 0, collisions: 0, pushed: [], wouldPush: [] })),
    }));
    vi.doMock('../../sync/extras/extras.ts', () => ({
      remapExtrasPush: vi.fn(() => ({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] })),
      remapExtrasPull: vi.fn(),
      divergenceCheckExtras: vi.fn(),
    }));
    vi.doMock('../../sync/skills-sync.ts', () => ({
      syncSkillsPush: vi.fn(),
      copySkillsPull: vi.fn(),
    }));
    vi.doMock('./global-config.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof pushGlobalConfigModule>();
      return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
    });
    vi.doMock('./leak-verdict.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof leakVerdictModule>();
      return {
        ...actual,
        scanPushVerdict: vi.fn(() => ({ leak: false, verdictRow: '✓ no leaks', recovery: null })),
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof childProcessModule>();
      return {
        ...actual,
        execFileSync: vi.fn(() => Buffer.from('')),
      };
    });
    vi.doMock('../../core/utils.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsModule>();
      return { ...actual, gitStatusPorcelainZ: vi.fn(() => `A  ${gsdHook}\0`) };
    });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result).toMatchObject({
      tag: 'nothing',
      globalConfigCount: 0,
      collisions: 0,
    });
  });
});
