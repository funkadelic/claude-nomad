import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSelectionForPush } from '../commands/push/selection.ts';
import { HOST, manifestPath } from '../core/config.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitInit, gitOut, makeBareOrigin } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { knownFiles, readManifest, writeManifest } from './manifest.ts';
import { scanLocalOnly } from './remap.scan.ts';
import { remapPull, remapPush } from './remap.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.

const P = 'shared/projects/p';

let root: string;
let repo: string;
/** This machine's session folder of project `p`. */
let local: string;
let said: string;
let runs = 0;
/** Each run saves its backups apart, as a real one does. */
const freshTs = (): string => `20261224-${String(++runs).padStart(6, '0')}`;

const here = (files: Record<string, string | null>): void => applyFiles(local, files);
/** Put a link at `rel` in the folder `dir`, in place of what is there. */
const link = (target: string, rel: string, dir = local): void => {
  rmSync(join(dir, rel), { recursive: true, force: true });
  symlinkSync(target, join(dir, rel));
};
const commit = (): void => {
  g(['add', '-A'], repo);
  g(['commit', '-q', '--allow-empty', '-m', 'sync'], repo);
  g(['push', '-q', '-u', 'origin', 'HEAD:main'], repo);
};
/** Another machine syncs what `edit` does to the project's repo folder. */
const there = (edit: (dir: string) => void): void => {
  edit(join(repo, P));
  commit();
};
/** What the sync repo's last commit has at `rel`. */
const sent = (rel: string): string | undefined => {
  const path = `${P}/${rel}`;
  const isThere = gitOut(['ls-tree', 'HEAD', '--', path], repo) !== '';
  return isThere ? gitOut(['show', `HEAD:${path}`], repo) : undefined;
};
/** Push as `nomad push` does it for sessions, first as a dry run; returns the projects sent. */
const push = (full = false): string[] => {
  const old = readManifest(manifestPath());
  said = '';
  const sel = loadSelectionForPush(join(repo, 'path-map.json'), old, 'v', 'c', full);
  const opts = { selection: sel.selection, deleted: sel.deleted, old };
  const { wouldPush } = remapPush(freshTs(), { ...opts, dryRun: true });
  const { pushed, settle } = remapPush(freshTs(), opts);
  expect(wouldPush).toEqual(pushed);
  commit();
  settle!(sel.newManifest, new Map());
  writeManifest(manifestPath(), sel.newManifest);
  return pushed;
};
const pull = (dryRun = false): void => {
  said = '';
  remapPull(freshTs(), { dryRun });
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nomad-session-links-'));
  repo = join(root, 'claude-nomad');
  const project = join(root, 'proj');
  local = join(root, '.claude', 'projects', encodePath(project));
  mkdirSync(join(repo, P), { recursive: true });
  mkdirSync(local, { recursive: true });
  gitInit(repo);
  g(['remote', 'add', 'origin', makeBareOrigin(root)], repo);
  vi.stubEnv('HOME', root);
  vi.stubEnv('NOMAD_REPO', repo);
  for (const how of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, how).mockImplementation((line) => {
      said += `${String(line)}\n`;
    });
  }
  const map = { projects: { p: { [HOST]: project } } };
  applyFiles(repo, { 'path-map.json': JSON.stringify(map) });
  commit();
  here({ 's.jsonl': '1\n', 'memory/a.md': 'a\n', 'memory/f.md': 'file\n', 'memory/d/x.md': 'x\n' });
  push();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// Links need extra rights on native Windows.
