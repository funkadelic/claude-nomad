import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g } from '../../test-support/git.ts';
import { makeWorld, type Host } from '../../test-support/world.ts';

describe('pull when ~/.claude is missing or is not a folder', () => {
  let tmp: string;
  let host: Host;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-pull-claude-home-'));
    host = makeWorld(tmp).makeHost('host-a');
    // No shared link names, so no link step creates ~/.claude.
    mkdirSync(join(host.repo, 'shared'));
    writeFileSync(join(host.repo, 'shared', 'settings.base.json'), '{"model":"x"}\n');
    writeFileSync(join(host.repo, 'path-map.json'), '{"projects":{}}\n');
    g(['add', '.'], host.repo);
    g(['commit', '-q', '-m', 'scaffold'], host.repo);
    g(['push', '-q', 'origin', 'HEAD:main'], host.repo);
    for (const key of ['HOME', 'NOMAD_REPO', 'NOMAD_HOST']) vi.stubEnv(key, host.env[key]);
    vi.stubEnv('USERPROFILE', host.home);
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.spyOn(console, 'error').mockReturnValue(undefined);
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Everything the command printed to stderr. */
  const errors = (): string => vi.mocked(console.error).mock.calls.flat().join('\n');

  it('creates the folder and writes settings.json', async () => {
    const { cmdPull } = await import('./pull.ts');
    cmdPull();
    expect(JSON.parse(readFileSync(join(host.claudeHome, 'settings.json'), 'utf8'))).toEqual({
      model: 'x',
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('does not create the folder on a dry run or a diff', async () => {
    const { cmdPull } = await import('./pull.ts');
    const { cmdDiff } = await import('../diff.ts');
    cmdPull({ dryRun: true });
    cmdDiff();
    expect(existsSync(host.claudeHome)).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });

  // A push takes an empty folder for one whose files were all deleted here.
  it.each([
    ['the remote cannot be reached', () => rmSync(join(tmp, 'origin.git'), { recursive: true })],
    ['the sync repo is stuck', () => mkdirSync(join(host.repo, '.git', 'rebase-merge'))],
  ])('does not create the folder when the pull stops because %s', async (_name, breakIt) => {
    const { cmdPull } = await import('./pull.ts');
    breakIt();
    cmdPull();
    expect(process.exitCode).toBeGreaterThan(0);
    expect(existsSync(host.claudeHome)).toBe(false);
  });

  /** Run pull, pull --dry-run and diff, expecting each to stop and name the folder. */
  async function expectEachStops(): Promise<void> {
    const { cmdPull } = await import('./pull.ts');
    const { cmdDiff } = await import('../diff.ts');
    for (const run of [cmdPull, () => cmdPull({ dryRun: true }), cmdDiff]) {
      vi.mocked(console.error).mockClear();
      process.exitCode = undefined;
      run();
      expect(errors()).toContain(`cannot use ${host.claudeHome} as a folder`);
      expect(process.exitCode).toBe(1);
    }
  }

  it('stops and leaves a file at ~/.claude alone', async () => {
    writeFileSync(host.claudeHome, 'keep');
    await expectEachStops();
    expect(readFileSync(host.claudeHome, 'utf8')).toBe('keep');
  });

  it('stops before --force-remote resets a stuck sync repo', async () => {
    const { cmdPull } = await import('./pull.ts');
    const rebase = join(host.repo, '.git', 'rebase-merge');
    mkdirSync(rebase);
    writeFileSync(host.claudeHome, 'keep');
    cmdPull({ forceRemote: true });
    expect(errors()).toContain(`cannot use ${host.claudeHome} as a folder`);
    expect(existsSync(rebase)).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('writes nothing through a broken link', async () => {
    symlinkSync(join(tmp, 'gone'), host.claudeHome);
    const before = readdirSync(tmp);
    await expectEachStops();
    expect(readdirSync(tmp)).toEqual(before);
  });

  // Native Windows refuses such a name.
  it.skipIf(process.platform === 'win32')('shows control characters in the path', async () => {
    const home = join(tmp, 'a\nb');
    mkdirSync(home);
    writeFileSync(join(home, '.claude'), 'keep');
    vi.stubEnv('HOME', home);
    const { ensureClaudeHome } = await import('../../core/utils.fs.ts');
    expect(() => ensureClaudeHome(true)).toThrow(
      /^cannot use \S+a\\u000ab\/\.claude as a folder \(.+\)\./,
    );
  });
});
