import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { type Host, makeWorld, runNomad } from '../test-support/world.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

/** Whether `bin` runs on this machine; push needs both git and gitleaks. */
const hasBinary = (bin: string, arg: string): boolean => {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

// Each case chains several real nomad, git and gitleaks subprocesses.
vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!hasBinary('git', '--version') || !hasBinary('gitleaks', 'version'))(
  'push before pulling what another machine synced',
  () => {
    const SESSIONS = 'shared/projects/p';
    let tmp: string;
    let a: Host;
    let origin: string;
    /** This machine's session folder for project `p`. */
    let local: string;
    let manifest: string;

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'nomad-push-first-'));
      const world = makeWorld(tmp);
      origin = world.origin;
      const map = { projects: { p: { 'host-a': join(tmp, 'proj') } } };
      pushUpstreamChange(origin, tmp, 'path-map.json', JSON.stringify(map), 'map');
      pushUpstreamChange(origin, tmp, 'shared/settings.base.json', '{}\n', 'base');
      a = world.makeHost('host-a');
      local = join(a.claudeHome, 'projects', encodePath(join(tmp, 'proj')));
      mkdirSync(local, { recursive: true });
      writeFileSync(join(local, 'one.jsonl'), '{"a":1}\n');
      writeFileSync(join(local, 'gone.jsonl'), '{"g":1}\n');
      manifest = join(a.home, '.cache', 'claude-nomad', 'push-manifest-host-a.json');
    });

    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

    /** The other machine syncs `other.jsonl`, which this one has not pulled. */
    const syncOther = (): void =>
      pushUpstreamChange(origin, tmp, `${SESSIONS}/other.jsonl`, '{"o":1}\n', 'other');

    /** Session files of `p` in origin. */
    const inOrigin = (): string[] =>
      gitOut(['ls-tree', '-r', '--name-only', 'main', '--', SESSIONS], origin)
        .split('\n')
        .map((f) => f.slice(SESSIONS.length + 1));

    /** Run push and expect success; returns stdout. */
    const push = (...args: string[]): string => {
      const r = runNomad(a, ['push', ...args]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return r.stdout;
    };

    /**
     * Dry run, then the real push. The dry run must change nothing, list `p` when the real one
     * does, and announce the same number of kept files. Returns the real push's stdout.
     */
    const dryThenReal = (kept: number, ...args: string[]): string => {
      const head = gitOut(['rev-parse', 'main'], origin);
      const dry = push(...args, '--dry-run');
      expect(gitOut(['rev-parse', 'main'], origin)).toBe(head);
      expect(gitOut(['status', '--porcelain', '--', 'shared/projects'], a.repo)).toBe('');
      const real = push(...args);
      const listed = (out: string): boolean => /^\W*p\W*$/m.test(out);
      if (!real.includes('nothing to commit')) expect(listed(dry)).toBe(listed(real));
      if (kept === 0) {
        expect(dry).not.toContain('would keep');
        expect(real).not.toContain('kept');
      } else {
        expect(dry).toContain(`would keep ${kept} session file `);
        expect(real).toContain(`kept ${kept} session file `);
      }
      return real;
    };

    it('first push keeps the other session and says so', () => {
      syncOther();
      dryThenReal(1);
      expect(inOrigin()).toEqual(['gone.jsonl', 'one.jsonl', 'other.jsonl']);
    });

    itOffWindows('a push whose record was lost keeps the other session and says so', () => {
      push();
      rmSync(manifest);
      syncOther();
      dryThenReal(1);
      expect(inOrigin()).toEqual(['gone.jsonl', 'one.jsonl', 'other.jsonl']);
    });

    it.each<[string, () => void, string[]]>(
      fewerOnWindows(
        [
          ['--full-scan', () => undefined, ['--full-scan']],
          [
            'a gitleaks version change',
            () => {
              const record = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
              writeFileSync(manifest, JSON.stringify({ ...record, scannerVersion: 'old' }));
            },
            [],
          ],
          [
            'a gitleaks config change',
            () => appendFileSync(join(a.repo, '.gitleaksignore'), 'x:y:1\n'),
            [],
          ],
          [
            'a repo file where this machine has a folder',
            () => {
              pushUpstreamChange(origin, tmp, `${SESSIONS}/sub`, 'file\n', 'flip');
              mkdirSync(join(local, 'sub'));
              writeFileSync(join(local, 'sub', 'x.jsonl'), '{}\n');
            },
            [],
          ],
        ],
        3,
      ),
    )('%s keeps the other session and still sends a deletion made here', (_n, trigger, args) => {
      push();
      syncOther();
      rmSync(join(local, 'gone.jsonl'));
      trigger();
      dryThenReal(0, ...args);
      expect(inOrigin().filter((f) => !f.startsWith('sub'))).toEqual(['one.jsonl', 'other.jsonl']);
    });

    itOffWindows('keeps a session pulled and deleted here before any push from here', () => {
      push();
      syncOther();
      expect(runNomad(a, ['pull']).status).toBe(0);
      expect(existsSync(join(local, 'other.jsonl'))).toBe(true);
      rmSync(join(local, 'other.jsonl'));
      dryThenReal(0, '--full-scan');
      expect(inOrigin()).toContain('other.jsonl');
      rmSync(manifest, { force: true });
      for (let i = 0; i < 2; i++) {
        expect(dryThenReal(1)).toContain('nothing to commit');
        expect(existsSync(manifest)).toBe(false);
      }
      expect(inOrigin()).toContain('other.jsonl');
    });

    describe('a session another machine continued', () => {
      const path = `${SESSIONS}/one.jsonl`;
      const OLD = '{"a":1}\n';
      const NEW = `${OLD}{"b":2}\n`;
      const continueThere = (): void => pushUpstreamChange(origin, tmp, path, NEW, 'continue');
      const synced = (): string => gitOut(['show', `main:${path}`], origin);

      itOffWindows.each<[string, () => void, string[]]>([
        ['--full-scan', () => undefined, ['--full-scan']],
        ['a push without its record', () => rmSync(manifest), []],
      ])('%s keeps the longer copy and sends the rest', (_n, trigger, args) => {
        push();
        continueThere();
        writeFileSync(join(local, 'new.jsonl'), '{}\n');
        trigger();
        push(...args, '--dry-run');
        push(...args);
        expect(synced()).toBe(NEW.trim());
        expect(inOrigin()).toContain('new.jsonl');
        expect(readFileSync(join(local, 'one.jsonl'), 'utf8')).toBe(OLD);
      });

      it('an ordinary push keeps it when this machine only pulled the session', () => {
        rmSync(join(local, 'one.jsonl'));
        push();
        pushUpstreamChange(origin, tmp, path, OLD, 'start');
        expect(runNomad(a, ['pull']).status).toBe(0);
        expect(readFileSync(join(local, 'one.jsonl'), 'utf8')).toBe(OLD);
        continueThere();
        // Nothing here is newer, so the dry run has nothing to list or scan either.
        const dry = push('--dry-run');
        expect(dry).toContain('nothing to scan');
        expect(dry).not.toMatch(/^\W*p\W*$/m);
        expect(push()).toContain('nothing to commit');
        expect(synced()).toBe(NEW.trim());
      });

      itOffWindows.each([[[]], [['--full-scan']]])(
        'lines cut here after a push are removed there (%j)',
        (args) => {
          writeFileSync(join(local, 'one.jsonl'), NEW);
          push();
          writeFileSync(join(local, 'one.jsonl'), OLD);
          expect(push(...args, '--dry-run')).not.toContain('would keep');
          expect(push(...args)).not.toContain('kept');
          expect(synced()).toBe(OLD.trim());
        },
      );

      itOffWindows.each([[[]], [['--full-scan']]])(
        'lines cut here after a push that could not reach the remote do not go out (%j)',
        (args) => {
          push();
          writeFileSync(join(local, 'one.jsonl'), `${NEW}{"c":3}\n`);
          g(['remote', 'set-url', '--push', 'origin', join(tmp, 'nowhere')], a.repo);
          expect(runNomad(a, ['push']).status).not.toBe(0);
          g(['remote', 'set-url', '--push', 'origin', origin], a.repo);
          writeFileSync(join(local, 'one.jsonl'), NEW);
          push(...args);
          expect(synced()).toBe(NEW.trim());
        },
      );

      itOffWindows('says that lines cut here stay when the record of the last push is gone', () => {
        writeFileSync(join(local, 'one.jsonl'), NEW);
        push();
        rmSync(manifest);
        writeFileSync(join(local, 'one.jsonl'), OLD);
        expect(push()).toContain('If you did change it, change it again after the pull.');
        expect(synced()).toBe(NEW.trim());
      });

      itOffWindows.each([[[]], [['--full-scan']]])(
        'lines cut here after a push that stopped do not go out (%j)',
        (args) => {
          push();
          const file = join(local, 'one.jsonl');
          // Built at runtime so no secret sits in this file.
          const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
          writeFileSync(file, `${NEW}{"text":"tok=${secret}"}\n`);
          expect(runNomad(a, ['push']).status).toBe(5);
          writeFileSync(file, NEW);
          push(...args);
          expect(synced()).toBe(NEW.trim());
        },
      );
    });

    describe('a file changed on both machines', () => {
      const path = `${SESSIONS}/one.jsonl`;
      const OLD = '{"a":1}\n';
      const THEIRS = `${OLD}{"by":"b"}\n`;
      const changeThere = (): void => pushUpstreamChange(origin, tmp, path, THEIRS, 'continue');
      const synced = (p = path): string => gitOut(['show', `main:${p}`], origin);

      it('sends the version here, names it, and gives a command that saves the other one', () => {
        push();
        changeThere();
        appendFileSync(join(local, 'one.jsonl'), '{"by":"a"}\n');
        const text = 'that another machine may have changed too: shared/projects/p/one.jsonl.';
        const run = (...args: string[]) => runNomad(a, ['push', ...args]);
        expect(run('--dry-run').stderr).toContain(`would replace 1 session file ${text}`);
        // Refused by the remote, so nothing is replaced yet, also when it is tried again.
        g(['remote', 'set-url', '--push', 'origin', join(tmp, 'nowhere')], a.repo);
        const refused = run();
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).not.toContain('another machine');
        const again = run();
        expect(again.status).not.toBe(0);
        expect(again.stderr).not.toContain('another machine');
        g(['remote', 'set-url', '--push', 'origin', origin], a.repo);
        appendFileSync(join(local, 'one.jsonl'), '{"by":"a2"}\n');
        const sent = run();
        expect(sent.status).toBe(0);
        expect(sent.stderr).toContain(`replaced 1 session file ${text}`);
        expect(synced()).toBe(`${OLD}{"by":"a"}\n{"by":"a2"}`);
        const command = /run `(git -C .* > 'other-version\.jsonl')`/.exec(sent.stderr)![1];
        // Git Bash on Windows; `cmd` does not know single quotes.
        execFileSync('bash', ['-c', command], { cwd: tmp });
        expect(readFileSync(join(tmp, 'other-version.jsonl'), 'utf8')).toBe(THEIRS);
      });

      itOffWindows(
        'keeps a session deleted here until a pull brought it back and it is deleted again',
        () => {
          push();
          changeThere();
          rmSync(join(local, 'one.jsonl'));
          expect(push('--dry-run')).toContain(
            'would keep 1 session file in the sync repo that you',
          );
          writeFileSync(join(local, 'new.jsonl'), '{}\n');
          expect(push()).toContain(`because another machine changed it too: ${path}.`);
          expect(synced()).toBe(THEIRS.trim());
          expect(runNomad(a, ['pull']).status).toBe(0);
          expect(readFileSync(join(local, 'one.jsonl'), 'utf8')).toBe(THEIRS);
          rmSync(join(local, 'one.jsonl'));
          expect(push()).not.toContain('kept');
          expect(inOrigin()).toEqual(['gone.jsonl', 'new.jsonl']);
        },
      );

      itOffWindows('redacting a session leaves its newer files in the sync repo', () => {
        // Built at runtime so no secret sits in this file.
        const token = (tail: string): string => ['gh', 'p_', tail].join('');
        const [older, newer] = [
          token('BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'),
          token('Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8'),
        ];
        const [sub, notes] = ['sub.jsonl', 'notes.txt'].map((f) => join(local, 'one', f));
        const [subPath, notesPath] = ['sub.jsonl', 'notes.txt'].map((f) => `${SESSIONS}/one/${f}`);
        push();
        // In the sync repo from before gitleaks knew it.
        pushUpstreamChange(origin, tmp, notesPath, `${older}\n`, 'notes');
        expect(runNomad(a, ['pull']).status).toBe(0);
        changeThere();
        pushUpstreamChange(origin, tmp, notesPath, `${older}\nfrom b\n`, 'more notes');
        writeFileSync(sub, `{"text":"tok=${newer}"}\n`);
        const before = new Date(Date.now() - 3_600_000);
        for (const f of [sub, notes, join(local, 'one.jsonl')]) utimesSync(f, before, before);
        push('--redact-all');
        expect(synced()).toBe(THEIRS.trim());
        expect(synced(subPath)).toContain('REDACTED');
        expect(synced(notesPath)).toMatch(/^\[REDACTED:.*\]\nfrom b$/);
        expect(readFileSync(notes, 'utf8')).not.toContain(older);
        // What was recorded is what went out, so nothing is left to send.
        expect(push()).toContain('nothing to commit');
      });
    });

    it('refuses a project folder here that is a link, before changing anything', () => {
      syncOther();
      renameSync(local, `${local}-real`);
      symlinkSync(`${local}-real`, local, 'junction');
      for (const args of [['push', '--dry-run'], ['push']]) {
        const r = runNomad(a, args);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`${local} is a link or a file`);
        expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
      }
    });

    describe('after a push that stopped partway', () => {
      /** The project's folder in this machine's sync repo. */
      const inRepo = (): string => join(a.repo, 'shared', 'projects', 'p');

      itOffWindows('--full-scan publishes nothing it left, and counts only the synced file', () => {
        syncOther();
        push();
        rmSync(manifest);
        for (const f of ['staged.jsonl', 'untracked.jsonl']) {
          writeFileSync(join(inRepo(), f), '{}\n');
          if (f === 'staged.jsonl') g(['add', '-A'], a.repo);
        }
        writeFileSync(join(local, 'new.jsonl'), '{}\n');
        const before = [
          'gone.jsonl',
          'one.jsonl',
          'other.jsonl',
          'staged.jsonl',
          'untracked.jsonl',
        ];
        expect(push('--full-scan', '--dry-run')).toContain('would keep 1 session file ');
        expect(readdirSync(inRepo()).sort()).toEqual(before);
        expect(push('--full-scan')).toContain('kept 1 session file ');
        const after = ['gone.jsonl', 'new.jsonl', 'one.jsonl', 'other.jsonl'];
        expect(inOrigin()).toEqual(after);
        expect(readdirSync(inRepo()).sort()).toEqual(after);
      });

      it.each(
        fewerOnWindows(
          [
            ['staged', false],
            ['unstaged', true],
          ],
          0,
        ),
      )('a leak added here and then deleted never goes out (%s)', (_name, unstage) => {
        syncOther();
        expect(runNomad(a, ['pull']).status).toBe(0);
        // Built at runtime so no secret sits in this file.
        const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
        appendFileSync(join(local, 'other.jsonl'), `{"text":"tok=${secret}"}\n`);
        expect(runNomad(a, ['push']).status).toBe(5);
        const path = `${SESSIONS}/other.jsonl`;
        if (unstage) g(['restore', '--staged', path], a.repo);
        rmSync(join(local, 'other.jsonl'));

        const onDisk = (): string => readFileSync(join(inRepo(), 'other.jsonl'), 'utf8');
        expect(push('--full-scan', '--dry-run')).toContain('no leaks');
        expect(onDisk()).toContain(secret);
        expect(push('--full-scan')).toContain('no leaks');
        expect(onDisk()).toBe('{"o":1}\n');
        expect(gitOut(['show', `main:${path}`], origin)).toBe('{"o":1}');
        expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
        const backups = join(a.home, '.cache', 'claude-nomad', 'backup');
        const saved = readdirSync(backups)
          .map((ts) => join(backups, ts, 'repo', path))
          .filter((f) => existsSync(f) && readFileSync(f, 'utf8').includes(secret));
        expect(saved).not.toEqual([]);
      });

      it('an ordinary push clears its temp folders and goes through', () => {
        push();
        const strays = ['p.nomad-tmp', 'p.nomad-tmp.nomad-tmp'].map((n) =>
          join(a.repo, 'shared', 'projects', n),
        );
        for (const stray of strays) cpSync(local, stray, { recursive: true });
        writeFileSync(join(local, 'new.jsonl'), '{}\n');
        push('--dry-run');
        expect(strays.map((stray) => existsSync(stray))).toEqual([true, true]);
        push();
        expect(strays.map((stray) => existsSync(stray))).toEqual([false, false]);
        expect(inOrigin()).toContain('new.jsonl');
        expect(gitOut(['ls-tree', '-r', '--name-only', 'main'], origin)).not.toContain('nomad-tmp');
      });
    });
  },
);
