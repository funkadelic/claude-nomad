import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import { runNomad } from '../test-support/world.ts';

/** Whether gitleaks, which push needs, is installed. */
function hasGitleaks(): boolean {
  try {
    execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!hasGitleaks())('a sync repo without a copy of the remote branch', () => {
  let tmp: string;
  let w: SyncedWorld;
  let claudeHome: string;

  const nomad = (...args: string[]): ReturnType<typeof runNomad> => {
    const env = { ...process.env, NOMAD_REPO: w.repo };
    return runNomad({ home: w.home, claudeHome, repo: w.repo, hostname: 'test-host', env }, args);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-untracked-'));
    w = makeSyncedWorld(tmp);
    claudeHome = join(w.home, '.claude');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('push, pull and sync change nothing, and push keeps the files once fixed', () => {
    applyFiles(claudeHome, { 'skills/mine/SKILL.md': 'mine\n' });
    w.upstream({
      'shared/skills/theirs/SKILL.md': 'theirs\n',
      'shared/extras/p/.claude/theirs.md': 'theirs\n',
    });
    // Git reads the address with a password in it as the local origin.
    const address = 'https://bob:s3cr3t@example.invalid/o.git';
    g(['config', `url.${w.origin}.insteadOf`, address], w.repo);
    g(['config', 'branch.main.remote', address], w.repo);
    const heads = () => [
      gitOut(['rev-parse', 'HEAD'], w.repo),
      gitOut(['rev-parse', 'main'], w.origin),
    ];
    const before = heads();

    for (const args of [
      ['push'],
      ['push', '--dry-run'],
      ['pull'],
      ['pull', '--dry-run'],
      ['sync'],
      ['diff'],
    ]) {
      const run = nomad(...args);
      expect(run.status, args.join(' ')).toBe(1);
      expect(run.stderr).toContain('git does not keep track of the remote branch');
      expect(run.stdout + run.stderr).not.toContain('s3cr3t');
      expect(heads()).toEqual(before);
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
      expect(existsSync(join(claudeHome, 'skills/theirs'))).toBe(false);
    }

    g(['config', 'branch.main.remote', 'origin'], w.repo);
    const push = nomad('push');
    expect(push.status, push.stderr).toBe(0);
    expect(w.inOrigin('shared/skills')).toEqual({
      'mine/SKILL.md': 'mine',
      'theirs/SKILL.md': 'theirs',
    });
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({ 'theirs.md': 'theirs' });
  });

  it('push deletes nothing when only the pull shows that the copy is missing', () => {
    applyFiles(claudeHome, { 'skills/mine/SKILL.md': 'mine\n' });
    w.upstream({ 'shared/skills/theirs/SKILL.md': 'theirs\n' });
    // The first check does not know a remote by such a name, and git still pulls from it.
    g(['remote', 'rename', 'origin', 'a+b'], w.repo);
    g(['config', '--unset-all', 'remote.a+b.fetch'], w.repo);
    g(['branch', '--unset-upstream'], w.repo);
    g(['update-ref', '-d', 'refs/remotes/a+b/main'], w.repo);
    g(['config', 'push.default', 'current'], w.repo);

    const push = nomad('push');
    expect(push.status).toBe(1);
    expect(push.stderr).toContain('git does not keep track of the remote branch');
    expect(w.inOrigin('shared/skills')).toEqual({ 'theirs/SKILL.md': 'theirs' });
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  });

  it('stops when the branch follows one on this machine, as nothing would be sent', () => {
    applyFiles(claudeHome, { 'skills/mine/SKILL.md': 'mine\n' });
    g(['config', 'branch.main.remote', '.'], w.repo);
    const before = gitOut(['rev-parse', 'HEAD'], w.repo);
    for (const args of [['push'], ['push', '--dry-run'], ['pull'], ['sync'], ['diff']]) {
      const run = nomad(...args);
      expect(run.status, args.join(' ')).toBe(1);
      expect(run.stderr).toContain('follows a branch on this machine');
      expect(gitOut(['rev-parse', 'HEAD'], w.repo)).toBe(before);
    }
  });

  describe('when git pushes to another branch than it pulls from', () => {
    const WHY =
      'your sync repo pulls from `older` of `origin`, but git pushes to `main` of `origin`';

    beforeEach(() => {
      applyFiles(claudeHome, { 'skills/mine/SKILL.md': 'mine\n' });
      g(['branch', 'older', 'main'], w.origin);
      w.upstream({ 'shared/skills/theirs/SKILL.md': 'theirs\n' });
      w.rebase();
      g(['fetch', '-q'], w.repo);
      g(['branch', '-q', '--set-upstream-to=origin/older'], w.repo);
      g(['config', 'push.default', 'current'], w.repo);
    });

    it('push and sync stop before they change anything, and pull and diff work', () => {
      const before = gitOut(['rev-parse', 'HEAD'], w.repo);
      for (const args of [['push'], ['push', '--dry-run'], ['sync'], ['sync', '--dry-run']]) {
        const run = nomad(...args);
        expect(run.status, args.join(' ')).toBe(1);
        expect(run.stderr).toContain(WHY);
        expect(run.stdout + run.stderr).not.toContain('Rebasing');
        expect(gitOut(['rev-parse', 'HEAD', 'origin/main'], w.repo)).toBe(`${before}\n${before}`);
        expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
        expect(existsSync(join(claudeHome, 'skills/theirs'))).toBe(false);
      }
      expect(nomad('diff').status).toBe(0);
      expect(nomad('pull').status).toBe(0);
      expect(existsSync(join(claudeHome, 'skills/theirs'))).toBe(true);
    });

    it('push also stops when only its pull brings the copy of that branch', () => {
      g(['update-ref', '-d', 'refs/remotes/origin/older'], w.repo);
      const push = nomad('push');
      expect(push.status).toBe(1);
      expect(push.stderr).toContain(WHY);
      expect(w.inOrigin('shared/skills')).toEqual({ 'theirs/SKILL.md': 'theirs' });
    });

    it('push stops when the remote answers the pull but not the question where it pushes', () => {
      // Receiving fails, which only the push asks for.
      g(['config', 'remote.origin.receivepack', 'no-such-command'], w.repo);
      const push = nomad('push');
      expect(push.status).toBe(1);
      expect(push.stderr).toContain('could not ask git where it pushes');
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
      g(['config', '--unset', 'remote.origin.receivepack'], w.repo);

      g(['remote', 'set-url', 'origin', join(tmp, 'gone.git')], w.repo);
      const offline = nomad('push');
      expect(offline.status).toBe(1);
      expect(offline.stderr).toContain('rebase failed');
    });

    it('sync says how to get a stuck repo going, as pull does', () => {
      const head = gitOut(['rev-parse', 'HEAD'], w.repo);
      writeFileSync(join(w.repo, '.git', 'MERGE_HEAD'), `${head}\n`);
      const sync = nomad('sync');
      expect(sync.status).toBe(4);
      expect(sync.stderr).toContain('mid-merge');
      expect(sync.stderr).not.toContain(WHY);
    });

    it('sync asks the remote once, and sends when only this machine was there', () => {
      g(['config', 'remote.origin.push', 'refs/heads/main:refs/heads/older'], w.repo);
      const sync = nomad('sync');
      expect(sync.status, sync.stderr).toBe(0);
      expect(sync.stderr.match(/Checking where git pushes\.\.\./g)).toHaveLength(1);
      const push = nomad('push');
      expect(push.stderr).not.toContain('Checking where git pushes');
    });
  });
});
