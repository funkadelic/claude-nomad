import type * as nodeFs from 'node:fs';
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSelectionForPush } from '../commands/push/selection.ts';
import { HOST, manifestPath } from '../core/config.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitInit, gitOut, makeBareOrigin } from '../test-support/git.ts';
import { tmpIgnoresCase } from '../test-support/ignores-case.ts';
import { applyFiles, asOneFolder } from '../test-support/synced.ts';
import { knownFiles, readManifest, writeManifest } from './manifest.ts';
import { isBehind } from './remap.head.ts';
import { ownLinks } from './remap.linked.ts';
import { scanLocalOnly } from './remap.scan.ts';
import { remapPull, remapPush } from './remap.ts';
import { readSynced } from './synced-state.ts';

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
  vi.doUnmock('node:fs');
  vi.doUnmock('../commands/push/gitleaks.ts');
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

describe('a link to its own synced copy', () => {
  const own = (rel: string): string => join(repo, P, rel);
  /** Put a link to `target` at `rel`. A junction needs no extra rights on native Windows. */
  const linkTo = (rel: string, target = own(rel)): void => {
    rmSync(join(local, rel), { recursive: true, force: true });
    symlinkSync(target, join(local, rel), 'junction');
  };
  const isLink = (rel: string): boolean => lstatSync(join(local, rel)).isSymbolicLink();
  const text = (rel: string): string => readFileSync(join(local, rel), 'utf8');
  const forget = (): void => rmSync(manifestPath());

  describe.each([
    ['ordinary', false, () => undefined],
    ['full scan', true, () => undefined],
    ['first', false, forget],
  ])('%s push', (_what, full, prepare) => {
    it('keeps a linked folder and sends what changed through it', () => {
      linkTo('memory');
      prepare();
      push(full);
      expect([isLink('memory'), text('memory/a.md')]).toEqual([true, 'a\n']);
      here({ 'memory/a.md': 'edit\n', 'memory/new/n.md': 'n\n', 'memory/f.md': null });
      expect(push(full)).toEqual(['p']);
      const paths = ['memory/a.md', 'memory/new/n.md', 'memory/f.md', 'memory/d/x.md'];
      expect(paths.map(sent)).toEqual(['edit', 'n', undefined, 'x']);
      expect([isLink('memory'), text('memory/a.md')]).toEqual([true, 'edit\n']);
      expect(said).not.toMatch(/may have changed too|different here|found in the sync repo/);
      // The link is not in the way of the other sessions.
      here({ 's.jsonl': '1\n2\n' });
      expect(push(full)).toEqual(['p']);
      expect(sent('s.jsonl')).toBe('1\n2');
    });

    it('sends a deletion that leaves the linked folder empty, and keeps the folder', () => {
      linkTo('memory');
      here({ 'memory/a.md': null, 'memory/f.md': null, 'memory/d': null });
      prepare();
      expect(push(full)).toEqual(['p']);
      expect(sent('memory/a.md')).toBeUndefined();
      expect(existsSync(join(local, 'memory'))).toBe(true);
    });

    it('keeps a folder in a folder, and one linked over other links', () => {
      symlinkSync(own('memory/d'), join(root, 'hop'), 'junction');
      linkTo('memory/d', join(root, 'hop'));
      here({ 'memory/a.md': 'edit\n', 'memory/d/x.md': 'edit\n' });
      prepare();
      expect(push(full)).toEqual(['p']);
      expect(['memory/a.md', 'memory/d/x.md'].map(sent)).toEqual(['edit', 'edit']);
      expect(isLink('memory/d')).toBe(true);
    });

    // A link to a file needs extra rights on native Windows.
    it.skipIf(process.platform === 'win32')('keeps a linked file', () => {
      linkTo('memory/a.md');
      appendFileSync(join(local, 'memory/a.md'), 'more\n');
      prepare();
      expect(push(full)).toEqual(['p']);
      expect(['memory/a.md', 'memory/f.md'].map(sent)).toEqual(['a\nmore', 'file']);
      expect(isLink('memory/a.md')).toBe(true);
      rmSync(own('memory/a.md'));
      expect(push(full)).toEqual(['p']);
      expect(sent('memory/a.md')).toBeUndefined();
    });

    it('takes no old version made through the link for one that did not change', () => {
      here({ 'memory/a.md': 'second\n' });
      push();
      linkTo('memory');
      here({ 'memory/a.md': 'a\n', 's.jsonl': '1\n2\n' });
      prepare();
      push(full);
      expect([sent('memory/a.md'), text('memory/a.md')]).toEqual(['a', 'a\n']);
    });

    it('deletes nothing once the link is gone', () => {
      linkTo('memory');
      here({ 's.jsonl': '1\n2\n' });
      prepare();
      push(full);
      rmSync(join(local, 'memory'), { recursive: true });
      here({ 'memory/f.md': 'mine\n', 's.jsonl': '1\n2\n3\n' });
      push(full);
      expect(['memory/a.md', 'memory/f.md', 'memory/d/x.md'].map(sent)).toEqual(['a', 'mine', 'x']);
    });
  });

  it('still sends the deletion of a session when only linked files are left', () => {
    linkTo('memory');
    here({ 's.jsonl': null });
    push();
    expect([sent('s.jsonl'), sent('memory/a.md')]).toEqual([undefined, 'a']);
  });

  it('is not a hard link, of which a deletion still goes out', () => {
    rmSync(join(local, 'memory/a.md'));
    linkSync(own('memory/a.md'), join(local, 'memory/a.md'));
    push();
    here({ 'memory/a.md': null });
    push();
    expect(sent('memory/a.md')).toBeUndefined();
  });

  it('is not made anew anywhere, as native Windows can refuse links', async () => {
    linkTo('memory');
    here({ 'memory/a.md': 'edit\n' });
    symlinkSync(own('memory/d'), own('memory/ref'), 'junction');
    symlinkSync(join(root, 'nowhere'), own('memory/dead'), 'junction');
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => ({
      ...(await importOriginal<typeof nodeFs>()),
      symlinkSync: () => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      },
    }));
    const scanned: string[][] = [];
    let report: [] | null = [];
    vi.doMock('../commands/push/gitleaks.ts', () => ({
      scanStagedTree: (dir: string) => {
        const found = ['s.jsonl', 'memory/a.md', 'memory/f.md', 'memory/ref', 'memory/dead'];
        scanned.push(found.filter((rel) => existsSync(join(dir, P, rel))));
        return report;
      },
    }));
    const { remapPush: refused } = await import('./remap.ts');
    const { withheld, linked } = refused(freshTs(), {
      dryRun: true,
      deleted: [],
    });
    const { previewPushLeaks } = await import('../commands/push/preview.ts');
    const map = { projects: { p: { [HOST]: join(root, 'proj') } } };
    expect(previewPushLeaks(map, { withheld, linked }).verdictRow).toContain('no leaks');
    // Of the linked files, only what changed is new to the other machines.
    expect(scanned).toEqual([['s.jsonl', 'memory/a.md', 'memory/ref', 'memory/dead']]);
    writeFileSync(own('memory/big.bin'), '');
    truncateSync(own('memory/big.bin'), 101 * 1024 * 1024);
    const big = { withheld, linked: [`${P}/memory/big.bin`] };
    expect(() => previewPushLeaks(map, big)).toThrow(`Too big:\n  ${big.linked[0]} (101 MiB)`);
    // What the scan says comes first, as in the push.
    const { exitCode } = process;
    report = null;
    expect(previewPushLeaks(map, big).verdictRow).toContain('scan failed');
    process.exitCode = exitCode;
    report = [];
    // The pull of a sync replaces the link first.
    const synced = { ...readSynced(repo), isPulledFirst: true };
    expect(previewPushLeaks(map, { ...big, synced }).leak).toBe(false);
    expect(refused(freshTs(), { deleted: [] }).pushed).toEqual(['p']);
    expect(text('memory/a.md')).toBe('edit\n');
  });

  it('keeps edits when the link is spelled differently on a disk that ignores case', async () => {
    linkTo('memory');
    renameSync(join(local, 'memory'), join(local, 'Memory'));
    applyFiles(own('memory'), { 'a.md': 'edit\n', 'new.md': 'new\n' });
    mkdirSync(own('memory/empty'));
    if (!tmpIgnoresCase) {
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const inRepo = await asOneFolder(own('Memory'), own('memory'))(importOriginal);
        const all = <T>(): Promise<T> => Promise.resolve(inRepo as T);
        return asOneFolder(join(local, 'memory'), join(local, 'Memory'))(all);
      });
    }
    const { remapPush: fresh } = await import('./remap.ts');
    expect(fresh(freshTs(), { deleted: [] }).linked).toEqual([
      `${P}/memory/a.md`,
      `${P}/memory/new.md`,
    ]);
    expect(readFileSync(own('memory/a.md'), 'utf8')).toBe('edit\n');
    expect(['memory/new.md', 'memory/empty'].map((rel) => existsSync(own(rel)))).toEqual([
      true,
      true,
    ]);
  });

  it('gets no record, and an ordinary push of an unchanged one sends nothing', () => {
    linkTo('memory');
    expect(push()).toEqual([]);
    expect(Object.keys(readManifest(manifestPath())!.files)).toEqual([join(local, 's.jsonl')]);
  });

  it('counts only in the memory folder, as sessions can be dropped', () => {
    here({ 'subagents/x.md': 'x\n', 'memory/a.md': 'edit\n' });
    push();
    // Another folder, where the disk tells the two names apart.
    const rest = tmpIgnoresCase ? ['subagents'] : ['subagents', 'Memory'];
    for (const rel of [...rest, 'memory/d']) linkTo(rel);
    expect(ownLinks(local, own(''))).toEqual([join('memory', 'd')]);
    linkTo('');
    expect(ownLinks(local, own(''))).toEqual([]);
  });

  it('counts only in the memory folder on a drive that has no file numbers', async () => {
    here({ 'subagents/x.md': 'x\n' });
    push();
    for (const rel of ['subagents', 'memory']) linkTo(rel);
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof nodeFs>();
      const lstatSync = (...args: Parameters<typeof actual.lstatSync>): unknown => {
        const st = actual.lstatSync(...args);
        return st && Object.assign(st, { ino: typeof st.ino === 'bigint' ? 0n : 0 });
      };
      return { ...actual, lstatSync };
    });
    const { ownLinks: found } = await import('./remap.linked.ts');
    expect(found(local, own(''))).toEqual(['memory']);
  });

  it('is replaced by a pull, and a deletion after that goes out', () => {
    linkTo('memory');
    here({ 'memory/a.md': 'edit\n' });
    push();
    there((dir) => applyFiles(dir, { 'memory/f.md': 'theirs\n' }));
    pull();
    expect([isLink('memory'), text('memory/a.md')]).toEqual([false, 'edit\n']);
    here({ 'memory/d/x.md': null, 's.jsonl': '1\n2\n' });
    push();
    expect(['memory/a.md', 'memory/f.md', 'memory/d/x.md'].map(sent)).toEqual([
      'edit',
      'theirs',
      undefined,
    ]);
  });

  it('sends an earlier version put back through it, also after a pull', () => {
    here({ 'memory/a.md': 'second\n' });
    push();
    linkTo('memory');
    push();
    here({ 'memory/a.md': 'a\n' });
    pull();
    expect(isLink('memory')).toBe(false);
    push();
    expect([sent('memory/a.md'), text('memory/a.md')]).toEqual(['a', 'a\n']);
  });

  it('is not named for a file that git ignores, but for one staged before', () => {
    linkTo('memory');
    here({ 'memory/.gitignore': '*.priv\n', 'memory/x.priv': 'x\n', 'memory/y.priv': 'y\n' });
    push();
    here({ 's.jsonl': '1\n2\n' });
    // What a stopped push left beside the linked folder is not behind the link either.
    applyFiles(own(''), { 'left.jsonl': '1\n' });
    const { linked } = remapPush(freshTs(), { dryRun: true });
    expect(linked).toEqual([]);
    g(['add', '-f', '--', `${P}/memory/y.priv`], repo);
    expect(remapPush(freshTs(), { dryRun: true }).linked).toEqual([`${P}/memory/y.priv`]);
  });

  it('counts for a file recorded in another spelling only if the disk says so', () => {
    const [one, other] = [join(root, 'l.md'), join(root, 'L.md')];
    applyFiles(root, { 'l.md': '' });
    if (!tmpIgnoresCase) {
      expect(isBehind(join(other, 'x'), [one])).toBe(false);
      linkSync(one, other);
    }
    expect(isBehind(join(other, 'x'), [one])).toBe(true);
    linkSync(one, join(root, 'other.md'));
    expect(isBehind(join(root, 'other.md', 'x'), [one])).toBe(false);
  });
});
