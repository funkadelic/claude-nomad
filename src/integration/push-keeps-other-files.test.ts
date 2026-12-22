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

// Each case, and the setup before it, chains several real nomad, git and gitleaks subprocesses.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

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

    /** Run nomad as on native Windows. Only the platform value is faked, not the file system. */
    const asWindows = (h: Host, ...args: string[]): string => {
      const script = "Object.defineProperty(process, 'platform', { value: 'win32' });";
      const preload = ['--import', `data:text/javascript,${encodeURIComponent(script)}`];
      const r = runNomad({ ...h, env: { ...h.env, USERPROFILE: h.home } }, args, preload);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return r.stdout + r.stderr;
    };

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

    it.each([[['push']], [['pull', 'push']]])(
      'never sends a file it held back once the project is not synced here any more: %s',
      (commands) => {
        const upstream = (path: string, text: string): void => {
          pushUpstreamChange(origin, tmp, path, text, 'change');
        };
        upstream(`${CLAUDE}/.gitignore`, 'secret\n');
        applyFiles(join(projOf(a), '.claude'), { secret: 'private\n' });
        expect(nomad(a, ['push'])).toContain('did not send 1 file');
        const projects = { p: { 'host-b': projOf(b) } };
        upstream('path-map.json', JSON.stringify({ projects, extras: { p: ['.claude'] } }));
        upstream(`${CLAUDE}/.gitignore`, '');
        applyFiles(skillsOf(a), { 'tool/edit.md': 'a\n' });
        for (const command of commands) nomad(a, [command]);
        expect(
          gitOut(['ls-tree', '-r', '--name-only', 'main', '--', CLAUDE], origin),
        ).not.toContain('secret');
      },
    );

    it('a dry run writes nothing and announces what the real push then does', () => {
      change(b, { 'edit.md': 'b\n', 'same.md': 'b\n' });
      nomad(b, ['push']);
      change(a, { 'edit.md': 'a\n', 'mine.md': 'a\n' });
      const dry = nomad(a, ['push', '--dry-run']);
      expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
      const real = nomad(a, ['push']);
      const about = (said: string): string[] =>
        said.split('\n').filter((l) => l.includes('another machine'));
      expect(about(real)).toHaveLength(2);
      const would = about(real).map((l) =>
        l
          .replace('copy replaced', 'copy would replace')
          .replace('kept another', 'would keep another')
          .replace('; run', '; push first, then run'),
      );
      expect(about(dry)).toEqual(would);
    });

    it('a dry run does not scan a file that would not be sent', () => {
      const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
      change(a, { '.env': `tok=${secret}\n` });
      expect(nomad(a, ['push', '--dry-run'])).toContain('nothing to scan');
      change(a, { 'mine.md': `tok=${secret}\n` });
      nomad(a, ['push', '--dry-run'], 5);
    });

    it('never sends what a .gitignore here keeps private after another machine drops it', () => {
      const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
      change(a, { '.gitignore': 'private.json\n', 'private.json': `tok=${secret}\n` });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      change(b, { '.gitignore': null });
      nomad(b, ['push']);
      expect(nomad(a, ['push', '--dry-run'])).toContain('nothing to scan');
      nomad(a, ['push']);
      expect(inOrigin('private.json')).toEqual(both(undefined));
      nomad(a, ['pull']);
      nomad(a, ['push']);
      expect(inOrigin('private.json')).toEqual(both(undefined));
    });

    it.each<[string, Record<string, string | null>, string[], string | undefined]>([
      ['drops', { '.gitignore': null }, ['pull', 'push'], undefined],
      ['deletes all with', { '.gitignore': null, 'same.md': null }, ['sync'], undefined],
      ['changes', { '.gitignore': 'other\n' }, ['push', 'pull', 'push'], 'other\n'],
    ])(
      'after another machine %s it, private files stay here and private',
      (_n, theirs, steps, rule) => {
        change(a, { '.gitignore': 'private.json\n', 'private.json': 'mine\n' });
        nomad(a, ['push']);
        nomad(b, ['pull']);
        change(b, theirs);
        nomad(b, ['push']);

        const said = steps.map((step) => nomad(a, [step]));

        expect(read(a, 'private.json')).toEqual(both('mine\n'));
        expect(read(a, '.gitignore')).toEqual(both('private.json\n'));
        expect(inOrigin('private.json')).toEqual(both(undefined));
        expect(inOrigin('.gitignore')).toEqual(both(rule));
        const pulled = said[steps.indexOf('pull')] ?? said[0];
        expect(pulled).toContain('kept these 2 .gitignore files as they are');
        // Push has nothing left to send the user to a pull for.
        expect(nomad(a, ['push'])).not.toContain("another machine's");
      },
    );

    it.each(['pull', 'pull --dry-run', 'push --dry-run'])(
      'a copy of a private file an older nomad left does not come back or go out (%s first)',
      (first) => {
        change(a, { '.gitignore': 'private.json\n' });
        nomad(a, ['push']);
        const old = { 'private.json': '1\n' };
        applyFiles(join(a.repo, SKILLS, 'tool'), old);
        applyFiles(join(a.repo, CLAUDE, 'commands'), old);
        nomad(b, ['pull']);
        change(b, { '.gitignore': null });
        nomad(b, ['push']);

        nomad(a, first.split(' '));
        nomad(a, ['sync']);

        expect(read(a, 'private.json')).toEqual(both(undefined));
        expect(inOrigin('private.json')).toEqual(both(undefined));
      },
    );

    it('a skill deleted there and edited here comes back whole on both machines', () => {
      const all = { 'tool/edit.md': 'a\n', 'tool/gone.md': '1\n', 'tool/same.md': '1\n' };
      applyFiles(skillsOf(b), { 'tool/edit.md': null, 'tool/gone.md': null, 'tool/same.md': null });
      nomad(b, ['push']);
      applyFiles(skillsOf(a), { 'tool/edit.md': 'a\n' });
      const said = nomad(a, ['push']);
      expect(said).toContain('sent 1 skill again that another machine had deleted');
      expect(said).toContain(`${SKILLS}/tool/edit.md`);
      for (const h of [a, b]) {
        nomad(h, ['pull']);
        for (const [file, text] of Object.entries(all)) {
          expect(readFileSync(join(skillsOf(h), file), 'utf8')).toBe(text);
        }
      }
    });

    it('a skill changed there and deleted here stays whole, until it is deleted after a pull', () => {
      applyFiles(skillsOf(b), { 'tool/edit.md': 'b\n' });
      nomad(b, ['push']);
      rmSync(join(skillsOf(a), 'tool'), { recursive: true });
      expect(nomad(a, ['push', '--dry-run'])).toContain(
        'would keep 1 skill in the sync repo that you deleted here',
      );
      expect(nomad(a, ['push'])).toContain('kept 1 skill in the sync repo that you deleted here');
      nomad(b, ['pull']);
      nomad(a, ['pull']);
      for (const h of [a, b]) {
        expect(readFileSync(join(skillsOf(h), 'tool', 'edit.md'), 'utf8')).toBe('b\n');
        expect(readFileSync(join(skillsOf(h), 'tool', 'same.md'), 'utf8')).toBe('1\n');
      }
      rmSync(join(skillsOf(a), 'tool'), { recursive: true });
      expect(nomad(a, ['push'])).not.toContain('you deleted');
      expect(gitOut(['ls-tree', '-r', 'main', '--', SKILLS], origin)).toBe('');
    });

    it('a skill that was only used here does not undo a new SKILL.md, and a leak claims nothing', () => {
      applyFiles(skillsOf(a), { 'tool/SKILL.md': '1\n' });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      applyFiles(skillsOf(b), { 'tool/SKILL.md': 'b\n', 'tool/edit.md': 'b\n' });
      nomad(b, ['push']);
      const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
      applyFiles(skillsOf(a), { 'tool/state.json': '1\n', 'tool/edit.md': `tok=${secret}\n` });
      expect(nomad(a, ['push'], 5)).not.toContain('replaced');
      applyFiles(skillsOf(a), { 'tool/edit.md': 'a\n' });
      expect(nomad(a, ['push'])).toContain(
        `replaced 1 file that another machine may have changed: ${SKILLS}/tool/edit.md`,
      );
      const inSkill = (file: string): string =>
        gitOut(['show', `main:${SKILLS}/tool/${file}`], origin);
      expect(['SKILL.md', 'edit.md', 'state.json'].map(inSkill)).toEqual(['b', 'a', '1']);
      nomad(a, ['pull']);
      expect(readFileSync(join(skillsOf(a), 'tool', 'SKILL.md'), 'utf8')).toBe('b\n');
      expect(nomad(a, ['push'])).not.toContain('another machine');
    });

    it('a pull stops on a damaged map with private copies, and goes on after its own advice', () => {
      const good = readFileSync(join(a.repo, 'path-map.json'), 'utf8');
      const copy = join(b.repo, SKILLS, 'tool');
      pushUpstreamChange(origin, tmp, 'path-map.json', '{', 'damage');
      g(['pull', '-q', '--rebase'], b.repo);
      applyFiles(copy, { '.gitignore': 'a.json\n', 'a.json': '1\n' });
      pushUpstreamChange(origin, tmp, 'path-map.json', good, 'repair');

      const said = nomad(b, ['pull'], 1);
      expect(said).toContain('could not parse path-map.json');
      expect(existsSync(join(copy, 'a.json'))).toBe(true);

      const advice = [...said.matchAll(/`(git [^`]+)`/g)].map(([, command]) => command);
      expect(advice).toHaveLength(2);
      for (const command of advice) {
        execFileSync(command, { cwd: b.repo, shell: true, stdio: 'ignore' });
      }
      expect(nomad(b, ['pull'])).toContain('removed 1 file that a .gitignore hides');
    });

    it('a push stops on conflict markers in the map with the steps for a stuck rebase', () => {
      writeFileSync(join(b.repo, 'path-map.json'), '<<<<<<< HEAD\n');
      mkdirSync(join(b.repo, '.git', 'rebase-merge'));
      expect(nomad(b, ['push'], 4)).toContain('mid-rebase');
    });

    it('a push into a repo that is mid-rebase removes nothing from it', () => {
      const folder = join(b.repo, SKILLS, 'tool');
      applyFiles(folder, { '.gitignore': 'a.json\n', 'a.json': '1\n' });
      mkdirSync(join(b.repo, '.git', 'rebase-merge'));
      expect(nomad(b, ['push', '--dry-run'], 4)).toContain('mid-rebase');
      expect(existsSync(join(folder, 'a.json'))).toBe(true);
    });

    it('a harmless change to a .gitignore still arrives', () => {
      change(a, { '.gitignore': 'private.json\n', 'private.json': 'mine\n' });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      change(b, { '.gitignore': 'private.json\nmore\n' });
      nomad(b, ['push']);
      expect(nomad(a, ['push'])).toContain("kept another machine's changes to 2 files");
      expect(nomad(a, ['pull', '--dry-run'])).not.toContain('would keep');
      expect(nomad(a, ['pull'])).not.toContain('kept this');
      expect(read(a, '.gitignore')).toEqual(both('private.json\nmore\n'));
      expect(read(a, 'private.json')).toEqual(both('mine\n'));
    });

    it('works the same for shared names on a native Windows path', () => {
      const theirs = (files: Record<string, string>): void =>
        Object.entries(files).forEach(([path, text]) =>
          pushUpstreamChange(origin, tmp, `shared/${path}`, text, 'theirs'),
        );
      theirs({ 'CLAUDE.md': '1\n', 'commands/x.md': '1\n' });
      asWindows(a, 'pull');
      theirs({ 'CLAUDE.md': '2\n', 'commands/x.md': '2\n', 'commands/new.md': '2\n' });

      expect(asWindows(a, 'push', '--dry-run')).toContain('would keep another machine');
      expect(asWindows(a, 'push')).toContain("kept another machine's changes to 2 files");

      const inMain = (path: string): string => gitOut(['show', `main:shared/${path}`], origin);
      for (const path of ['CLAUDE.md', 'commands/x.md', 'commands/new.md']) {
        expect(inMain(path)).toBe('2');
      }
      asWindows(a, 'pull');
      for (const path of ['CLAUDE.md', 'commands/x.md', 'commands/new.md']) {
        expect(readFileSync(join(a.claudeHome, path), 'utf8')).toBe('2\n');
        expect(inMain(path)).toBe('2');
      }
      expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
    });

    it('leaves a newer Windows shared file alone after a pull without path-map.json', () => {
      const theirs = (text: string): void =>
        pushUpstreamChange(origin, tmp, 'shared/commands/x.md', text, 'theirs');
      theirs('1\n');
      asWindows(a, 'pull');
      rmSync(join(a.repo, 'path-map.json'));
      theirs('2\n');
      asWindows(a, 'pull');
      expect(readFileSync(join(a.claudeHome, 'commands/x.md'), 'utf8')).toBe('2\n');
      g(['checkout', '-q', '--', 'path-map.json'], a.repo);
      theirs('3\n');
      asWindows(a, 'push');
      expect(gitOut(['show', 'main:shared/commands/x.md'], origin)).toBe('3');
    });

    it('a pull after such a push removes the unchanged files another machine deleted', () => {
      nomad(b, ['pull']);
      change(b, { 'edit.md': null, 'gone.md': null, 'same.md': null });
      nomad(b, ['push']);
      nomad(a, ['push']);
      expect(read(a, 'same.md')).toEqual(both('1\n'));
      expect(nomad(a, ['pull'])).toContain('another machine deleted: ');
      expect(existsSync(join(skillsOf(a), 'tool'))).toBe(false);
      expect(read(a, 'same.md')).toEqual(both(undefined));
      expect(nomad(a, ['push'])).not.toContain("another machine's");
    });

    it('a push that finds its commit waiting after a refusal does not say it replaced anything', () => {
      change(b, { 'edit.md': 'b\n' });
      nomad(b, ['push']);
      change(a, { 'edit.md': 'a\n' });
      const allow = refusePushes();
      expect(nomad(a, ['push'], 1)).not.toContain('replaced');
      allow();
      const said = nomad(a, ['push']);
      expect(said).toContain('commits an earlier push did not send');
      expect(said).not.toContain('replaced');
      expect(inOrigin('edit.md')).toEqual(both('b\n'));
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
        const said = nomad(a, ['push']);
        expect(said).toContain('commits an earlier push did not send');
        expect(said).not.toContain('replaced');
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
