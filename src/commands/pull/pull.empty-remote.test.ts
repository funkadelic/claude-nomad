import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeEmptyOriginHost } from '../../test-support/empty-origin.ts';
import { g, gitInit } from '../../test-support/git.ts';

describe('runPullCore against a remote with no commits', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-pull-empty-'));
    const { host, origin } = makeEmptyOriginHost(tmp, 'host-a');
    mkdirSync(host.repo);
    gitInit(host.repo);
    g(['remote', 'add', 'origin', origin], host.repo);
    for (const key of ['HOME', 'NOMAD_REPO', 'NOMAD_HOST']) vi.stubEnv(key, host.env[key]);
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('skips the git pull and says there is nothing to pull', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { runPullCore } = await import('./pull.ts');
    expect(runPullCore({ dryRun: true }).tag).toBe('dry');
    expect(log.mock.calls.flat().join('\n')).toContain('nothing to pull');
  });
});
