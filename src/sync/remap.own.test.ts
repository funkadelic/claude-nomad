import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reportOrphans } from '../commands/push/selection.ts';
import { encodePath } from '../core/utils.json.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import { headReader } from './remap.head.ts';
import { judgeCopies, noVerdict, ownCopies, type CopyVerdict } from './remap.own.ts';
import { applyMirror } from './remap.mirror.ts';
import { applySelective } from './remap.selective.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let tmp: string;
let w: SyncedWorld;
/** The project's session folder on this machine, and in the sync repo. */
let local: string;
let synced: string;

const here = (files: Record<string, string | null>): void => applyFiles(local, files);
const copies = (files: Record<string, string | null>): void => applyFiles(synced, files);
/** Loaded late, as the host name is read once. */
const pull = async (): Promise<unknown> => (await import('./remap.ts')).remapPull('ts');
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
    here({ 'memory/n.md': 'edit\n' });
    copies({ 'memory/y.md': 'only one\n' });
    await pull();
    expect(read('memory/x.md')).toBe('mine\n');
    expect(read('memory/y.md')).toBe('only one\n');
    expect(read('memory/n.md')).toBe('n\n');
    // It hides the file that was put back.
    expect(read('memory/.gitignore')).toBe('*\n');
  });

  it('leaves out a deleted `.gitignore` when every file it hides is here', async () => {
    copies({ 'memory/sub/.gitignore': 'z\n', 'tool/y.txt': 'y\n' });
    await pull();
    expect(existsSync(join(local, 'memory', '.gitignore'))).toBe(false);
    expect(existsSync(join(local, 'memory', 'sub', '.gitignore'))).toBe(false);
    expect(read('tool/y.txt')).toBe('y\n');
  });

  it('does not bring back a deleted file that the rules here no longer hide', async () => {
    copies({
      'memory/y.md': 'y\n',
      'memory/z.md': 'z\n',
      'memory/.gitignore': '.gitignore\n?.md\n',
    });
    here({ 'memory/.gitignore': '.gitignore\nz.md\n' });
    await pull();
    expect(existsSync(join(local, 'memory', 'y.md'))).toBe(false);
    expect(read('memory/z.md')).toBe('z\n');
    expect(read('memory/y.md', synced)).toBe('y\n');
  });

  it('keeps a folder here in place of the file, with the rule for the copy', async () => {
    here({ 'memory/x.md': null, 'memory/x.md/in.md': 'in\n' });
    await pull();
    expect(read('memory/x.md/in.md')).toBe('in\n');
    expect(read('memory/.gitignore')).toBe('*\n');
  });

  it('stops when git cannot say what is in a commit', async () => {
    writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
    await expect(pull()).rejects.toThrow(/git could not say which files .* are in a commit/);
    expect(read('memory/x.md')).toBe('mine\n');
  });

  it('takes a hard link to the copy for the same file', async () => {
    rmSync(join(local, 'memory', 'x.md'));
    linkSync(join(synced, 'memory', 'x.md'), join(local, 'memory', 'x.md'));
    await pull();
    expect(read('memory/x.md')).toBe('old\n');
  });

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
      link(join(synced, 'memory', 'x.md'), 'memory/x.md');
      await pull();
      expect(read('memory/x.md')).toBe('old\n');
    });

    it('takes the file from a linked folder, which it replaces', async () => {
      const notes = join(tmp, 'notes');
      renameSync(join(local, 'memory'), notes);
      applyFiles(notes, { 'sub/y.md': 'mine too\n' });
      symlinkSync('../n.md', join(notes, 'sub', 'z.md'));
      copies({ 'memory/sub/y.md': 'old\n', 'memory/sub/z.md': 'old\n' });
      symlinkSync(notes, join(local, 'memory'));
      await pull();
      expect(lstatSync(join(local, 'memory')).isDirectory()).toBe(true);
      expect(read('memory/x.md')).toBe('mine\n');
      expect(read('memory/sub/y.md')).toBe('mine too\n');
      expect(readlinkSync(join(local, 'memory', 'sub', 'z.md'))).toBe('../n.md');
      expect(read('x.md', notes)).toBe('mine\n');
    });

    it('takes the only file when the folder here links to the copies', async () => {
      link(join(synced, 'memory'), 'memory');
      await pull();
      expect(lstatSync(join(local, 'memory')).isDirectory()).toBe(true);
      expect(read('memory/x.md')).toBe('old\n');
      expect(read('memory/x.md', synced)).toBe('old\n');
    });
  });
});

