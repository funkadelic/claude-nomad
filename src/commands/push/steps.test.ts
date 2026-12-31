import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  errOutput,
  logOutput,
  makePushEnv,
  teardownPushEnv,
  type PushEnv,
} from './test-helpers.ts';
import { EXIT } from '../../core/exit-codes.ts';

import type * as childProcessModule from 'node:child_process';
import type * as pushChecksModule from './checks.ts';
import type * as firstPushModule from './first-push.ts';
import type * as pushGlobalConfigModule from './global-config.ts';
import type * as leakVerdictModule from './leak-verdict.ts';
import type * as pushManifestModule from './manifest.ts';
import type * as recoveryModule from './recovery/recovery.ts';
import type * as utilsModule from '../../core/utils.ts';
import type { PushState } from './sections.ts';
import type { Manifest } from './manifest.ts';
import type { NomadFatal } from '../../core/utils.ts';

/**
 * Behavior tests for `commitAndPush`'s `render` flag (the compose-mode seam
 * `nomad sync` uses) and for `runPushCore({ compose: true })`. Standalone
 * push output (render: true / no compose flag) is asserted byte-compatible
 * by the pre-existing suites in commands/push/push.test.ts; these tests cover the
 * new render-suppression and section-return behavior.
 */

/** Loose leak-verdict shape shared by the clean and leaky fixtures. */
type TestVerdict = { leak: boolean; verdictRow: string; recovery: string | null; findings: [] };

/** A minimal clean `LeakVerdict` for the no-leak paths. */
const CLEAN_VERDICT: TestVerdict = {
  leak: false,
  verdictRow: '✓ no leaks',
  recovery: null,
  findings: [],
};

/** Build a minimal wet `PushState` with one pushed session row. */
function makeState(): PushState {
  return {
    dryRun: false,
    remap: { unmapped: 0, collisions: 0, pushed: ['proj-a'], wouldPush: [] },
    extras: { unmapped: 0, skipped: 0, pushed: [], wouldPush: [] },
    globalConfig: [],
  };
}

type ResolveLeakFindings = typeof recoveryModule.resolveLeakFindings;

/** An empty manifest fixture for `commitAndPush`'s post-push persist step. */
const EMPTY_MANIFEST = { files: {} } as unknown as Manifest;

/** Default non-interactive resolution (no redact/allow flags). */
const NO_RESOLUTION = { redactAll: false, allowAll: false, allowRule: undefined };

/**
 * Mock the modules `commitAndPush` touches so it runs without a real git
 * repo: git plumbing is a no-op, the staged scan returns `statusLine`, the
 * leak scan returns `verdict`, and the manifest write / global-config
 * collection are stubbed.
 */
function mockCommitDeps(opts: {
  /** Staged status; a list is read one entry per call, the last one repeating. */
  statusLine: string | string[];
  /** Live staged status, read on every call; replaces `statusLine`. */
  statusFn?: () => string;
  verdict?: TestVerdict;
  /** Why the commits that were not sent yet must not go out. */
  unsent?: string;
  resolveSpy?: ReturnType<typeof vi.fn>;
  gitOrFatalSpy?: ReturnType<typeof vi.fn>;
  sizeGateSpy?: ReturnType<typeof vi.fn>;
  writeManifestSpy?: ReturnType<typeof vi.fn>;
}): void {
  const statuses = [opts.statusLine].flat();
  vi.doMock('../../core/utils.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof utilsModule>();
    return {
      ...actual,
      gitOrFatal: opts.gitOrFatalSpy ?? vi.fn(),
      gitStatusPorcelainZ: vi.fn(
        opts.statusFn ?? (() => (statuses.length > 1 ? statuses.shift() : statuses[0])),
      ),
    };
  });
  vi.doMock('./manifest.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof pushManifestModule>();
    return { ...actual, writeManifest: opts.writeManifestSpy ?? vi.fn() };
  });
  vi.doMock('./global-config.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof pushGlobalConfigModule>();
    return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
  });
  vi.doMock('./leak-verdict.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof leakVerdictModule>();
    return { ...actual, scanPushVerdict: vi.fn(() => opts.verdict ?? CLEAN_VERDICT) };
  });
  vi.doMock('./gitleaks.unsent.ts', () => ({
    unsentLeak: () => opts.unsent ?? null,
    previewUnsentLeak: () => opts.unsent ?? null,
  }));
  vi.doMock('./size-gate.ts', () => ({ assertStagedUnderCap: opts.sizeGateSpy ?? vi.fn() }));
  if (opts.resolveSpy !== undefined) {
    vi.doMock('./recovery/recovery.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof recoveryModule>();
      return { ...actual, resolveLeakFindings: opts.resolveSpy };
    });
  }
}