describe.skipIf(process.platform === 'win32')('links in session folders', () => {
  describe('push', () => {
    it.each([false, true])('sends a link as it is (full scan: %s)', (full) => {
      link('a.md', 'memory/l.md');
      expect(push(full)).toEqual(['p']);
      expect(sent('memory/l.md')).toBe('a.md');
      expect(said).not.toContain('does not send');
      expect(push()).toEqual([]);
      rmSync(join(local, 'memory/l.md'));
      push();
      expect(sent('memory/l.md')).toBeUndefined();
    });

    it.each([false, true])('sends the full path of a link that leads out (full: %s)', (full) => {
      const outside = join(root, 'outside.md');
      applyFiles(root, { 'outside.md': 'private\n' });
      link(relative(join(local, 'memory'), outside), 'memory/l.md');
      push(full);
      expect(sent('memory/l.md')).toBe(outside);
      expect(push()).toEqual([]);
    });

    const DEAD = [
      ['nothing', 'nowhere'],
      ['itself', 'f.md'],
      ['its own folder', '.'],
      ['a folder above it', '..'],
      ['the root folder', '/'],
    ];
    describe.each([false, true])('full scan: %s', (full) => {
      it.each(DEAD)('keeps the synced file where a link leads to %s', (_what, target) => {
        link(target, 'memory/f.md');
        here({ 's.jsonl': '1\n2\n' });
        expect(push(full)).toEqual(['p']);
        expect([sent('memory/f.md'), sent('s.jsonl')]).toEqual(['file', '1\n2']);
        expect(said).toContain(`push does not send 1 session link: ${join(local, 'memory/f.md')}.`);
        // Still known, so that deleting the link goes out as the deletion it is.
        rmSync(join(local, 'memory/f.md'));
        push(full);
        expect(sent('memory/f.md')).toBeUndefined();
      });

      it('leaves out dead links in the project folder itself', () => {
        link('nowhere', 'l.jsonl');
        link('nowhere', 'm.jsonl');
        link('nowhere', 'x.lock');
        link('memory/..', 'up');
        push(full);
        expect(['l.jsonl', 'x.lock', 'up'].map(sent)).toEqual([undefined, undefined, undefined]);
        // `up` may be a folder.
        const named = ['l.jsonl', 'm.jsonl', 'up'].map((name) => join(local, name)).join(', ');
        expect(said).toContain(`push does not send 3 session links: ${named}.`);
      });

      it('keeps a folder whose link cannot be reached for a while', () => {
        const disk = join(root, 'disk');
        renameSync(join(local, 'memory'), disk);
        link(disk, 'memory');
        appendFileSync(join(disk, 'a.md'), 'more\n');
        push();
        renameSync(disk, `${disk}-off`);
        push(full);
        expect(said).toContain(`push does not send 1 session link: ${join(local, 'memory')}.`);
        expect(sent('memory/a.md')).toBe('a\nmore');
        expect(sent('memory/d/x.md')).toBe('x');
        renameSync(`${disk}-off`, disk);
        appendFileSync(join(disk, 'a.md'), 'again\n');
        push();
        expect(sent('memory/a.md')).toBe('a\nmore\nagain');
      });
    });

    it.each([false, true])('never deletes a file that was only pulled (full: %s)', (full) => {
      there((dir) => applyFiles(dir, { 'memory/new/q.md': 'q\n' }));
      pull();
      link('nowhere', 'memory/new');
      here({ 's.jsonl': '1\n2\n' });
      push(full);
      rmSync(join(local, 'memory/new'));
      here({ 's.jsonl': '1\n2\n3\n' });
      push(full);
      expect(sent('memory/new/q.md')).toBe('q');
    });

    it.each([
      ['a file', 'memory/f.md', 'memory/f.md'],
      ['a folder', 'memory/d', 'memory/d/x.md'],
    ])('names a pull that puts %s back for a dead link, and that does', (_what, rel, file) => {
      link('nowhere', rel);
      push();
      expect(said).toContain('Or run `nomad pull`');
      pull();
      push();
      expect(lstatSync(join(local, file)).isFile()).toBe(true);
      expect(sent(file)).toBe(readFileSync(join(local, file), 'utf8').trim());
    });

    it('keeps a newer version when a link that leads out did not change here', () => {
      applyFiles(root, { 'outside.md': 'private\n' });
      link(relative(join(local, 'memory'), join(root, 'outside.md')), 'memory/l.md');
      push();
      there((dir) => applyFiles(dir, { 'memory/l.md': 'theirs\n' }));
      push(true);
      expect(sent('memory/l.md')).toBe('theirs');
    });

    describe.each([false, true])('a folder that becomes part of a circle (full: %s)', (full) => {
      it('keeps the files behind an older link to it', () => {
        here({ 'memory/A/a.md': 'a\n', 'memory/B/d/k.md': 'k\n' });
        link('../B', 'memory/A/lb');
        push();
        expect(sent('memory/A/lb/d/k.md')).toBe('k');
        renameSync(join(local, 'memory/B/d'), join(root, 'saved'));
        link('../A', 'memory/B/d');
        here({ 's.jsonl': '1\n2\n' });
        push();
        expect(sent('memory/A/lb/d/k.md')).toBe('k');
        expect(said).not.toContain('does not send');
        rmSync(join(local, 'memory/B/d'));
        renameSync(join(root, 'saved'), join(local, 'memory/B/d'));
        here({ 's.jsonl': '1\n2\n3\n' });
        push(full);
        expect(sent('memory/B/d/k.md')).toBe('k');
        // A full scan sends the link itself.
        expect(sent(full ? 'memory/A/lb' : 'memory/A/lb/d/k.md')).toBe(full ? '../B' : 'k');
      });
    });

    it('sends a link below a linked folder with the path it really leads to', () => {
      applyFiles(root, { 'out/ext/n.md': 'n\n', 'out/x.md': 'private\n' });
      here({ 'memory/x.md': 'unrelated\n' });
      symlinkSync('../x.md', join(root, 'out/ext/l.md'));
      link(join(root, 'out/ext'), 'memory/ext');
      push();
      expect(sent('memory/ext/l.md')).toBe(join(realpathSync(root), 'out/x.md'));
      expect(push()).toEqual([]);
    });

    it('ends when two folders link to each other', () => {
      here({ 'x/x.md': 'x\n', 'y/y.md': 'y\n' });
      link('../y', 'x/l');
      link('../x', 'y/l');
      push();
      expect(sent('x/x.md')).toBe('x');
      expect(said).not.toContain('does not send');
    });

    it('says nothing about a dead link the sync repo has too', () => {
      there((dir) => link('/nonexistent/x.md', 'memory/l.md', dir));
      pull();
      expect(readlinkSync(join(local, 'memory/l.md'))).toBe('/nonexistent/x.md');
      expect(push()).toEqual([]);
      push(true);
      expect(said).not.toContain('does not send');
      expect(sent('memory/l.md')).toBe('/nonexistent/x.md');
      link('nowhere', 'memory/l.md');
      push();
      expect(said).toContain('push does not send 1 session link');
      expect(sent('memory/l.md')).toBe('/nonexistent/x.md');
    });
  });

  describe('pull', () => {
    it('brings links that work here, dead ones and one to itself, and records them', () => {
      there((dir) => {
        link('a.md', 'memory/l.md', dir);
        link('nowhere', 'memory/n.md', dir);
        link('self.md', 'memory/self.md', dir);
      });
      pull();
      expect(readFileSync(join(local, 'memory/l.md'), 'utf8')).toBe('a\n');
      expect(readlinkSync(join(local, 'memory/self.md'))).toBe('self.md');
      expect(said).not.toContain('could not record');
      expect(knownFiles(readManifest(manifestPath()))[join(local, 'memory/l.md')].size).toBe(2);
      const head = gitOut(['rev-parse', `HEAD:${P}`], repo);
      push();
      expect(gitOut(['rev-parse', `HEAD:${P}`], repo)).toBe(head);
    });

    it('records a link that works here and leads nowhere in the sync repo', () => {
      here({ 'only-here.txt': 'mine\n' });
      there((dir) => link('../only-here.txt', 'memory/l.md', dir));
      pull();
      expect(said).not.toContain('could not record');
      expect(knownFiles(readManifest(manifestPath()))[join(local, 'memory/l.md')].size).toBe(5);
    });

    it.each([
      ['a link', (dir: string) => link('a.md', 'memory/f.md', dir), 'a link'],
      ['a dead link', (dir: string) => link('nowhere', 'memory/f.md', dir), 'a link'],
      [
        'a folder',
        (dir: string) => applyFiles(dir, { 'memory/f.md': null, 'memory/f.md/n.md': 'n' }),
        'a folder',
      ],
    ])('leaves a file that became %s alone and brings the rest', (_what, edit, kind) => {
      there((dir) => {
        edit(dir);
        applyFiles(dir, { 'memory/z.md': 'new\n' });
      });
      const file = join(local, 'memory/f.md');
      for (const dryRun of [true, false]) {
        pull(dryRun);
        expect(said).toContain(
          `pull leaves ${file} as it is: it is a file here and ${kind} in the sync repo`,
        );
      }
      expect(lstatSync(file).isFile()).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('file\n');
      expect(readFileSync(join(local, 'memory/z.md'), 'utf8')).toBe('new\n');

      // Not changed here, so no push puts it back in place of the other machine's.
      const head = gitOut(['rev-parse', `HEAD:${P}`], repo);
      push();
      push(true);
      expect(gitOut(['rev-parse', `HEAD:${P}`], repo)).toBe(head);
      expect(said).toContain(
        `kept 1 path in the sync repo that is another kind here (file, folder or link): ${P}/memory/f.md.`,
      );
      expect(said).not.toContain('The next pull replaces');

      renameSync(file, join(root, 'aside'));
      pull();
      expect(said).not.toContain('pull leaves');
      expect(lstatSync(file).isFile()).toBe(false);
    });

    it.each([
      ['link', (dir: string) => link('a.md', 'memory/d', dir)],
      ['file', (dir: string) => applyFiles(join(dir, 'memory'), { 'd/x.md': null, d: 'file\n' })],
    ])('leaves a folder that became a %s alone, with what is only here', (kind, edit) => {
      here({ 'memory/d/only.md': 'mine\n' });
      there(edit);
      pull(true);
      pull();
      expect(said).toContain(`it is a folder here and a ${kind} in the sync repo`);
      expect(readFileSync(join(local, 'memory/d/only.md'), 'utf8')).toBe('mine\n');
      expect(scanLocalOnly()).toBe(2);
      push(true);
      expect(said).toContain('may have changed too');
      expect(said).not.toMatch(/another kind|The next pull replaces/);
    });

    it.each([
      ['file', 'memory/l.md'],
      ['folder', 'memory/l.md/n.md'],
    ])('says that the next pull puts a %s in place of a link here, which it does', (_what, rel) => {
      link('a.md', 'memory/l.md');
      push();
      there((dir) => applyFiles(dir, { 'memory/l.md': null, [rel]: 'theirs\n' }));
      push(true);
      expect(said).toContain(`different here: ${P}/memory/l.md. `);
      expect(said).toContain('The next pull replaces it');
      expect(said).not.toContain('another kind');
      pull();
      expect(readFileSync(join(local, rel), 'utf8')).toBe('theirs\n');
    });

    it('names a folder that became a link once when a push looks at all files', () => {
      here({ 'memory/d/y.md': 'y\n' });
      push();
      there((dir) => link('a.md', 'memory/d', dir));
      push(true);
      expect(said).toContain(`another kind here (file, folder or link): ${P}/memory/d.`);
    });

    it('never writes through a link that was here', () => {
      applyFiles(root, { 'outside.md': 'mine\n' });
      there((dir) => link(join(root, 'outside.md'), 'memory/l.md', dir));
      pull();
      there((dir) => applyFiles(dir, { 'memory/l.md': 'theirs\n' }));
      pull();
      expect(readFileSync(join(local, 'memory/l.md'), 'utf8')).toBe('theirs\n');
      expect(readFileSync(join(root, 'outside.md'), 'utf8')).toBe('mine\n');
      expect(existsSync(join(local, 's.jsonl'))).toBe(true);
    });
  });
});
