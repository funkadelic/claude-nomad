import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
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
vi.setConfig({ testTimeout: 90_000 });

describe.skipIf(!hasBinary('git', '--version') || !hasBinary('gitleaks', 'version'))(
  'two machines that push without pulling first',
  () => {
    const SKILLS = 'shared/skills';
    const CLAUDE = 'shared/extras/p/.claude';
    let tmp: string;
    let origin: string;
    let a: Host;
    let b: Host;

    const projOf = (h: Host): string => join(tmp, `${h.hostname}-proj`);
    const skillsOf = (h: Host): string => join(h.claudeHome, 'skills');
    const recordOf = (h: Host): string =>
      join(h.home, '.cache', 'claude-nomad', `synced-files-${h.hostname}.json`);
    const writeMap = (logical: string): void => {
      const projects = { [logical]: { 'host-a': projOf(a), 'host-b': projOf(b) } };
      const map = JSON.stringify({ projects, extras: { [logical]: ['.claude'] } });
      pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
      // Push reads the map before it rebases.
      for (const h of [a, b]) g(['pull', '-q', '--rebase'], h.repo);
    };

    /** Change the same files in the skills folder and in the project's `.claude`. */
    const change = (h: Host, files: Record<string, string | null>): void => {
      const under = (dir: string): Record<string, string | null> =>
        Object.fromEntries(Object.entries(files).map(([f, c]) => [`${dir}/${f}`, c]));
      applyFiles(skillsOf(h), under('tool'));
      applyFiles(join(projOf(h), '.claude'), under('commands'));
    };
    /** The same two folders on `h`, as paths with content. */
    const read = (h: Host, file: string): (string | undefined)[] =>
      [join(skillsOf(h), 'tool', file), join(projOf(h), '.claude', 'commands', file)].map((p) =>
        existsSync(p) ? readFileSync(p, 'utf8') : undefined,
      );
    /** The same two folders in origin. */
    const inOrigin = (file: string, claude = CLAUDE): (string | undefined)[] =>
      [`${SKILLS}/tool/${file}`, `${claude}/commands/${file}`].map((path) => {
        const isThere = gitOut(['ls-tree', 'main', '--', path], origin) !== '';
        return isThere ? gitOut(['show', `main:${path}`], origin) + '\n' : undefined;
      });
    const both = (content: string | undefined): (string | undefined)[] => [content, content];

    /** Run nomad and expect `status`; returns everything it printed. */
    const nomad = (h: Host, args: string[], status = 0): string => {
      const r = runNomad(h, args);
      expect(r.status, r.stdout + r.stderr).toBe(status);
      return r.stdout + r.stderr;
    };
    /** Make origin refuse the next pushes; returns how to undo that. */
    const refusePushes = (): (() => void) => {
      const hook = join(origin, 'hooks', 'pre-receive');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      return () => rmSync(hook);
    };

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'nomad-other-files-'));
      const world = makeWorld(tmp);
      origin = world.origin;
      a = world.makeHost('host-a');
      b = world.makeHost('host-b');
      pushUpstreamChange(origin, tmp, 'shared/settings.base.json', '{}\n', 'base');
      writeMap('p');
      change(a, { 'edit.md': '1\n', 'gone.md': '1\n', 'same.md': '1\n' });
      applyFiles(projOf(b), { 'README.md': 'x\n' });
      mkdirSync(b.claudeHome);
      nomad(a, ['push']);
      nomad(b, ['pull']);
    });

    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

    it("keeps the other machine's new, edited and deleted files, and pull brings them", () => {
      change(b, { 'new.md': 'b\n', 'edit.md': 'b\n', 'gone.md': null });
      nomad(b, ['push']);

      const said = nomad(a, ['push']);

      expect(inOrigin('new.md')).toEqual(both('b\n'));
      expect(inOrigin('edit.md')).toEqual(both('b\n'));
      expect(inOrigin('gone.md')).toEqual(both(undefined));
      expect(said).toContain("kept another machine's changes to 4 files; run `nomad pull`");
      expect(said).not.toContain('replaced');
      nomad(a, ['sync']);
      for (const file of ['new.md', 'edit.md', 'same.md']) {
        expect(read(a, file)).toEqual(read(b, file));
      }
      expect(inOrigin('same.md')).toEqual(both('1\n'));
    });

    it('sends a deletion made here, and the other machine gets it', () => {
      change(a, { 'gone.md': null });
      nomad(a, ['push']);
      expect(inOrigin('gone.md')).toEqual(both(undefined));
      nomad(b, ['pull']);
      expect(read(b, 'gone.md')).toEqual(both(undefined));
      expect(read(b, 'same.md')).toEqual(both('1\n'));
    });

    it('sends and names the file when both machines changed it', () => {
      change(b, { 'edit.md': 'b\n' });
      nomad(b, ['push']);
      change(a, { 'edit.md': 'a\n' });
      const said = nomad(a, ['push']);
      expect(inOrigin('edit.md')).toEqual(both('a\n'));
      expect(said).toContain('replaced 2 files that another machine may have changed');
      expect(said).toContain(`${SKILLS}/tool/edit.md`);
      expect(said).toContain(`${CLAUDE}/commands/edit.md`);
    });

    describe('the record', () => {
      it('does not move on a refused push, a leak, or a dry run', () => {
        const before = readFileSync(recordOf(a), 'utf8');
        const expectUnmoved = (): void => expect(readFileSync(recordOf(a), 'utf8')).toBe(before);
        // Built at runtime so no secret sits in this file.
        const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
        change(a, { 'edit.md': `tok=${secret}\n` });
        nomad(a, ['push', '--dry-run'], 5);
        expectUnmoved();
        nomad(a, ['push'], 5);
        expectUnmoved();
        change(a, { 'edit.md': '2\n' });
        nomad(a, ['push', '--dry-run']);
        nomad(a, ['pull', '--dry-run']);
        expectUnmoved();
        const allow = refusePushes();
        nomad(a, ['push'], 1);
        expectUnmoved();
        allow();
        // Nothing new to commit, and the commit above is still not sent.
        expect(nomad(a, ['push'])).toContain('commits an earlier push did not send');
        expectUnmoved();
        g(['push', '-q'], a.repo);
        nomad(a, ['push']);
        expect(readFileSync(recordOf(a), 'utf8')).not.toBe(before);
      });

      it.each<[string, Record<string, string | null>, Record<string, string | null>, unknown]>([
        ['an edit undone here', { 'edit.md': '2\n' }, { 'edit.md': '1\n' }, '1\n'],
        ['a second edit', { 'edit.md': '2\n' }, { 'edit.md': '3\n' }, '3\n'],
        ['a new file deleted here', { 'edit.md': '1\n', 'n.md': 'n\n' }, { 'n.md': null }, '1\n'],
        ['a deleted file restored here', { 'edit.md': null }, { 'edit.md': '1\n' }, '1\n'],
      ])('after a refused push, the next one sends %s', (_name, first, second, after) => {
        change(a, first);
        const allow = refusePushes();
        nomad(a, ['push'], 1);
        allow();
        change(a, second);
        // Undoing the only change leaves a commit that brings origin back to where it was.
        const said = nomad(a, ['push']);
        expect(said).not.toContain('replaced');
        expect(said).not.toContain("another machine's");
        expect(inOrigin('edit.md')).toEqual(both(after as string));
        expect(inOrigin('n.md')).toEqual(both(undefined));
        expect(gitOut(['rev-list', '--count', '@{u}..HEAD'], a.repo)).toBe('0');
      });
    });

    it('sends every file under the new name of a renamed project, and loses none here', () => {
      writeMap('q');
      const said = nomad(a, ['push']);
      expect(said).not.toContain("another machine's");
      expect(inOrigin('gone.md', 'shared/extras/q/.claude')).toEqual(both('1\n'));
      nomad(a, ['pull']);
      expect(read(a, 'gone.md')).toEqual(both('1\n'));
    });

    it('sends everything and deletes nothing to a new, empty sync repo', () => {
      const empty = join(tmp, 'empty.git');
      const repo = join(tmp, 'new-repo');
      g(['init', '-q', '-b', 'main', '--bare', empty], tmp);
      g(['clone', '-q', empty, repo], tmp);
      g(['config', 'user.email', 't@example.invalid'], repo);
      g(['config', 'user.name', 't'], repo);
      applyFiles(repo, {
        'path-map.json': readFileSync(join(a.repo, 'path-map.json'), 'utf8'),
        'shared/settings.base.json': '{}\n',
      });
      const moved: Host = { ...a, repo, env: { ...a.env, NOMAD_REPO: repo } };
      nomad(moved, ['push']);
      origin = empty;
      for (const file of ['edit.md', 'gone.md', 'same.md']) {
        expect(inOrigin(file)).toEqual(both('1\n'));
        expect(read(a, file)).toEqual(both('1\n'));
      }
    });
  },
);