describe('commitAndPush render flag', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('render: false on a clean push renders nothing and returns the push tree sections', async () => {
    mockCommitDeps({ statusLine: 'M  shared/CLAUDE.md\0' });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome, sections } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      false,
    );
    expect(outcome).toBe('pushed');
    const headers = sections.map((s) => s.header);
    expect(headers).toContain('Sessions');
    expect(headers).toContain('Leak scan');
    expect(headers).toContain('Push summary');
    // Nothing rendered: the composing caller owns the merged tree.
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it('render: true on a clean push renders the tree inline and still returns the sections', async () => {
    mockCommitDeps({ statusLine: 'M  shared/CLAUDE.md\0' });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome, sections } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      true,
    );
    expect(outcome).toBe('pushed');
    expect(sections.map((s) => s.header)).toContain('Push summary');
    const combined = logOutput(env);
    expect(combined).toContain('proj-a');
    expect(combined).toContain('Push summary');
  });

  it('render: false on the gsd-only no-op suppresses the "nothing to commit" log and returns no-scan sections', async () => {
    mockCommitDeps({ statusLine: 'M  shared/hooks/gsd-prompt-guard.js\0' });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome, sections } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      false,
    );
    expect(outcome).toBe('nothing');
    expect(sections.map((s) => s.header)).toContain('Push summary');
    expect(logOutput(env)).not.toContain('nothing to commit');
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'forgets the old manifest when a finished push cannot be recorded (removable: %s)',
    async (isRemovable) => {
      const settle = vi.fn(() => {
        throw new Error('no ref');
      });
      const writeManifestSpy = vi.fn();
      mockCommitDeps({ statusLine: 'M  shared/CLAUDE.md\0', writeManifestSpy });
      const { manifestPath } = await import('../../core/config.ts');
      mkdirSync(isRemovable ? dirname(manifestPath()) : manifestPath(), { recursive: true });
      if (isRemovable) writeFileSync(manifestPath(), '{}');
      const { commitAndPush } = await import('./steps.ts');
      const state = makeState();
      state.remap.settle = settle;
      const args = [NO_RESOLUTION, env.repoUnderHome, EMPTY_MANIFEST, true] as const;
      const { outcome } = await commitAndPush(state, 'ts', { projects: {} }, ...args);
      expect(outcome).toBe('pushed');
      expect(writeManifestSpy).not.toHaveBeenCalled();
      expect(existsSync(manifestPath())).toBe(!isRemovable);
      expect(errOutput(env)).toContain('the push went out, but nomad could not record it: no ref.');
      expect(errOutput(env)).toContain(
        isRemovable
          ? 'The next push checks every session again'
          : `Delete ${manifestPath()} before`,
      );
    },
  );

  describe('what Redact changed', () => {
    const LEAK: TestVerdict = { leak: true, verdictRow: '✗ leak', recovery: 'leak', findings: [] };
    const look = { size: 1, mtimeMs: 1 };

    /** Push with a recovery that rewrites a file and then does `then`. */
    async function pushAfterRedact(
      then: () => TestVerdict,
      opts: Partial<Parameters<typeof mockCommitDeps>[0]> = {},
      recordRedacted?: PushState['remap']['recordRedacted'],
    ): Promise<unknown> {
      const resolveSpy = vi.fn((...[, , , deps]: Parameters<ResolveLeakFindings>) => {
        deps!.rewrites!.set('/s1.jsonl', { before: look, after: look });
        return Promise.resolve().then(then);
      });
      mockCommitDeps({ statusLine: 'M  a\0', verdict: LEAK, resolveSpy, ...opts });
      const { commitAndPush } = await import('./steps.ts');
      const state = makeState();
      state.remap.recordRedacted = recordRedacted;
      const args = [NO_RESOLUTION, env.repoUnderHome, EMPTY_MANIFEST, true] as const;
      return commitAndPush(state, 'ts', { projects: {} }, ...args).catch((err: unknown) => err);
    }

    const stop = (): never => {
      throw new Error('stopped');
    };
    const refusePush = vi.fn((args: string[]) => {
      if (args[0] === 'push') stop();
    });

    it.each<[string, () => TestVerdict, Partial<Parameters<typeof mockCommitDeps>[0]>]>([
      ['recovery stops', stop, {}],
      ['the push itself fails', () => CLEAN_VERDICT, { gitOrFatalSpy: refusePush }],
      ['nothing is left to commit', () => CLEAN_VERDICT, { statusLine: ['M  a\0', ''] }],
    ])('is remembered when %s', async (_name, then, opts) => {
      const recordRedacted = vi.fn();
      await pushAfterRedact(then, opts, recordRedacted);
      expect(recordRedacted).toHaveBeenCalledExactlyOnceWith(
        new Map([['/s1.jsonl', { before: look, after: look }]]),
        'ts',
      );
    });

    it('does not hide why the push stopped when there are no sessions to record', async () => {
      expect(await pushAfterRedact(stop)).toMatchObject({ message: 'stopped' });
    });

    describe('when git refuses the push', () => {
      const git = (...args: string[]): string =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
          cwd: env.repoUnderHome,
          encoding: 'utf8',
        }).trim();
      const commit = (message: string): string => {
        git('commit', '-q', '--allow-empty', '-m', message);
        return git('rev-parse', 'HEAD');
      };
      /** Push in a real repo. A hook adds a commit to nomad's; the push fails, and `reset` as told. */
      const refuse = (reset: () => void = () => undefined): Promise<unknown> => {
        const gitOrFatalSpy = vi.fn((args: string[]) => {
          if (args[0] === 'commit') ['nomad', 'hook'].forEach(commit);
          if (args[0] === 'push') throw new Error('git push failed');
          if (args[0] !== 'reset') return;
          reset();
          git(...args);
        });
        return pushAfterRedact(() => CLEAN_VERDICT, { gitOrFatalSpy });
      };

      beforeEach(() => {
        git('init', '-q');
      });

      it('goes back to the commit before its own, also when a hook added one', async () => {
        const before = commit('before');
        expect(await refuse()).toHaveProperty(
          'message',
          expect.stringMatching(/^git push failed\. See what git says/),
        );
        expect(git('rev-parse', 'HEAD')).toBe(before);
      });

      it('keeps a first commit', async () => {
        expect(await refuse()).toHaveProperty(
          'message',
          expect.stringMatching(/^git push failed\. See what git says/),
        );
        expect(git('log', '--format=%s')).toBe('hook\nnomad');
      });

      it('still says that the push failed when it cannot go back', async () => {
        commit('before');
        const err = await refuse(() => {
          throw new Error('git reset failed');
        });
        expect((err as Error).message).toMatch(/^git push failed.*git reset failed.*nomad pull/s);
      });
    });

    it('goes into the new manifest when the push went out', async () => {
      const recordRedacted = vi.fn();
      const result = await pushAfterRedact(() => CLEAN_VERDICT, {}, recordRedacted);
      expect(result).toMatchObject({ outcome: 'pushed' });
      expect(recordRedacted).not.toHaveBeenCalled();
    });
  });

  it('names a deleted gsd file that stays in the repo, with the commands to remove it', async () => {
    mockCommitDeps({ statusLine: 'D  shared/hooks/gsd-old.js\0A  shared/hooks/gsd-new.js\0' });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      '/repo',
      EMPTY_MANIFEST,
      false,
    );
    expect(outcome).toBe('nothing');
    expect(errOutput(env)).toContain("-- 'shared/hooks/gsd-old.js'");
    expect(errOutput(env)).not.toContain('gsd-new.js');
  });

  it('names a deleted gsd file with a control character in a command that still works', async () => {
    mockCommitDeps({ statusLine: 'D  shared/hooks/gsd-\u001bold.js\0' });
    const { commitAndPush } = await import('./steps.ts');
    await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      '/repo',
      EMPTY_MANIFEST,
      false,
    );
    expect(errOutput(env)).toContain(String.raw`sync repo: shared/hooks/gsd-\u001bold.js.`);
    expect(errOutput(env)).toContain(String.raw`-- $'shared/hooks/gsd-\033old.js'`);
  });

  it('render: true on the gsd-only no-op logs "nothing to commit" and renders the no-scan tree', async () => {
    mockCommitDeps({ statusLine: 'M  shared/hooks/gsd-prompt-guard.js\0' });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      true,
    );
    expect(outcome).toBe('nothing');
    const combined = logOutput(env);
    expect(combined).toContain('nothing to commit');
    expect(combined).toContain('Push summary');
  });

  it('the leak path renders the tree inline BEFORE recovery even under render: false, and returns empty sections', async () => {
    const leakVerdict: TestVerdict = {
      leak: true,
      verdictRow: '✗ 1 leak found',
      recovery: 'recovery body',
      findings: [],
    };
    let logCallsAtRecovery = -1;
    const resolveSpy = vi.fn(() => {
      // Snapshot how much had rendered when the recovery flow was entered:
      // the leak tree must already be on screen.
      logCallsAtRecovery = env.logSpy.mock.calls.length;
      return CLEAN_VERDICT;
    });
    mockCommitDeps({
      statusLine: 'M  shared/CLAUDE.md\0',
      verdict: leakVerdict,
      resolveSpy,
    });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome, sections } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      false,
    );
    expect(outcome).toBe('pushed');
    expect(resolveSpy).toHaveBeenCalledOnce();
    // The pre-recovery tree rendered inline before resolveLeakFindings ran.
    expect(logCallsAtRecovery).toBeGreaterThan(0);
    expect(logOutput(env)).toContain('✗ 1 leak found');
    // The compose-mode context header attributes the detached inline trees.
    expect(logOutput(env)).toContain('push (leak recovery)');
    // The resolved tree also rendered inline; the caller gets no sections so
    // a composing caller cannot double-render.
    expect(logOutput(env)).toContain('✓ no leaks');
    expect(sections).toEqual([]);
  });

  it.each([
    ['only gsd files', 'A  shared/hooks/gsd-foo.js\0'],
    ['nothing', ''],
  ])('commits nothing when recovery leaves %s staged', async (_l, after) => {
    const before = 'A  shared/projects/p/s.jsonl\0A  shared/hooks/gsd-foo.js\0';
    const gitOrFatalSpy = vi.fn();
    mockCommitDeps({
      statusLine: [before, after, before, after],
      verdict: { leak: true, verdictRow: '✗ leak', recovery: 'x', findings: [] },
      resolveSpy: vi.fn(() => Promise.resolve(CLEAN_VERDICT)),
      gitOrFatalSpy,
    });
    const { commitAndPush } = await import('./steps.ts');
    const push = (render: boolean) =>
      commitAndPush(
        makeState(),
        'ts',
        { projects: {} },
        NO_RESOLUTION,
        '/repo',
        EMPTY_MANIFEST,
        render,
      );
    expect(await push(true)).toEqual({ outcome: 'nothing', sections: [] });
    const verbs = gitOrFatalSpy.mock.calls.map((c) => (c as [string[]])[0][0]);
    expect(verbs).not.toContain('commit');
    expect(verbs).not.toContain('push');
    expect(logOutput(env)).toContain('nothing to commit');

    vi.mocked(console.log).mockClear();
    expect((await push(false)).outcome).toBe('nothing');
    expect(logOutput(env)).not.toContain('nothing to commit');
  });

  it('the leak path under render: true prints no compose-mode context header', async () => {
    const leakVerdict: TestVerdict = {
      leak: true,
      verdictRow: '✗ 1 leak found',
      recovery: 'recovery body',
      findings: [],
    };
    const resolveSpy = vi.fn(() => CLEAN_VERDICT);
    mockCommitDeps({
      statusLine: 'M  shared/CLAUDE.md\0',
      verdict: leakVerdict,
      resolveSpy,
    });
    const { commitAndPush } = await import('./steps.ts');
    const { outcome } = await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      true,
    );
    expect(outcome).toBe('pushed');
    const combined = logOutput(env);
    expect(combined).toContain('✗ 1 leak found');
    // Standalone push already printed its own header; no extra context line.
    expect(combined).not.toContain('push (leak recovery)');
  });

  it('rejects and issues no commit or push git call when resolveLeakFindings resolves to a still-leaky verdict', async () => {
    const leakVerdict: TestVerdict = {
      leak: true,
      verdictRow: '✗ scan failed, no parseable report',
      recovery: 'gitleaks scan failed: no parseable JSON report. Review the gitleaks output above.',
      findings: [],
    };
    // The exact shape the bug produced: resolveLeakFindings resolves (does not
    // throw) but the verdict it hands back still reports leak: true.
    const resolveSpy = vi.fn(() => leakVerdict);
    const gitOrFatalSpy = vi.fn();
    mockCommitDeps({
      statusLine: 'M  shared/CLAUDE.md\0',
      verdict: leakVerdict,
      resolveSpy,
      gitOrFatalSpy,
    });
    const { commitAndPush } = await import('./steps.ts');
    const { NomadFatal } = await import('../../core/utils.ts');

    await expect(
      commitAndPush(
        makeState(),
        'ts',
        { projects: {} },
        NO_RESOLUTION,
        env.repoUnderHome,
        EMPTY_MANIFEST,
        false,
      ),
    ).rejects.toThrow(NomadFatal);

    const commitOrPushCalls = gitOrFatalSpy.mock.calls.filter((call) => {
      const argv = call[0] as string[];
      return argv[0] === 'commit' || argv[0] === 'push';
    });
    expect(commitOrPushCalls).toHaveLength(0);
  });

  it('the still-leaky-verdict rejection carries the verdict recovery text and EXIT.LEAK_BLOCKED', async () => {
    const leakVerdict: TestVerdict = {
      leak: true,
      verdictRow: '✗ scan failed, no parseable report',
      recovery: 'gitleaks scan failed: no parseable JSON report. Review the gitleaks output above.',
      findings: [],
    };
    const resolveSpy = vi.fn(() => leakVerdict);
    mockCommitDeps({
      statusLine: 'M  shared/CLAUDE.md\0',
      verdict: leakVerdict,
      resolveSpy,
    });
    const { commitAndPush } = await import('./steps.ts');

    expect.assertions(2);
    try {
      await commitAndPush(
        makeState(),
        'ts',
        { projects: {} },
        NO_RESOLUTION,
        env.repoUnderHome,
        EMPTY_MANIFEST,
        false,
      );
    } catch (err) {
      expect((err as InstanceType<typeof NomadFatal>).message).toBe(
        'gitleaks scan failed: no parseable JSON report. Review the gitleaks output above.',
      );
      expect((err as InstanceType<typeof NomadFatal>).code).toBe(EXIT.LEAK_BLOCKED);
    }
  });

  it('does not write the push manifest when resolveLeakFindings resolves to a still-leaky verdict', async () => {
    const leakVerdict: TestVerdict = {
      leak: true,
      verdictRow: '✗ scan failed, no parseable report',
      recovery: 'gitleaks scan failed: no parseable JSON report. Review the gitleaks output above.',
      findings: [],
    };
    const resolveSpy = vi.fn(() => leakVerdict);
    mockCommitDeps({
      statusLine: 'M  shared/CLAUDE.md\0',
      verdict: leakVerdict,
      resolveSpy,
    });
    const pushManifestModule = await import('./manifest.ts');
    const { commitAndPush } = await import('./steps.ts');

    await expect(
      commitAndPush(
        makeState(),
        'ts',
        { projects: {} },
        NO_RESOLUTION,
        env.repoUnderHome,
        EMPTY_MANIFEST,
        false,
      ),
    ).rejects.toThrow();

    expect(pushManifestModule.writeManifest).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// runPushCore compose mode
// ---------------------------------------------------------------------------

/**
 * Mock the full push pipeline so `runPushCore` runs end to end in the
 * sandbox: safety probes stubbed, remap/extras return empty results, git
 * status returns `statusLine`, git plumbing is intercepted at
 * node:child_process, and the leak scan returns clean.
 *
 * `opts.revListCount` sets the stdout of the ahead-of-upstream
 * `git rev-list --count` probe (defaults to `'0\n'`, i.e. not ahead);
 * `opts.revListFails: true` makes that probe throw instead (no upstream
 * configured).
 */
function mockPipeline(
  statusLine: string,
  opts: {
    revListCount?: string;
    revListFails?: boolean;
    unsent?: string;
    /** Subject of the commit that waits. */
    subject?: string;
  } = {},
): void {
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
  // links.ts is deliberately NOT mocked: syncSharedLinksPush is a win32-only
  // mirror and returns immediately on the darwin/linux test hosts.
  vi.doMock('./manifest.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof pushManifestModule>();
    return {
      ...actual,
      readManifest: vi.fn(() => null),
      writeManifest: vi.fn(),
      computeConfigHash: vi.fn(() => 'testhash'),
    };
  });
  vi.doMock('./global-config.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof pushGlobalConfigModule>();
    return { ...actual, collectGlobalConfigChanges: vi.fn(() => []) };
  });
  vi.doMock('./leak-verdict.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof leakVerdictModule>();
    return { ...actual, scanPushVerdict: vi.fn(() => CLEAN_VERDICT) };
  });
  vi.doMock('./gitleaks.unsent.ts', () => ({
    unsentLeak: () => opts.unsent ?? null,
    previewUnsentLeak: () => opts.unsent ?? null,
  }));
  vi.doMock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof childProcessModule>();
    return {
      ...actual,
      execFileSync: vi.fn((_cmd: string, args?: readonly string[]) => {
        if (args?.[0] === 'rev-list' && args[1] === '--count') {
          if (opts.revListFails === true) throw new Error('no upstream configured');
          return Buffer.from(opts.revListCount ?? '0\n');
        }
        if (args?.includes('--format=%s')) return Buffer.from(`${opts.subject ?? 'by hand'}\n`);
        return Buffer.from('');
      }),
    };
  });
  vi.doMock('../../core/utils.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof utilsModule>();
    return { ...actual, gitStatusPorcelainZ: vi.fn(() => statusLine) };
  });
}