describe('judgeCopies', () => {
  const at = (...rels: string[]): string[] => rels.map((rel) => join(local, ...rel.split('/')));
  const judge = (sent: string[], gone: string[] = []): CopyVerdict =>
    judgeCopies(
      w.repo,
      new Map([[local, 'p']]),
      (abs) => at(...sent).includes(abs),
      new Set(at(...gone)),
    );

  it('removes a deleted rule, and names the files it hid', () => {
    const shared = at('memory/x.md');
    const removed = at('memory/.gitignore');
    expect(judge(['memory/n.md', 'memory/x.md'])).toEqual({ ...noVerdict(), shared, removed });
  });

  it('keeps a deleted rule for a file that is not here, unless push removes that one', () => {
    copies({ 'memory/y.md': 'y\n' });
    expect(judge(['memory/x.md'])).toEqual(noVerdict());
    const verdict = judge(['memory/x.md'], ['memory/y.md']);
    expect(verdict).toMatchObject({ removed: at('memory/.gitignore'), orphans: [] });
  });

  it('removes a private copy without a file here once no rule hides it', () => {
    copies({ 'memory/y.md': 'y\n' });
    here({ 'memory/.gitignore': 'x.md\n' });
    const orphans = at('memory/y.md');
    const shared = at('memory/.gitignore');
    const verdict = { ...noVerdict(), shared, orphans, removed: orphans };
    expect(judge(['memory/.gitignore', 'memory/x.md'])).toEqual(verdict);
  });

  it('goes by the rules that push copies, and by those of the sync repo elsewhere', () => {
    copies({ 'memory/.gitignore': 'z\n', '.gitignore': 'x.md\n' });
    here({ 'memory/.gitignore': 'z\n', '.gitignore': 'none\n' });
    const sent = ['memory/.gitignore', 'memory/x.md'];
    expect(judge(sent)).toEqual({ ...noVerdict(), shared: at('memory/.gitignore') });
  });

  it('leaves a copy that no rule hid: it can be the only one', () => {
    copies({ 'memory/.gitignore': null, 'memory/x.md': null, 'memory/y.md': 'y\n' });
    expect(judge(['memory/n.md'])).toEqual(noVerdict());
  });

  it('finds none without a git repo, and says when git cannot tell', () => {
    writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
    expect(ownCopies(w.repo, 'p', local, headReader(w.repo))).toBeUndefined();
    expect(judge(['memory/x.md'])).toEqual(noVerdict());
    rmSync(join(w.repo, '.git'), { recursive: true, force: true });
    expect(ownCopies(w.repo, 'p', local, headReader(w.repo))).toEqual([]);
  });
});

describe('naming the removed copies', () => {
  it('says what a push removed and where it is, and what a dry run would', () => {
    const say = (paths: string[], opts = {}): string => {
      const log = vi.spyOn(console, 'log').mockClear();
      reportOrphans(paths, 'ts', opts);
      return log.mock.calls.join();
    };
    expect(say(['x.md'])).toMatch(
      /removed 1 file .*: x\.md\. .*hides it .*Copies are in .*ts.repo$/,
    );
    const dry = say(['x.md', 'y.md'], { dryRun: true });
    expect(dry).toMatch(
      /would remove 2 files .*: x\.md, y\.md\. .*hides them .*Copies would be in /,
    );
    expect(say([])).toBe('');
    // In the real sync, the pull brings them back first.
    expect(say(['x.md'], { dryRun: true, isPulledFirst: true })).toBe('');
  });
});

describe('removing private copies', () => {
  it('leaves none open, whatever step of a push fails', () => {
    // A folder in place of a file: removing it fails.
    copies({ 'memory/x.md': null });
    mkdirSync(join(synced, 'memory', 'x.md', 'in'), { recursive: true });
    const deleted = ['.gitignore', 'x.md'].map((rel) => join(local, 'memory', rel));
    expect(() => applySelective({ changed: new Set(), deleted }, local, synced)).toThrow();
    expect(read('memory/.gitignore', synced)).toBe('*\n');

    here({ 'memory/.gitignore': 'other\n' });
    const sel = { changed: new Set([deleted[0]]), deleted: [deleted[1]] };
    expect(() => applySelective(sel, local, synced)).toThrow();
    expect(read('memory/.gitignore', synced)).toBe('*\n');

    const plan = { staged: true, restore: [], keep: new Set<string>(), kept: 0 };
    const remove = ['.gitignore', 'x.md'].map((rel) => join('memory', rel));
    expect(() => applyMirror({ ...plan, remove }, w.repo, synced, () => undefined)).toThrow();
    expect(read('memory/.gitignore', synced)).toBe('*\n');
  });
});
