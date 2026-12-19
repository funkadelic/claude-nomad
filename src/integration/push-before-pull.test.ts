import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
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

// Each case chains several real nomad, git and gitleaks subprocesses.
vi.setConfig({ testTimeout: 60_000 });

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

    it('a push whose record was lost keeps the other session and says so', () => {
      push();
      rmSync(manifest);
      syncOther();
      dryThenReal(1);
      expect(inOrigin()).toEqual(['gone.jsonl', 'one.jsonl', 'other.jsonl']);
    });

    it.each<[string, () => void, string[]]>([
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
    ])('%s keeps the other session and still sends a deletion made here', (_n, trigger, args) => {
      push();
      syncOther();
      rmSync(join(local, 'gone.jsonl'));
      trigger();
      dryThenReal(0, ...args);
      expect(inOrigin().filter((f) => !f.startsWith('sub'))).toEqual(['one.jsonl', 'other.jsonl']);
    });

    it('keeps a session pulled and deleted here before any push from here', () => {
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
  },
);