describe('runPushCore compose mode', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  it('compose: true on a clean "nothing to commit" run suppresses the header and log, renders nothing, and returns sections', async () => {
    mockPipeline('');
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result.tag).toBe('nothing');
    if (result.tag !== 'nothing') throw new Error('unreachable');
    expect(result.sections?.map((s) => s.header)).toContain('Push summary');
    expect(result.aheadOfOrigin).toBe(false);
    expect(logOutput(env)).not.toContain('push on host=');
    expect(logOutput(env)).not.toContain('nothing to commit');
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it('compose: true empty-status carries aheadOfOrigin: true when HEAD has commits upstream lacks', async () => {
    mockPipeline('', { revListCount: '2\n' });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result.tag).toBe('nothing');
    if (result.tag !== 'nothing') throw new Error('unreachable');
    expect(result.aheadOfOrigin).toBe(true);
    // The probe itself never prints.
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it('compose: true empty-status treats a failing ahead-of-upstream probe as not ahead', async () => {
    mockPipeline('', { revListFails: true });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result.tag).toBe('nothing');
    if (result.tag !== 'nothing') throw new Error('unreachable');
    expect(result.aheadOfOrigin).toBe(false);
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it('compose: true on the gsd-only no-op carries aheadOfOrigin from the upstream probe', async () => {
    mockPipeline('M  shared/hooks/gsd-prompt-guard.js\0', { revListCount: '1\n' });
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result.tag).toBe('nothing');
    if (result.tag !== 'nothing') throw new Error('unreachable');
    expect(result.sections?.map((s) => s.header)).toContain('Push summary');
    expect(result.aheadOfOrigin).toBe(true);
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty status', ''],
    ['the gsd-only no-op', 'M  shared/hooks/gsd-prompt-guard.js\0'],
  ])(
    'standalone push on %s warns about commits an earlier push left unsent',
    async (_l, status) => {
      mockPipeline(status, { revListCount: '1\n' });
      const { runPushCore } = await import('./push.ts');
      const result = await runPushCore({});
      expect(result.tag).toBe('nothing');
      expect(errOutput(env)).toContain(
        'commits that its remote branch does not have, and this push did not send them',
      );
      expect(errOutput(env)).toMatch(
        /`git -C '[^']+' log "@\{u\}\.\."`, then send them with `git -C '[^']+' push` and run `nomad push` again/,
      );
    },
  );

  it.each([true, false])(
    'before the pull of a sync, says whether the rebase brought something (%s)',
    async (isNew) => {
      mockPipeline('');
      const { gitProbe } = await import('../../core/git-probe.ts');
      const upstream = ['before', isNew ? 'after' : 'before'];
      vi.doMock('../../core/git-probe.ts', () => ({
        gitProbe: (args: string[], repo: string) =>
          args.includes('@{u}') ? (upstream.shift() ?? 'later') : gitProbe(args, repo),
      }));
      vi.doMock('./kept-folders.ts', () => ({ assertNoneAtRisk: vi.fn() }));
      vi.resetModules();
      try {
        const { runPushCore } = await import('./push.ts');
        const push = { compose: true, isBeforePull: true };
        expect(await runPushCore(push)).toMatchObject({ tag: 'nothing', isUpstreamNew: isNew });
        expect(await runPushCore({ compose: true })).not.toHaveProperty('isUpstreamNew');
      } finally {
        vi.doUnmock('../../core/git-probe.ts');
        vi.doUnmock('./kept-folders.ts');
      }
    },
  );

  it('standalone push tells a commit of nomad that waits from one made by hand', async () => {
    const { pushSubject } = await import('../../sync/synced-history.ts');
    mockPipeline('', { revListCount: '1\n', subject: pushSubject().trim() });
    vi.resetModules();
    const { runPushCore } = await import('./push.ts');
    expect((await runPushCore({})).tag).toBe('nothing');
    expect(errOutput(env)).toContain('commits of nomad that did not go out');
    expect(errOutput(env)).not.toContain('by hand');
  });

  it.each([false, true])(
    'stops on a secret in a commit that waits, and does not say to send it (compose: %s)',
    async (compose) => {
      mockPipeline('', { revListCount: '1\n', unsent: 'a secret by hand' });
      const { runPushCore } = await import('./push.ts');
      const stopped = { message: 'a secret by hand', code: EXIT.LEAK_BLOCKED };
      await expect(runPushCore({ compose })).rejects.toMatchObject(stopped);
      expect(errOutput(env)).not.toContain('then send them with');
    },
  );

  it('names a sync repo path with a hidden character so the command still works', async () => {
    mockPipeline('', { revListCount: '1\n' });
    const odd = join(env.repoUnderHome, 'a\u200db');
    cpSync(join(env.repoUnderHome, 'path-map.json'), join(odd, 'path-map.json'));
    process.env.NOMAD_REPO = odd;
    try {
      const { runPushCore } = await import('./push.ts');
      await runPushCore({});
    } finally {
      delete process.env.NOMAD_REPO;
    }
    expect(errOutput(env)).toContain(String.raw`a\342\200\215b' push`);
  });

  it('standalone push with nothing new and nothing unsent prints no unsent warning', async () => {
    mockPipeline('');
    const { runPushCore } = await import('./push.ts');
    await runPushCore({});
    expect(errOutput(env)).not.toContain('did not send');
  });

  it('compose: true on a real push returns { tag: "pushed", sections } and renders nothing itself', async () => {
    mockPipeline('M  shared/CLAUDE.md\0');
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore({ compose: true });
    expect(result.tag).toBe('pushed');
    if (result.tag !== 'pushed') throw new Error('unreachable');
    const headers = result.sections?.map((s) => s.header) ?? [];
    expect(headers).toContain('Leak scan');
    expect(headers).toContain('Push summary');
    expect(logOutput(env)).not.toContain('push on host=');
    expect(env.logSpy).not.toHaveBeenCalled();
  });

  it('no compose flag stays byte-identical: header, "nothing to commit" log, and inline tree all print', async () => {
    mockPipeline('');
    const { runPushCore } = await import('./push.ts');
    const result = await runPushCore();
    expect(result).toEqual({ tag: 'nothing' });
    const combined = logOutput(env);
    expect(combined).toContain('push on host=');
    expect(combined).toContain('nothing to commit');
    expect(combined).toContain('Push summary');
  });
});

describe('commitAndPush gsd unstage label', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    vi.doUnmock('./first-push.ts');
    teardownPushEnv(env);
  });

  it.each([
    ['before the first commit', false, 'rm', 'git rm --cached'],
    ['after the first commit', true, 'restore', 'git restore --staged'],
  ])('names the command that ran %s', async (_l, resolves, verb, context) => {
    vi.doMock('./first-push.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof firstPushModule>();
      return { ...actual, headResolves: vi.fn(() => resolves) };
    });
    const gitOrFatalSpy = vi.fn();
    mockCommitDeps({ statusLine: 'M  shared/hooks/gsd-prompt-guard.js\0', gitOrFatalSpy });
    const { commitAndPush } = await import('./steps.ts');
    await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      false,
    );
    const calls = gitOrFatalSpy.mock.calls as [string[], string][];
    const call = calls.find((c) => c[0][0] === verb);
    expect(call?.[1]).toBe(context);
  });
});

