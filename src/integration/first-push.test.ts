import { execFileSync } from 'node:child_process';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeEmptyOriginHost } from '../test-support/empty-origin.ts';
import { g, gitOut, setTestIdentity } from '../test-support/git.ts';
import { runNomad } from '../test-support/world.ts';

/** True when `bin` runs with `--version`; gates the describe so a bare host skips cleanly. */
function hasBin(bin: string, arg: string): boolean {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!hasBin('git', '--version') || !hasBin('gitleaks', 'version'))(
  'first push to an empty remote (real git + real gitleaks)',
  () => {
    let tmp: string;

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'nomad-first-push-'));
    });

    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    /** A host whose repo is `git init`ed with `origin` set to an empty bare repo, then scaffolded. */
    function initHostA() {
      const { host: a, origin } = makeEmptyOriginHost(tmp, 'host-a');
      mkdirSync(a.repo, { recursive: true });
      g(['init', '-q', '-b', 'main'], a.repo);
      setTestIdentity(a.repo);
      g(['remote', 'add', 'origin', origin], a.repo);
      const init = runNomad(a, ['init', '--keep-actions']);
      expect(init.status, `init failed:\n${init.stderr}`).toBe(0);
      return { a, origin };
    }

    it('a dry run before the first push previews the shared config and changes no git config', () => {
      const { a } = initHostA();
      const config = readFileSync(join(a.repo, '.git', 'config'), 'utf8');
      const dry = runNomad(a, ['push', '--dry-run']);
      expect(dry.status, dry.stderr).toBe(0);
      expect(dry.stdout).toContain('shared/settings.base.json');
      expect(readFileSync(join(a.repo, '.git', 'config'), 'utf8')).toBe(config);
    });

    it('pushes the scaffold to an empty origin and a second host can pull it', () => {
      const { a, origin } = initHostA();
      const push = runNomad(a, ['push']);
      expect(push.status, `push failed:\n${push.stderr}`).toBe(0);
      expect(gitOut(['rev-parse', '--verify', 'refs/heads/main'], origin)).toMatch(
        /^[0-9a-f]{40}$/,
      );

      const { host: b } = makeEmptyOriginHost(tmp, 'host-b', origin);
      g(['clone', '-q', origin, b.repo], tmp);
      const pull = runNomad(b, ['pull']);
      expect(pull.status, `pull failed:\n${pull.stderr}`).toBe(0);
    });

    it('sync works as the very first command, and the next sync has nothing to do', () => {
      const { a, origin } = initHostA();
      const sync = runNomad(a, ['sync']);
      expect(sync.status, sync.stderr).toBe(0);
      expect(gitOut(['ls-tree', '--name-only', 'main'], origin)).toContain('path-map.json');
      const again = runNomad(a, ['sync']);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain('already in sync');
    });

    it('pull before the first push applies the local scaffold instead of failing', () => {
      const { a, origin } = initHostA();
      const pull = runNomad(a, ['pull']);
      expect(pull.status, pull.stderr).toBe(0);
      expect(pull.stdout).toContain('nothing to pull');
      expect(existsSync(join(a.claudeHome, 'CLAUDE.md'))).toBe(true);
      expect(gitOut(['branch', '--list'], origin)).toBe('');
    });

    it('sync still refuses a hand-made commit that was never scanned', () => {
      const { a, origin } = initHostA();
      g(['add', '-A'], a.repo);
      g(['commit', '-q', '-m', 'hand-made'], a.repo);
      const sync = runNomad(a, ['sync']);
      expect(sync.status).not.toBe(0);
      expect(sync.stdout + sync.stderr).toContain('not necessarily scanned');
      expect(gitOut(['branch', '--list'], origin)).toBe('');
    });

    it('refuses a hand-made commit holding a secret and sends nothing to the empty remote', () => {
      const { a, origin } = initHostA();
      const token = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
      writeFileSync(join(a.repo, 'shared', 'CLAUDE.md'), `token ${token}\n`);
      g(['add', '-A'], a.repo);
      g(['commit', '-q', '-m', 'hand-made'], a.repo);
      // A pending change makes nomad create its own commit, which a plain push would send too.
      writeFileSync(join(a.repo, 'shared', 'rules', 'r.md'), '# r\n');

      const push = runNomad(a, ['push']);
      expect(push.status).not.toBe(0);
      expect(push.stderr).toContain('not necessarily scanned');
      expect(gitOut(['branch', '--list'], origin)).toBe('');
    });

    it('a first push that failed after committing works on rerun, and is scanned again', () => {
      const { a, origin } = initHostA();
      const hook = join(a.repo, '.git', 'hooks', 'pre-push');
      mkdirSync(join(a.repo, '.git', 'hooks'), { recursive: true });
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      expect(runNomad(a, ['push']).status).not.toBe(0);
      expect(gitOut(['rev-list', '--count', 'HEAD'], a.repo).trim()).toBe('1');
      rmSync(hook);

      // Amended under nomad's own subject: the retry must still catch it.
      const token = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
      const md = join(a.repo, 'shared', 'CLAUDE.md');
      writeFileSync(md, `token ${token}\n`);
      g(['commit', '-q', '-a', '--amend', '--no-edit'], a.repo);
      expect(runNomad(a, ['push']).status).toBe(5);
      expect(gitOut(['branch', '--list'], origin)).toBe('');

      writeFileSync(md, 'clean\n');
      const rerun = runNomad(a, ['push']);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(gitOut(['rev-list', '--count', 'main'], origin).trim()).toBe('1');
      expect(gitOut(['log', '-p', 'main'], origin)).not.toContain(token);
    });
  },
);
