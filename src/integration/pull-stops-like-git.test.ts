import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { type Host, makeWorld, runNomad } from '../test-support/world.ts';

/** Whether `bin` runs on this machine; push needs both git and gitleaks. */
const hasBinary = (bin: string, arg: string): boolean => {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Nothing here depends on the system, so the slow Windows jobs skip it.
const canRun =
  process.platform !== 'win32' && hasBinary('git', '--version') && hasBinary('gitleaks', 'version');

describe.skipIf(!canRun)('when git pull would stop, nomad stops and sends nothing', () => {
  let tmp: string;
  let origin: string;
  let a: Host;

  const rules = (): string => join(a.repo, 'shared', 'CLAUDE.md');
  const commit = (text: string): void => {
    writeFileSync(rules(), text);
    g(['commit', '-qam', text.trim()], a.repo);
  };
  const branches = (): string => gitOut(['for-each-ref', '--format=%(refname)'], origin);

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-stops-'));
    const world = makeWorld(tmp);
    origin = world.origin;
    pushUpstreamChange(origin, tmp, 'shared/settings.base.json', '{}\n', 'base');
    pushUpstreamChange(origin, tmp, 'path-map.json', '{"projects":{}}\n', 'map');
    pushUpstreamChange(origin, tmp, 'shared/CLAUDE.md', 'one\n', 'rules');
    a = world.makeHost('host-a');
    mkdirSync(a.claudeHome);
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it.each(['push', 'pull'])('%s: the remote is a new empty repo', (cmd) => {
    commit('not sent\n');
    writeFileSync(rules(), 'edit\n');
    rmSync(origin, { recursive: true });
    g(['init', '-q', '--bare', '-b', 'main', origin], tmp);
    expect(runNomad(a, [cmd]).status).toBe(1);
    expect(branches()).toBe('');
  });

  it.each(['push', 'pull'])('%s: the branch was renamed on the remote', (cmd) => {
    g(['branch', '-m', 'main', 'trunk'], origin);
    writeFileSync(rules(), 'edit\n');
    expect(runNomad(a, [cmd]).status).toBe(1);
    expect(branches()).toBe('refs/heads/trunk');
  });

  it('push: a cherry-pick is not finished', () => {
    g(['checkout', '-q', '-b', 'side'], a.repo);
    commit('side\n');
    g(['checkout', '-q', 'main'], a.repo);
    commit('two\n');
    g(['push', '-q'], a.repo);
    expect(() => g(['cherry-pick', 'side'], a.repo)).toThrow();
    writeFileSync(rules(), 'half done\n');
    g(['add', '-A'], a.repo);
    const sent = gitOut(['rev-parse', 'main'], origin);
    expect(runNomad(a, ['push']).status).toBe(1);
    expect(gitOut(['rev-parse', 'main'], origin)).toBe(sent);
  });
});