describe('commitAndPush gsd unstage after leak recovery', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    vi.doUnmock('./first-push.ts');
    teardownPushEnv(env);
  });

  it('unstages gsd files that recovery staged again, before the commit', async () => {
    vi.doMock('./first-push.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof firstPushModule>();
      return { ...actual, headResolves: vi.fn(() => true) };
    });
    const mine = 'M  shared/CLAUDE.md\0';
    let status = mine;
    const gitOrFatalSpy = vi.fn();
    const resolveSpy = vi.fn(() => {
      status = `${mine}A  shared/hooks/gsd-x.js\0`;
      return CLEAN_VERDICT;
    });
    mockCommitDeps({
      statusLine: '',
      statusFn: () => status,
      verdict: { leak: true, verdictRow: '✗ 1 leak found', recovery: 'body', findings: [] },
      resolveSpy,
      gitOrFatalSpy,
    });
    const { commitAndPush } = await import('./steps.ts');
    await commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      false,
    );
    const calls = gitOrFatalSpy.mock.calls.map((c) => c[0] as string[]);
    const unstage = calls.findIndex((c) => c[0] === 'restore');
    const commit = calls.findIndex((c) => c[0] === 'commit');
    expect(calls[unstage]).toEqual(['restore', '--staged', '--', 'shared/hooks/gsd-x.js']);
    expect(unstage).toBeLessThan(commit);
  });
});

