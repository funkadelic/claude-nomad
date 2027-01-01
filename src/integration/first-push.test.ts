import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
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

import { encodePath } from '../core/utils.json.ts';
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

    it.each([['pull'], ['sync'], ['pull', '--dry-run'], ['sync', '--dry-run']])(
      'stops %s %s before the first push and leaves the user files alone',
      (...args) => {
        const { a, origin } = initHostA();
        const md = join(a.claudeHome, 'CLAUDE.md');
        mkdirSync(a.claudeHome, { recursive: true });
        writeFileSync(md, '# mine\n');
        const run = runNomad(a, args);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain('Run `nomad push` first');
        expect(lstatSync(md).isFile()).toBe(true);
        expect(readFileSync(md, 'utf8')).toBe('# mine\n');
        expect(gitOut(['branch', '--list'], origin)).toBe('');
      },
    );

    it('goes out after it was refused and its commit was undone', () => {
      const { a, origin } = initHostA();
      const proj = join(tmp, 'proj');
      const map = { projects: { p: { [a.hostname]: proj } } };
      writeFileSync(join(a.repo, 'path-map.json'), JSON.stringify(map));
      const sessions = join(a.claudeHome, 'projects', encodePath(proj));
      mkdirSync(sessions, { recursive: true });
      writeFileSync(join(sessions, 's.jsonl'), '{}\n');
      const hook = join(origin, 'hooks', 'pre-receive');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      expect(runNomad(a, ['push']).status).toBe(1);
      rmSync(hook);
      // As `nomad redact` and the recovery guide say.
      g(['update-ref', '-d', 'HEAD'], a.repo);
      const again = runNomad(a, ['push']);
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(gitOut(['show', 'main:shared/projects/p/s.jsonl'], origin)).toBe('{}');
    });

    it('sync works once the first push has landed', () => {
      const { a } = initHostA();
      expect(runNomad(a, ['push']).status).toBe(0);
      const sync = runNomad(a, ['sync']);
      expect(sync.status, sync.stderr).toBe(0);
    });

    // A shell script cannot stand in for gh.exe on Windows.
    it.skipIf(process.platform === 'win32')(
      'a repo GitHub says is public stops push and sync before anything is committed',
      () => {
        const { a, origin } = initHostA();
        const bin = join(tmp, 'bin');
        const asked = join(tmp, 'gh-calls');
        mkdirSync(bin);
        writeFileSync(
          join(bin, 'gh'),
          `#!/bin/sh\necho x >> '${asked}'\necho '{"isPrivate":false}'\n`,
        );
        chmodSync(join(bin, 'gh'), 0o755);
        a.env.PATH = `${bin}:${a.env.PATH}`;
        const pushUrl = ['remote.origin.pushurl', 'https://github.com/octo/config.git'];

        // First push to an empty repo.
        g(['config', ...pushUrl], a.repo);
        const config = readFileSync(join(a.repo, '.git', 'config'), 'utf8');
        const first = runNomad(a, ['push']);
        expect(first.status).toBe(1);
        expect(first.stderr).toContain('octo/config is not private');
        const manifest = join(a.home, '.cache', 'claude-nomad', `push-manifest-${a.hostname}.json`);
        expect(existsSync(manifest)).toBe(false);
        expect(() => gitOut(['rev-parse', '--verify', '-q', 'HEAD'], a.repo)).toThrow();
        expect(readFileSync(join(a.repo, '.git', 'config'), 'utf8')).toBe(config);

        // The branch follows one on this machine, but the first push would switch to origin.
        g(['config', 'branch.main.remote', '.'], a.repo);
        const elsewhere = readFileSync(join(a.repo, '.git', 'config'), 'utf8');
        for (const args of [['push'], ['push', '--dry-run']]) {
          const switched = runNomad(a, args);
          expect(switched.status, args.join(' ')).toBe(1);
          expect(switched.stderr).toContain('octo/config is not private');
          expect(readFileSync(join(a.repo, '.git', 'config'), 'utf8')).toBe(elsewhere);
        }
        expect(() => gitOut(['rev-parse', '--verify', '-q', 'HEAD'], a.repo)).toThrow();

        // Only the branch the first push switches to names the remote GitHub says is public.
        g(['config', '--unset', pushUrl[0]], a.repo);
        g(['config', '--unset', 'branch.main.remote'], a.repo);
        g(['init', '-q', '--bare', join(tmp, 'hub.git')], tmp);
        g(['remote', 'add', 'hub', join(tmp, 'hub.git')], a.repo);
        g(['config', 'remote.hub.pushurl', pushUrl[1]], a.repo);
        g(['config', 'branch.main.remote', 'hub'], a.repo);
        g(['symbolic-ref', 'HEAD', 'refs/heads/master'], a.repo);
        const hub = runNomad(a, ['push']);
        expect(hub.status).toBe(1);
        expect(hub.stderr).toContain('octo/config is not private');
        g(['symbolic-ref', 'HEAD', 'refs/heads/main'], a.repo);
        g(['remote', 'remove', 'hub'], a.repo);
        g(['config', ...pushUrl], a.repo);

        // Once a push has landed. The local origin is not on GitHub, so it goes through silently.
        g(['config', '--unset', pushUrl[0]], a.repo);
        const ok = runNomad(a, ['push']);
        expect(ok.status, ok.stderr).toBe(0);
        const recorded = readFileSync(manifest, 'utf8');
        expect(ok.stderr).not.toContain('private');
        g(['config', ...pushUrl], a.repo);
        writeFileSync(join(a.repo, 'shared', 'CLAUDE.md'), '# pending\n');
        // Another machine pushed, so anything that runs before the check would move HEAD.
        const other = join(tmp, 'other');
        g(['clone', '-q', origin, other], tmp);
        setTestIdentity(other);
        g(['commit', '-q', '--allow-empty', '-m', 'from another host'], other);
        g(['push', '-q'], other);
        const head = gitOut(['rev-parse', 'HEAD'], a.repo);
        for (const args of [['push'], ['sync'], ['push', '--dry-run'], ['sync', '--dry-run']]) {
          rmSync(asked, { force: true });
          const run = runNomad(a, args);
          expect(run.status, args.join(' ')).toBe(1);
          // Sync checks before its pull half, and only once.
          expect(readFileSync(asked, 'utf8')).toBe('x\n');
          expect(existsSync(join(a.claudeHome, 'settings.json')), args.join(' ')).toBe(false);
          const verdict = args.includes('--dry-run')
            ? 'a real run would be refused'
            : 'stopped before changing anything';
          expect(run.stdout + run.stderr).toContain(`${verdict}: octo/config is not private`);
          // The preview still runs on a dry run.
          if (args.includes('--dry-run')) expect(run.stdout).toContain('shared/CLAUDE.md');
          else expect(gitOut(['rev-parse', 'HEAD'], a.repo)).toBe(head);
          expect(gitOut(['rev-list', '--count', 'origin/main..HEAD'], a.repo).trim()).toBe('0');
          expect(readFileSync(manifest, 'utf8')).toBe(recorded);
        }
        expect(gitOut(['rev-list', '--count', 'main'], origin).trim()).toBe('2');
        const doctor = runNomad(a, ['doctor']);
        expect(doctor.status).toBe(1);
        expect(doctor.stdout).toContain('repo privacy: octo/config is not private');
      },
    );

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

    it('a rerun of a first push that failed after committing does not name staged versions', () => {
      const { a } = initHostA();
      const hook = join(a.repo, '.git', 'hooks', 'pre-push');
      mkdirSync(join(a.repo, '.git', 'hooks'), { recursive: true });
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      expect(runNomad(a, ['push']).status).not.toBe(0);
      rmSync(hook);
      writeFileSync(join(a.repo, 'shared', 'CLAUDE.md'), 'edited\n');
      const rerun = runNomad(a, ['push']);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(rerun.stderr).not.toContain('staged for');
    });
  },
);
