import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { encodePath } from '../core/utils.json.ts';
import { gitOut } from '../test-support/git.ts';
import { tmpIgnoresCase } from '../test-support/ignores-case.ts';
import {
  applyFiles,
  asOneFolder,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';
import { buildManifest, hashFile, type ManifestEntry } from './manifest.ts';
import { headReader } from './remap.head.ts';
import { applyMirror } from './remap.mirror.ts';
import { neverSent, ownCopies, staleCopies } from './remap.own.ts';
import { applySelective } from './remap.selective.ts';
import type { RemapPullPreviewEvent } from './remap.ts';
import { blobsHere } from './remap.theirs.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let tmp: string;
let w: SyncedWorld;
/** The project's session folder on this machine, and in the sync repo. */
let local: string;
let synced: string;

const here = (files: Record<string, string | null>): void => applyFiles(local, files);
const copies = (files: Record<string, string | null>): void => applyFiles(synced, files);
let runs = 0;
/** Loaded late, as the host name is read once. Each run has its own backup folder. */
const pull = async (): Promise<unknown> => (await import('./remap.ts')).remapPull(`ts-${++runs}`);
const read = (rel: string, dir = local): string => readFileSync(join(dir, rel), 'utf8');

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-own-copies-'));
  w = makeSyncedWorld(tmp);
  vi.spyOn(console, 'log').mockReturnValue(undefined);
  local = join(w.home, '.claude', 'projects', encodePath(w.proj));
  synced = join(w.repo, 'shared', 'projects', 'p');
  copies({ 'memory/n.md': 'n\n' });
  w.commit();
  here({ 'memory/n.md': 'n\n', 'memory/x.md': 'mine\n' });
  copies({ 'memory/.gitignore': '*\n', 'memory/x.md': 'old\n' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe('a pull and the copies no commit has', () => {
  it('keeps the file here, puts back a missing one, and takes what a commit has', async () => {
    here({ 'memory/n.md': 'edit\n', 'memory/.gitignore': 'z\n', 'memory/d.md/in.md': 'in\n' });
    copies({ 'memory/y.md': 'only one\n', 'memory/d.md': 'old\n' });
    await pull();
    expect(read('memory/x.md')).toBe('mine\n');
    expect(read('memory/y.md')).toBe('only one\n');
    expect(read('memory/n.md')).toBe('n\n');
    // The one here would open the files.
    expect(read('memory/.gitignore')).toBe('*\n');
    expect(read('memory/d.md/in.md')).toBe('in\n');
  });

  it('names the files it would keep in a dry run', async () => {
    here({ 'memory/same.md': 'same\n' });
    copies({ 'memory/same.md': 'same\n' });
    const { remapPull } = await import('./remap.ts');
    const rows: string[] = [];
    const onPreview = (e: RemapPullPreviewEvent): number =>
      rows.push(e.kind === 'note' ? e.text : e.kind);
    remapPull('ts', { dryRun: true, onPreview });
    const [row, note, ...rest] = rows;
    expect([row, rest]).toEqual(['overwrite', []]);
    expect(note).toBe(
      `but keep 1 file you changed here: ${join(realpathSync(join(local, 'memory')), 'x.md')}`,
    );
    here({ 'memory/x.md': 'old\n' });
    rows.length = 0;
    remapPull('ts', { dryRun: true, onPreview });
    expect(rows).toEqual(['overwrite']);
    // `nomad diff` shows what it can.
    writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
    remapPull('ts', { dryRun: true, onPreview });
    expect(rows).toEqual(['overwrite', 'overwrite']);
  });

  it('stops when git cannot say what is in a commit', async () => {
    writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
    await expect(pull()).rejects.toThrow(/git could not say which files .* are in a commit/);
    expect(read('memory/x.md')).toBe('mine\n');
    // Without a git repo there is nothing to ask.
    rmSync(join(w.repo, '.git'), { recursive: true, force: true });
    expect(ownCopies(synced, headReader(w.repo))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'also names a file it cannot read in a dry run',
    async () => {
      copies({ 'memory/x.md': 'olds\n' });
      chmodSync(join(local, 'memory', 'x.md'), 0);
      const { remapPull } = await import('./remap.ts');
      const rows: RemapPullPreviewEvent['kind'][] = [];
      remapPull('ts', { dryRun: true, onPreview: (e) => rows.push(e.kind) });
      expect(rows).toEqual(['overwrite', 'note']);
    },
  );

  // Git on native Windows may not be allowed to make links.
  describe.skipIf(process.platform === 'win32')('with links here', () => {
    const link = (target: string, rel: string): void => {
      rmSync(join(local, rel), { recursive: true, force: true });
      symlinkSync(target, join(local, rel));
    };

    it('keeps a link that took the place of the file, but no broken one', async () => {
      copies({ 'memory/y.md': 'old\n' });
      writeFileSync(join(tmp, 'notes.md'), 'linked\n');
      link(join(tmp, 'notes.md'), 'memory/x.md');
      link(join(tmp, 'nowhere'), 'memory/y.md');
      await pull();
      expect(readlinkSync(join(local, 'memory', 'x.md'))).toBe(join(tmp, 'notes.md'));
      expect(read('memory/y.md')).toBe('old\n');
    });

    it('takes the files from a linked folder, which it replaces', async () => {
      const notes = join(tmp, 'notes');
      renameSync(join(local, 'memory'), notes);
      applyFiles(notes, { 'sub/y.md': 'mine too\n', 'sub/d.md/in.md': 'in\n' });
      symlinkSync('../n.md', join(notes, 'sub', 'z.md'));
      copies({ 'memory/sub/y.md': 'old\n', 'memory/sub/z.md': 'old\n' });
      copies({ 'memory/sub/d.md': 'old\n' });
      symlinkSync(notes, join(local, 'memory'));
      await pull();
      expect(lstatSync(join(local, 'memory')).isDirectory()).toBe(true);
      expect(read('memory/x.md')).toBe('mine\n');
      expect(read('memory/sub/y.md')).toBe('mine too\n');
      expect(read('memory/sub/d.md/in.md')).toBe('in\n');
      expect(readlinkSync(join(local, 'memory', 'sub', 'z.md'))).toBe('../n.md');
      expect(read('x.md', notes)).toBe('mine\n');
    });

    it('takes the only file when a link here leads to the copy', async () => {
      link(join(synced, 'memory', 'x.md'), 'memory/x.md');
      await pull();
      expect(lstatSync(join(local, 'memory', 'x.md')).isFile()).toBe(true);
      link(join(synced, 'memory'), 'memory');
      await pull();
      expect(lstatSync(join(local, 'memory')).isDirectory()).toBe(true);
      expect(read('memory/x.md')).toBe('old\n');
      expect(read('memory/x.md', synced)).toBe('old\n');
    });
  });
});

describe('staleCopies', () => {
  const X = join('memory', 'x.md');
  const entry = (hash = '', mtime = 0): ManifestEntry => ({ size: 5, mtime, hash });
  const ask = (record: ManifestEntry = entry()): string[] => {
    const known = { [join(local, X)]: record, [join(local, 'top.jsonl')]: record };
    return staleCopies(w.repo, dirname(synced), new Map([[local, 'p']]), known, (abs) => abs);
  };

  it('names a recorded file whose copy is another version, but no `.gitignore`', () => {
    here({ 'memory/.gitignore': 'z\n', 'memory/same.md': 'same\n', 'memory/n.md': 'edit\n' });
    copies({ 'memory/same.md': 'same\n' });
    expect(ask()).toEqual([join(local, X)]);
    here({ 'memory/new.md': 'mine\n' });
    copies({ 'memory/new.md': 'old\n' });
    // Push copies a file it has no record of anyway.
    expect(ask()).toEqual([join(local, X)]);
    rmSync(join(local, X));
    linkSync(join(synced, X), join(local, X));
    expect(ask()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops at a file it cannot read only if push would send another version',
    () => {
      const abs = join(local, X);
      const { mtimeMs } = statSync(abs);
      const copy = join(synced, X);
      const unchanged = entry(hashFile(copy), mtimeMs);
      const other = entry('other', mtimeMs);
      chmodSync(abs, 0);
      try {
        expect(ask(unchanged)).toEqual([]);
        expect(() => ask(other)).toThrow(/^could not read .*x\.md, and the sync repo folder has/);
        // Directly in the session folder, a rule has no effect.
        here({ '.gitignore': '*\n' });
        expect(() => ask(other)).toThrow(/^could not read/);
        here({ 'memory/.gitignore': 'x.md\n' });
        expect(ask(other)).toEqual([]);
        here({ 'memory/.gitignore': null });
        // Push finds these changed by itself, and reads them.
        expect(ask(entry('other', 1))).toEqual([]);
        expect(ask({ ...other, size: 4 })).toEqual([]);
        rmSync(copy);
        symlinkSync('nowhere', copy);
        expect(() => ask(unchanged)).toThrow(/^could not read/);
        // Of a link, only the text counts.
        for (const path of [abs, copy]) rmSync(path);
        writeFileSync(join(tmp, 'locked.md'), 'mine\n', { mode: 0 });
        for (const path of [abs, copy]) symlinkSync(join(tmp, 'locked.md'), path);
        expect(ask(entry('other', statSync(abs).mtimeMs))).toEqual([]);
      } finally {
        rmSync(abs, { force: true });
      }
      here({ 'top.jsonl': 'mine\n' });
      copies({ 'top.jsonl': 'old\n', 'memory/x.md': null });
      const top = join(local, 'top.jsonl');
      const record = entry('other', statSync(top).mtimeMs);
      chmodSync(top, 0);
      expect(() => ask(record)).toThrow(/^could not read .*top\.jsonl/);
    },
  );

  it.skipIf(process.platform === 'win32')('knows the link that push makes of a link here', () => {
    writeFileSync(join(tmp, 'notes.md'), 'linked\n');
    for (const [dir, target] of [
      [local, relative(join(local, 'memory'), join(tmp, 'notes.md'))],
      [synced, join(tmp, 'notes.md')],
    ]) {
      rmSync(join(dir, X));
      symlinkSync(target, join(dir, X));
    }
    expect(ask()).toEqual([]);
  });

  it('changes nothing for a file push has no record of', async () => {
    const { loadSelectionForPush } = await import('../commands/push/selection.ts');
    const gone = join(local, 'gone.jsonl');
    const old = buildManifest({ [gone]: { size: 1, mtime: 1, hash: '' } }, 'v', 'c');
    const map = join(w.repo, 'path-map.json');
    // With no recorded file left, none counts as deleted.
    expect(loadSelectionForPush(map, old, 'v', 'c', false)).toMatchObject({ deleted: [], lost: 1 });
  });

  it('stops when git cannot tell', () => {
    writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
    expect(() => ask()).toThrow(/^git could not say which files .* are in a commit/);
  });

  describe('names in another case', () => {
    /** Whether push copies `rel` again though it did not change, with `copy` in the sync repo. */
    const isCopied = async (rel: string, copy: string, content = 'old\n'): Promise<boolean> => {
      copies({ 'memory/x.md': null, [copy]: content });
      const abs = join(local, ...rel.split('/'));
      // Last in sync as it is here, so only another copy is a reason.
      const blob = blobsHere(w.repo, [abs]).get(abs);
      const record = { ...entry(hashFile(abs), statSync(abs).mtimeMs), blob };
      const old = buildManifest({ [abs]: record }, 'v', 'c');
      const { loadSelectionForPush } = await import('../commands/push/selection.ts');
      const map = join(w.repo, 'path-map.json');
      return loadSelectionForPush(map, old, 'v', 'c', false).selection!.changed.has(abs);
    };

    it('finds the file where the disk has one name for both', async () => {
      if (!tmpIgnoresCase) {
        vi.resetModules();
        vi.doMock('node:fs', asOneFolder(join(local, 'Memory'), join(local, 'memory')));
      }
      try {
        expect(await isCopied('memory/x.md', 'Memory/x.md')).toBe(true);
        expect(await isCopied('memory/x.md', 'Memory/x.md', 'mine\n')).toBe(false);
      } finally {
        vi.doUnmock('node:fs');
      }
    });

    it.skipIf(tmpIgnoresCase)('takes them for two files elsewhere', async () => {
      expect(await isCopied('memory/x.md', 'memory/X.md')).toBe(false);
      here({ 'memory/X.md': 'mine\n', 'memory/a.md': 'mine\n', 'memory/A.md': 'mine\n' });
      expect(await isCopied('memory/X.md', 'memory/X.md')).toBe(true);
      expect(await isCopied('memory/x.md', 'memory/x.md')).toBe(true);
    });
  });
});

describe('neverSent', () => {
  /** What it says of the recorded files `rels`, `blob` being what was last in sync. */
  const ask = (rels: string[], blob?: string): { hidden: string[]; open: string[] } => {
    const files = rels.map((rel) => join(local, ...rel.split('/')));
    const known = Object.fromEntries(
      files.map((abs) => [abs, { size: 1, mtime: 0, hash: '', blob }]),
    );
    const { hidden, open } = neverSent(w.repo, new Map([[local, 'p']]), files, known);
    const names = (found: typeof open): string[] =>
      found.map(({ path }) => path.split('/').at(-1)!);
    return { hidden: names(hidden), open: names(open) };
  };
  const none = { hidden: [], open: [] };

  it('tells files a rule hides here or in the sync repo from those no rule hides', () => {
    here({
      'memory/a.md': 'a\n',
      'memory/b.md': 'b\n',
      'memory/c.md': 'c\n',
      'memory/x.md': 'x\n',
    });
    here({ 'memory/.gitignore': 'a.md\n' });
    copies({ 'memory/.gitignore': 'b.md\n' });
    const files = ['a', 'b', 'c', 'x'].map((name) => `memory/${name}.md`);
    // `x.md` still has its copy.
    expect(ask(files)).toEqual({ hidden: ['a.md', 'b.md'], open: ['c.md'] });
    // Directly in the session folder, a rule here has no effect.
    here({ '.gitignore': 'c.md\n' });
    expect(ask(files).open).toEqual(['c.md']);
    copies({ '../../../.gitignore': 'c.md\n' });
    expect(ask(files)).toEqual({ hidden: ['a.md', 'b.md', 'c.md'], open: [] });
  });

  it('leaves out a file that was in a commit, by its record or by the history', () => {
    copies({ 'memory/.gitignore': null, 'memory/x.md': null, 'memory/gone.md': 'gone\n' });
    w.commit();
    copies({ 'memory/.gitignore': '*\n', 'memory/gone.md': null });
    here({ 'memory/gone.md': 'gone\n' });
    const abs = join(local, 'memory', 'gone.md');
    expect(ask(['memory/gone.md'], blobsHere(w.repo, [abs]).get(abs))).toEqual(none);
    expect(ask(['memory/gone.md'])).toEqual(none);
    here({ 'memory/gone.md': 'private since\n' });
    expect(ask(['memory/gone.md'])).toEqual({ hidden: ['gone.md'], open: [] });
  });

  it('claims nothing in a shallow clone or without git', () => {
    copies({ 'memory/x.md': null });
    expect(ask(['memory/x.md']).hidden).toEqual(['x.md']);
    writeFileSync(join(w.repo, '.git', 'shallow'), `${gitOut(['rev-parse', 'HEAD'], w.repo)}\n`);
    expect(ask(['memory/x.md'])).toEqual(none);
    renameSync(join(w.repo, '.git'), join(tmp, 'git'));
    expect(ask(['memory/x.md'])).toEqual(none);
  });

  it('makes push copy a hidden or a held file again, and name the other ones', async () => {
    here({ 'memory/held.md': 'held\n', 'memory/open.md': 'open\n' });
    copies({ 'memory/x.md': null, 'memory/.gitignore': 'x.md\n' });
    const list = join(w.repo, '.git', 'info', 'nomad-private');
    writeFileSync(list, 'shared/projects/p/memory/held.md\n');
    const files = ['x.md', 'held.md', 'open.md'].map((name) => join(local, 'memory', name));
    const entries = files.map((abs): [string, ManifestEntry] => {
      const { size, mtimeMs: mtime } = statSync(abs);
      return [abs, { size, mtime, hash: hashFile(abs) }];
    });
    const { loadSelectionForPush } = await import('../commands/push/selection.ts');
    const old = buildManifest(Object.fromEntries(entries), 'v', 'c');
    const map = join(w.repo, 'path-map.json');
    const { selection, unsent } = loadSelectionForPush(map, old, 'v', 'c', false);
    expect(files.filter((abs) => selection!.changed.has(abs))).toEqual(files.slice(0, 2));
    expect(unsent.map(({ abs }) => abs)).toEqual([files[2]]);
    expect(loadSelectionForPush(map, old, 'v', 'c', true).unsent).toEqual([]);
  });

  it('leaves out a file over the size limit, which push never copies', () => {
    copies({ 'memory/x.md': null });
    truncateSync(join(local, 'memory', 'x.md'), MAX_SESSION_FILE_BYTES + 1);
    expect(ask(['memory/x.md'])).toEqual(none);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not stop at a file it cannot read',
    () => {
      copies({ 'memory/x.md': null });
      chmodSync(join(local, 'memory', 'x.md'), 0);
      expect(ask(['memory/x.md'])).toEqual(none);
    },
  );
});

describe('removing copies', () => {
  it('leaves no private one open when a push stops partway', () => {
    // A folder in place of a file: removing it fails.
    copies({ 'memory/x.md': null });
    mkdirSync(join(synced, 'memory', 'x.md', 'in'), { recursive: true });
    const [rule, file] = ['.gitignore', 'x.md'].map((rel) => join('memory', rel));
    const deleted = [rule, file].map((rel) => join(local, rel));
    expect(() => applySelective({ changed: new Set(), deleted }, local, synced)).toThrow();
    expect(read(rule, synced)).toBe('*\n');

    here({ 'memory/.gitignore': 'other\n' });
    const sel = { changed: new Set([deleted[0]]), deleted: [deleted[1]] };
    expect(() => applySelective(sel, local, synced)).toThrow();
    expect(read(rule, synced)).toBe('*\n');

    const plan = { staged: true, restore: [], keep: new Set<string>(), kept: 0 };
    const remove = [rule, file];
    expect(() => applyMirror({ ...plan, remove }, w.repo, synced, () => undefined)).toThrow();
    expect(read(rule, synced)).toBe('*\n');
  });
});
