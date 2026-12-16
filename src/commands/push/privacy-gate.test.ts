import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SpawnSyncFn } from '../../core/spawn-sync.ts';
import { NomadFatal } from '../../core/utils.ts';
import { EXIT } from '../../core/exit-codes.ts';
import { assertPushPrivate } from './privacy-gate.ts';

const GITHUB = 'git@github.com:octo/config.git';

describe('assertPushPrivate', () => {
  let repo: string;
  let savedExitCode: typeof process.exitCode;
  let errSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'nomad-privacy-gate-'));
    mkdirSync(join(repo, '.git'));
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
    rmSync(repo, { recursive: true, force: true });
  });

  /** A runner whose origin has `urls`, and whose `gh repo view` is `view`. */
  function makeRun(urls: string[], view: (ref: string) => boolean): SpawnSyncFn {
    return (bin, args) => {
      const argv = Array.from(args);
      if (bin === 'git') {
        if (argv[0] !== 'remote') throw new Error('not configured');
        return Buffer.from(`${urls.join('\n')}\n`);
      }
      return Buffer.from(JSON.stringify({ isPrivate: view(argv[2]) }));
    };
  }

  /** A `gh repo view` that fails the way `props` describes. */
  function failing(props: object): () => boolean {
    return () => {
      throw Object.assign(new Error('gh failed'), props);
    };
  }

  it('refuses a public repo and names it', () => {
    const run = makeRun([GITHUB], () => false);
    expect(() => assertPushPrivate(repo, false, run)).toThrow(NomadFatal);
    expect(() => assertPushPrivate(repo, false, run)).toThrow(
      /stopped before changing anything: octo\/config is not private/,
    );
  });

  it('refuses when only the second push address is public', () => {
    const run = makeRun([GITHUB, 'https://github.com/octo/mirror.git'], (ref) =>
      ref.endsWith('/config'),
    );
    expect(() => assertPushPrivate(repo, false, run)).toThrow(/octo\/mirror is not private/);
  });

  it('refuses a public repo even when another address cannot be checked', () => {
    const run = makeRun(['git@gitlab.com:octo/config.git', GITHUB], () => false);
    expect(() => assertPushPrivate(repo, false, run)).toThrow(/octo\/config is not private/);
  });

  it('a dry run reports the refusal, sets the exit code and returns', () => {
    assertPushPrivate(
      repo,
      true,
      makeRun([GITHUB], () => false),
    );
    expect(errSpy.mock.calls.flat().join('\n')).toContain('a real push would be refused');
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
  });

  it.each<[string, string[], () => boolean]>([
    ['a private repo', [GITHUB], () => true],
    ['gh not installed', [GITHUB], failing({ code: 'ENOENT' })],
    ['gh logged out', [GITHUB], failing({ status: 4 })],
    ['offline', [GITHUB], failing({ code: 'ETIMEDOUT', status: null })],
    ['another host', ['git@gitlab.com:octo/config.git'], () => false],
    ['no origin', [], () => false],
  ])('says nothing and lets the push go ahead: %s', (_name, urls, view) => {
    for (const dryRun of [false, true]) assertPushPrivate(repo, dryRun, makeRun(urls, view));
    expect(errSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});
