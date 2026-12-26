import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { g, gitInit, gitOut, makeBareOrigin } from '../../test-support/git.ts';
import { NomadFatal } from '../../core/utils.ts';
import { headResolves, prepareFirstPush } from './first-push.ts';

describe('prepareFirstPush / headResolves (real git)', () => {
  let tmp: string;
  let repo: string;
  let origin: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-first-push-unit-'));
    origin = makeBareOrigin(tmp);
    repo = join(tmp, 'repo');
    mkdirSync(repo);
    gitInit(repo);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Read one config key, or '' when unset. */
  function cfg(key: string): string {
    try {
      return gitOut(['config', '--get', key], repo);
    } catch {
      return '';
    }
  }

  it('points the unborn branch at an empty origin and reports true', () => {
    g(['remote', 'add', 'origin', origin], repo);
    expect(prepareFirstPush(repo, false)).toBe(true);
    expect(cfg('branch.main.remote')).toBe('origin');
    expect(cfg('branch.main.merge')).toBe('refs/heads/main');
  });

  it('refuses commits that never reached the empty remote, naming the commands, and wires nothing', () => {
    g(['commit', '-q', '--allow-empty', '-m', 'hand-made'], repo);
    g(['remote', 'add', 'origin', origin], repo);
    expect(() => prepareFirstPush(repo, false)).toThrow(NomadFatal);
    expect(() => prepareFirstPush(repo, false)).toThrow(/never sent[\s\S]*not necessarily scanned/);
    expect(() => prepareFirstPush(repo, false)).toThrow(
      / log`, then send them with `git -C '[^']+' push -u origin 'main'`/,
    );
    expect(cfg('branch.main.remote')).toBe('');
  });

  it('names a repo path with a hidden character so the command still works', () => {
    const odd = join(tmp, 'a\u200db');
    mkdirSync(odd);
    gitInit(odd);
    g(['commit', '-q', '--allow-empty', '-m', 'hand-made'], odd);
    g(['remote', 'add', 'origin', origin], odd);
    expect(() => prepareFirstPush(odd, false)).toThrow(String.raw`a\342\200\215b' log`);
  });

  describe('with an empty origin and a branch that follows another remote', () => {
    let backup: string;

    beforeEach(() => {
      backup = join(tmp, 'backup.git');
      g(['init', '-q', '--bare', '-b', 'main', backup], tmp);
      g(['remote', 'add', 'origin', origin], repo);
      g(['remote', 'add', 'backup', backup], repo);
      g(['config', 'branch.main.remote', 'backup'], repo);
      g(['config', 'branch.main.merge', 'refs/heads/main'], repo);
    });

    it('stays on that remote when it is empty', () => {
      g(['commit', '-q', '--allow-empty', '-m', 'chore: sync from host-a'], repo);
      expect(prepareFirstPush(repo, false)).toBe(true);
      expect(cfg('branch.main.remote')).toBe('backup');
      expect(cfg('branch.main.merge')).toBe('refs/heads/main');
    });

    it('names that remote for commits nomad did not make', () => {
      g(['commit', '-q', '--allow-empty', '-m', 'hand-made'], repo);
      expect(() => prepareFirstPush(repo, false)).toThrow("push -u backup 'main'`");
    });

    it('leaves it to the pull when that remote has branches', () => {
      g(['commit', '-q', '--allow-empty', '-m', 'chore: sync from host-a'], repo);
      g(['push', '-q', backup, 'main'], repo);
      expect(prepareFirstPush(repo, false)).toBe(false);
      expect(cfg('branch.main.remote')).toBe('backup');
      expect(headResolves(repo)).toBe(true);
    });
  });

  it('goes where main goes when it switches to main', () => {
    const backup = join(tmp, 'backup.git');
    g(['init', '-q', '--bare', '-b', 'main', backup], tmp);
    g(['remote', 'add', 'origin', origin], repo);
    g(['remote', 'add', 'backup', backup], repo);
    g(['config', 'branch.main.remote', 'backup'], repo);
    g(['symbolic-ref', 'HEAD', 'refs/heads/master'], repo);
    expect(prepareFirstPush(repo, false)).toBe(true);
    expect(cfg('branch.main.remote')).toBe('backup');
    // With a main of its own, the push stays on master.
    g(['commit', '-q', '--allow-empty', '-m', 'one'], repo);
    g(['symbolic-ref', 'HEAD', 'refs/heads/master'], repo);
    expect(prepareFirstPush(repo, false)).toBe(true);
    expect(cfg('branch.master.remote')).toBe('origin');
  });

  it('uses origin for a branch that follows its address, or one on this machine', () => {
    g(['remote', 'add', 'origin', origin], repo);
    for (const remote of [origin, '.']) {
      g(['config', 'branch.main.remote', remote], repo);
      expect(prepareFirstPush(repo, false)).toBe(true);
      expect(cfg('branch.main.remote')).toBe('origin');
    }
  });

  it("undoes nomad's own leftover commit so a retry rescans it, keeping the files", () => {
    g(['remote', 'add', 'origin', origin], repo);
    writeFileSync(join(repo, 'f'), 'x');
    g(['add', '-A'], repo);
    g(['commit', '-q', '-m', 'chore: sync from host-a'], repo);
    expect(prepareFirstPush(repo, false)).toBe(true);
    expect(headResolves(repo)).toBe(false);
    expect(readFileSync(join(repo, 'f'), 'utf8')).toBe('x');
  });

  it('refuses when a hand-made commit sits next to one of its own', () => {
    g(['remote', 'add', 'origin', origin], repo);
    g(['commit', '-q', '--allow-empty', '-m', 'hand-made'], repo);
    g(['commit', '-q', '--allow-empty', '-m', 'chore: sync from host-a'], repo);
    expect(() => prepareFirstPush(repo, false)).toThrow(NomadFatal);
    expect(headResolves(repo)).toBe(true);
  });

  it('changes nothing in a dry run', () => {
    g(['remote', 'add', 'origin', origin], repo);
    g(['commit', '-q', '--allow-empty', '-m', 'chore: sync from host-a'], repo);
    expect(prepareFirstPush(repo, true)).toBe(true);
    expect(headResolves(repo)).toBe(true);
    expect(cfg('branch.main.remote')).toBe('');
  });

  it('moves an unborn master to main', () => {
    g(['symbolic-ref', 'HEAD', 'refs/heads/master'], repo);
    g(['remote', 'add', 'origin', origin], repo);
    expect(prepareFirstPush(repo, false)).toBe(true);
    expect(gitOut(['symbolic-ref', '--short', 'HEAD'], repo).trim()).toBe('main');
    expect(cfg('branch.main.merge')).toBe('refs/heads/main');
  });

  it('stays on the current branch when a local main already has commits', () => {
    g(['commit', '-q', '--allow-empty', '-m', 'hand-made'], repo);
    g(['symbolic-ref', 'HEAD', 'refs/heads/master'], repo);
    g(['remote', 'add', 'origin', origin], repo);
    expect(prepareFirstPush(repo, false)).toBe(true);
    expect(headResolves(repo)).toBe(false);
    expect(cfg('branch.master.merge')).toBe('refs/heads/master');
  });

  it('falls through when the remote already has branches', () => {
    const seed = join(tmp, 'seed');
    mkdirSync(seed);
    gitInit(seed);
    g(['commit', '-q', '--allow-empty', '-m', 'seed'], seed);
    g(['remote', 'add', 'origin', origin], seed);
    g(['push', '-q', 'origin', 'main'], seed);
    g(['remote', 'add', 'origin', origin], repo);
    expect(prepareFirstPush(repo, false)).toBe(false);
    expect(cfg('branch.main.remote')).toBe('');
  });

  it('falls through when origin is unreachable or missing', () => {
    expect(prepareFirstPush(repo, false)).toBe(false);
    g(['remote', 'add', 'origin', join(tmp, 'nope.git')], repo);
    expect(prepareFirstPush(repo, false)).toBe(false);
    expect(cfg('branch.main.merge')).toBe('');
  });

  it('falls through on a detached HEAD', () => {
    g(['commit', '-q', '--allow-empty', '-m', 'one'], repo);
    g(['checkout', '-q', '--detach'], repo);
    g(['remote', 'add', 'origin', origin], repo);
    expect(prepareFirstPush(repo, false)).toBe(false);
  });

  it('falls through, without probing the remote, when an upstream already resolves', () => {
    g(['commit', '-q', '--allow-empty', '-m', 'one'], repo);
    g(['remote', 'add', 'origin', origin], repo);
    g(['push', '-q', '-u', 'origin', 'main'], repo);
    // A broken URL would make ls-remote fail, but the probe must never run.
    g(['remote', 'set-url', 'origin', join(tmp, 'gone.git')], repo);
    expect(prepareFirstPush(repo, false)).toBe(false);
  });

  it('headResolves is false before the first commit and true after', () => {
    expect(headResolves(repo)).toBe(false);
    g(['commit', '-q', '--allow-empty', '-m', 'one'], repo);
    expect(headResolves(repo)).toBe(true);
  });
});
