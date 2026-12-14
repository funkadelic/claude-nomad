import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errOutput, makePushEnv, teardownPushEnv, type PushEnv } from './test-helpers.ts';
import type * as pushChecksModule from './checks.ts';
import type * as linksMirrorModule from '../../sync/links.mirror.ts';

/** A system error whose message carries a terminal escape. */
function diskFull(): never {
  throw Object.assign(new Error('ENOSPC: no space left on device\u001b[2J'), { code: 'ENOSPC' });
}

const REMAP = { unmapped: 0, collisions: 0, pushed: [], wouldPush: [] };
const EXTRAS = { unmapped: 0, skipped: 0, pushed: [], wouldPush: [] };

/** Mock the push pipeline so only the named copy step runs `fault`. */
function mockSteps(failing: string, fault: () => never): void {
  const step = (name: string, result?: unknown) => () => (name === failing ? fault() : result);
  vi.doMock('./checks.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof pushChecksModule>()),
    probeGitleaks: () => 'v8.18.2',
    rebaseBeforePush: () => undefined,
  }));
  vi.doMock('../../sync/remap.ts', () => ({ remapPush: step('sessions', REMAP) }));
  vi.doMock('../../sync/extras/extras.ts', () => ({ remapExtrasPush: step('extras', EXTRAS) }));
  vi.doMock('../../sync/skills-sync.ts', () => ({ syncSkillsPush: step('skills') }));
  vi.doMock('../../sync/links.mirror.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof linksMirrorModule>()),
    syncSharedLinksPush: step('shared config'),
  }));
}

describe('cmdPush: filesystem errors while copying', () => {
  let env: PushEnv;

  beforeEach(() => {
    env = makePushEnv();
  });

  afterEach(() => {
    vi.doUnmock('../../sync/skills-sync.ts');
    vi.doUnmock('../../sync/links.mirror.ts');
    teardownPushEnv(env);
  });

  it.each(['sessions', 'extras', 'skills', 'shared config'])(
    'reports a failed %s copy with recovery steps and exits 1',
    async (what) => {
      mockSteps(what, diskFull);
      const { cmdPush } = await import('./push.ts');
      await cmdPush();
      const out = errOutput(env);
      expect(out).toContain(`could not copy ${what}: ENOSPC`);
      expect(out).toContain('run `nomad push` again before any `nomad pull`');
      expect(out).not.toContain('\u001b[2J');
      expect(process.exitCode).toBe(1);
    },
  );

  it('leaves the partial-copy advice out of a dry run', async () => {
    mockSteps('sessions', diskFull);
    const { cmdPush } = await import('./push.ts');
    await cmdPush({ dryRun: true });
    expect(errOutput(env)).toContain('could not copy sessions: ENOSPC');
    expect(errOutput(env)).not.toContain('partial copy');
  });

  it('lets an error with no code (a bug) reach the crash report', async () => {
    mockSteps('extras', () => {
      throw new TypeError('boom');
    });
    const { cmdPush } = await import('./push.ts');
    await expect(cmdPush()).rejects.toThrow(TypeError);
  });

  it('passes a NomadFatal through unchanged', async () => {
    const { NomadFatal } = await import('../../core/utils.ts');
    const { copyStep } = await import('./copy-step.ts');
    const fatal = new NomadFatal('refused');
    expect(() =>
      copyStep('sessions', false, () => {
        throw fatal;
      }),
    ).toThrow(fatal);
  });
});
