import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  SKILLS,
  a,
  asWindows,
  b,
  both,
  change,
  inOrigin,
  nomad,
  origin,
  projOf,
  read,
  recordOf,
  refusePushes,
  skillsOf,
  tmp,
  useOrigin,
  writeMap,
  useTwoHosts,
  canPush,
} from '../test-support/two-hosts.ts';
import type { Host } from '../test-support/world.ts';
import { itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('two machines that push without pulling first', () => {
  useTwoHosts();

  it('a skill changed there and deleted here stays whole, until it is deleted after a pull', () => {
    applyFiles(skillsOf(b), { 'tool/edit.md': 'b\n', 'other/SKILL.md': '1\n' });
    nomad(b, ['push']);
    applyFiles(skillsOf(a), { 'other/SKILL.md': '1\n' });
    nomad(a, ['push']);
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
    expect(gitOut(['ls-tree', '-r', 'main', '--', SKILLS], origin)).toContain('other/SKILL.md');
    expect(gitOut(['ls-tree', '-r', 'main', '--', `${SKILLS}/tool`], origin)).toBe('');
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

  itOffWindows(
    'a pull after such a push removes the unchanged files another machine deleted',
    () => {
      applyFiles(skillsOf(a), { 'other/SKILL.md': '1\n' });
      applyFiles(join(projOf(a), '.claude'), { 'other.md': '1\n' });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      change(b, { 'edit.md': null, 'gone.md': null, 'same.md': null });
      nomad(b, ['push']);
      nomad(a, ['push']);
      expect(read(a, 'same.md')).toEqual(both('1\n'));
      expect(nomad(a, ['pull'])).toContain('another machine deleted: ');
      expect(existsSync(join(skillsOf(a), 'tool'))).toBe(false);
      expect(read(a, 'same.md')).toEqual(both(undefined));
      expect(nomad(a, ['push'])).not.toContain("another machine's");
    },
  );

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

    itOffWindows.each<
      [string, Record<string, string | null>, Record<string, string | null>, unknown]
    >([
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

  itOffWindows(
    'sends every file under the new name of a renamed project, and loses none here',
    () => {
      writeMap('q');
      const said = nomad(a, ['push']);
      expect(said).not.toContain("another machine's");
      expect(inOrigin('gone.md', 'shared/extras/q/.claude')).toEqual(both('1\n'));
      nomad(a, ['pull']);
      expect(read(a, 'gone.md')).toEqual(both('1\n'));
    },
  );

  itOffWindows('sends everything and deletes nothing to a new, empty sync repo', () => {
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
    useOrigin(empty);
    for (const file of ['edit.md', 'gone.md', 'same.md']) {
      expect(inOrigin(file)).toEqual(both('1\n'));
      expect(read(a, file)).toEqual(both('1\n'));
    }
  });
});