describe('commitAndPush size gate', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    teardownPushEnv(env);
  });

  /** Run `commitAndPush` with the given verdict and spies; resolves to the thrown error or null. */
  const run = async (opts: Parameters<typeof mockCommitDeps>[0]): Promise<unknown> => {
    mockCommitDeps(opts);
    const { commitAndPush } = await import('./steps.ts');
    return commitAndPush(
      makeState(),
      'ts',
      { projects: {} },
      NO_RESOLUTION,
      env.repoUnderHome,
      EMPTY_MANIFEST,
      false,
    ).then(
      () => null,
      (err: unknown) => err,
    );
  };

  it('a throwing gate stops the commit, the push and the manifest write', async () => {
    const gitOrFatalSpy = vi.fn();
    const writeManifestSpy = vi.fn();
    const gate = new Error('too big');
    const err = await run({
      statusLine: 'M  shared/CLAUDE.md\0',
      gitOrFatalSpy,
      writeManifestSpy,
      sizeGateSpy: vi.fn(() => {
        throw gate;
      }),
    });
    expect(err).toBe(gate);
    const gitCalls = gitOrFatalSpy.mock.calls.map((c) => (c[0] as string[])[0]);
    expect(gitCalls).not.toContain('commit');
    expect(gitCalls).not.toContain('push');
    expect(writeManifestSpy).not.toHaveBeenCalled();
  });

  it('sends nothing, and asks nothing, when a commit that was not sent has a secret', async () => {
    const gitOrFatalSpy = vi.fn();
    const resolveSpy = vi.fn();
    const writeManifestSpy = vi.fn();
    const err = await run({
      statusLine: 'M  shared/CLAUDE.md\0',
      unsent: 'a secret by hand',
      writeManifestSpy,
      verdict: { leak: true, verdictRow: 'leak', recovery: 'body', findings: [] },
      gitOrFatalSpy,
      resolveSpy,
    });
    expect(err).toMatchObject({ message: 'a secret by hand', code: EXIT.LEAK_BLOCKED });
    const gitCalls = gitOrFatalSpy.mock.calls.map((c) => (c[0] as string[])[0]);
    expect(gitCalls).not.toContain('commit');
    expect(gitCalls).not.toContain('push');
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(writeManifestSpy).not.toHaveBeenCalled();
  });

  it.each([1, 2])('stops everything after it when status read %i fails', async (failing) => {
    const gitOrFatalSpy = vi.fn();
    const writeManifestSpy = vi.fn();
    let reads = 0;
    const err = await run({
      statusLine: '',
      // The second read is after leak recovery.
      statusFn: () => {
        if (++reads === failing) throw new Error('git broke');
        return 'M  shared/CLAUDE.md\0';
      },
      verdict: { leak: true, verdictRow: 'leak', recovery: 'body', findings: [] },
      resolveSpy: vi.fn(() => CLEAN_VERDICT),
      gitOrFatalSpy,
      writeManifestSpy,
    });
    expect(reads).toBe(failing);
    expect(String(err)).toContain('could not check which files in the sync repo are private');
    const gitCalls = gitOrFatalSpy.mock.calls.map((c) => (c[0] as string[])[0]);
    expect(gitCalls).toEqual(['add']);
    expect(writeManifestSpy).not.toHaveBeenCalled();
  });

  it('runs the gate after leak recovery and before the commit', async () => {
    const gitOrFatalSpy = vi.fn();
    const resolveSpy = vi.fn(() => CLEAN_VERDICT);
    const sizeGateSpy = vi.fn();
    const err = await run({
      statusLine: 'M  shared/CLAUDE.md\0',
      verdict: { leak: true, verdictRow: '✗ 1 leak found', recovery: 'body', findings: [] },
      resolveSpy,
      gitOrFatalSpy,
      sizeGateSpy,
    });
    expect(err).toBeNull();
    const commitIdx = gitOrFatalSpy.mock.calls.findIndex((c) => (c[0] as string[])[0] === 'commit');
    const gateOrder = sizeGateSpy.mock.invocationCallOrder[0];
    expect(resolveSpy.mock.invocationCallOrder[0]).toBeLessThan(gateOrder);
    expect(gateOrder).toBeLessThan(gitOrFatalSpy.mock.invocationCallOrder[commitIdx]);
  });
});
