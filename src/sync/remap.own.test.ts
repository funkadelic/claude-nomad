import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reportOrphans } from '../commands/push/selection.ts';
import { MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import type { ManifestEntry } from './manifest.ts';
import { headReader } from './remap.head.ts';
import { judgeCopies, neverSent, noVerdict, ownCopies, type CopyVerdict } from './remap.own.ts';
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
/** Make a copy older than every folder here. */
const age = (rel: string): void => utimesSync(join(synced, rel), new Date(0), new Date(1000));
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
    copies({ 'memory/y.md': 'only one\n', 'memory/.gitignore': 'y.md\n' });
    here({ 'memory/.gitignore': 'y.md\nz.md\n' });
    await pull();
    expect(read('memory/x.md')).toBe('mine\n');
    expect(read('memory/y.md')).toBe('only one\n');
    expect(read('memory/n.md')).toBe('n\n');
    expect(read('memory/.gitignore')).toBe('y.md\nz.md\n');
  });

  it('leaves out a deleted `.gitignore`, and the file deleted with it', async () => {
    copies({ 'memory/y.md': 'y\n', 'tool/y.txt': 'y\n' });
    await pull();
    expect(existsSync(join(local, 'memory', '.gitignore'))).toBe(false);
    expect(existsSync(join(local, 'memory', 'y.md'))).toBe(false);
    // No rule hides this one, so it can be the only one.
    expect(read('tool/y.txt')).toBe('y\n');
  });

  it('puts back a rule that no file here needs gone', async () => {
    here({ 'memory/x.md': null, 'memory/sub/.gitignore': 'z\n' });
    copies({ 'memory/x.md': null, 'memory/sub/.gitignore': 'z\n' });
    await pull();
    expect(read('memory/.gitignore')).toBe('*\n');
  });

  it('puts back a deleted file when it also puts back the rule that hides it', async () => {
    copies({ 'memory/.gitignore': 'y.md\n', 'memory/x.md': null });
    w.commit();
    copies({ 'memory/y.md': 'y\n' });
    here({ 'memory/.gitignore': 'z\n' });
    await pull();
    expect(read('memory/.gitignore')).toBe('y.md\n');
    expect(read('memory/y.md')).toBe('y\n');
  });

  it('puts back the rule of a folder that was lost, and made again since', async () => {
    copies({ 'memory/sub/.gitignore': '*\n', 'memory/sub/y.md': 'y\n', 'memory/x.md': null });
    copies({ 'memory/.gitignore': 'x.md\n' });
    for (const rel of ['memory/sub/.gitignore', 'memory/sub/y.md']) age(rel);
    await pull();
    expect(read('memory/sub/.gitignore')).toBe('*\n');
    rmSync(join(local, 'memory', 'sub'), { recursive: true });
    here({ 'memory/sub/y.md': 'new\n' });
    await pull();
    expect(read('memory/sub/.gitignore')).toBe('*\n');
    expect(read('memory/sub/y.md')).toBe('new\n');
  });

  it('puts back a rule beside a file whose folder is lost', async () => {
    copies({ 'memory/sub/y.md': 'y\n' });
    await pull();
    expect(read('memory/.gitignore')).toBe('*\n');
    expect(read('memory/sub/y.md')).toBe('y\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops at a folder it cannot read',
    async () => {
      copies({ 'memory/sub/y.md': 'y\n' });
      here({ 'memory/sub/y.md': 'mine\n' });
      chmodSync(join(local, 'memory', 'sub'), 0);
      try {
        const { keptHere } = await import('./remap.own.ts');
        const own = ownCopies(w.repo, 'p', local, headReader(w.repo))!;
        expect(() => keptHere(w.repo, local, own)).toThrow(/^could not read .*y\.md \(EACCES/);
      } finally {
        chmodSync(join(local, 'memory', 'sub'), 0o755);
      }
    },
  );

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
  const judge = (sent: string[], gone: string[] = [], isPulledFirst = false): CopyVerdict =>
    judgeCopies(
      w.repo,
      new Map([[local, 'p']]),
      (abs) => at(...sent).includes(abs),
      new Set(at(...gone)),
      isPulledFirst,
    );

  it('removes a deleted rule, and names the files it hid', () => {
    const shared = at('memory/x.md');
    const removed = at('memory/.gitignore');
    expect(judge(['memory/n.md', 'memory/x.md'])).toEqual({ ...noVerdict(), shared, removed });
  });

  it('keeps a deleted rule for a file that may be lost, unless push removes that one', () => {
    copies({ 'memory/y.md': 'y\n' });
    age('memory/y.md');
    expect(judge(['memory/x.md'])).toEqual(noVerdict());
    const verdict = judge(['memory/x.md'], ['memory/y.md']);
    expect(verdict).toMatchObject({ removed: at('memory/.gitignore'), orphans: [] });
    // Only the removed file is here beside the rule.
    expect(judge([], ['memory/x.md', 'memory/y.md'])).toEqual(noVerdict());
  });

  it.skipIf(process.platform === 'win32')('keeps a rule that is missing behind a link', () => {
    here({ 'memory/sub/y.md': 'y\n' });
    copies({ 'memory/sub/.gitignore': '*\n', 'memory/sub/y.md': 'y\n' });
    renameSync(join(local, 'memory'), join(tmp, 'notes'));
    symlinkSync(join(tmp, 'notes'), join(local, 'memory'));
    expect(judge(['memory/x.md', 'memory/sub/y.md'])).toEqual(noVerdict());
  });

  it('removes a private copy without a file here once no rule hides it', () => {
    copies({ 'memory/y.md': 'y\n' });
    here({ 'memory/.gitignore': 'x.md\n' });
    const removed = at('memory/y.md');
    const shared = at('memory/.gitignore');
    const verdict = { shared, orphans: ['shared/projects/p/memory/y.md'], removed };
    expect(judge(['memory/.gitignore', 'memory/x.md'])).toEqual(verdict);
  });

  it('goes by the rules that push copies, and by those of the sync repo elsewhere', () => {
    copies({ 'memory/.gitignore': 'z\n', '.gitignore': 'x.md\n' });
    here({ 'memory/.gitignore': 'z\n', '.gitignore': 'none\n' });
    const sent = ['memory/.gitignore', 'memory/x.md'];
    expect(judge(sent)).toEqual({ ...noVerdict(), shared: at('memory/.gitignore') });
  });

  it('goes by what the pull of a sync leaves here', () => {
    copies({ 'memory/.gitignore': 'x.md\n' });
    here({ 'memory/.gitignore': 'z\n' });
    const sent = ['memory/.gitignore', 'memory/x.md'];
    // No commit has the rule, so the pull keeps the one here.
    expect(judge(sent, [], true).shared).toEqual(at(...sent));
    copies({ 'memory/x.md': null });
    g(['add', '-Af'], w.repo);
    g(['commit', '-q', '-m', 'rule'], w.repo);
    copies({ 'memory/x.md': 'old\n' });
    expect(judge(sent, [], true)).toEqual(noVerdict());
    here({ 'memory/.gitignore': null });
    expect(judge(sent, ['memory/.gitignore'], true)).toEqual(noVerdict());
    // A rule that only this machine has is not replaced.
    copies({ 'memory/.gitignore': null, 'memory/sub/.gitignore': '*\n', 'memory/sub/y.md': 'y\n' });
    here({
      'memory/.gitignore': 'x.md\n',
      'memory/sub/.gitignore': '*\n',
      'memory/sub/y.md': 'y\n',
    });
    expect(judge(sent, [], true)).toEqual(noVerdict());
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

describe('neverSent', () => {
  const X = join('memory', 'x.md');
  const entry = (blob?: string, size = 5): ManifestEntry => ({ size, mtime: 0, hash: '', blob });
  const ask = (known: ManifestEntry | undefined, rel = X): string[] => {
    const abs = join(local, rel);
    const dirs = new Map([
      [local, 'p'],
      [`${local}-other`, 'q'],
    ]);
    return neverSent(w.repo, dirs, [abs], known ? { [abs]: known } : {});
  };

  it('names a file whose copy is gone, but none a commit had', () => {
    expect(ask(entry())).toEqual([]);
    copies({ 'memory/x.md': null });
    expect(ask(entry())).toEqual([join(local, X)]);
    // Another machine had a different file there.
    w.upstream({ 'shared/projects/p/memory/x.md': 'theirs\n' });
    w.upstream({ 'shared/projects/p/memory/x.md': null });
    g(['fetch', '-q'], w.repo);
    expect(ask(entry())).toEqual([join(local, X)]);
    w.upstream({ 'shared/projects/p/memory/x.md': 'mine\n' });
    w.upstream({ 'shared/projects/p/memory/x.md': null });
    g(['fetch', '-q'], w.repo);
    expect(ask(entry())).toEqual([]);
  });

  it('leaves out what push looks at anyway, or never sends', () => {
    copies({ 'memory/x.md': null });
    expect(ask(undefined)).toEqual([]);
    expect(ask(entry(undefined, -1))).toEqual([]);
    const blob = gitOut(['hash-object', join(local, X)], w.repo);
    expect(ask(entry(blob))).toEqual([]);
    truncateSync(join(local, X), MAX_SESSION_FILE_BYTES + 1);
    expect(ask(entry())).toEqual([]);
  });

  it('names none when git does not know every commit', () => {
    copies({ 'memory/x.md': null });
    const head = gitOut(['rev-parse', 'HEAD'], w.repo);
    writeFileSync(join(w.repo, '.git', 'shallow'), `${head}\n`);
    expect(ask(entry())).toEqual([]);
    rmSync(join(w.repo, '.git'), { recursive: true, force: true });
    expect(ask(entry())).toEqual([]);
  });
});

describe('naming the removed copies', () => {
  it('says what a push removed and where it is, and what a dry run would', () => {
    const say = (paths: string[], dryRun: boolean): string => {
      const log = vi.spyOn(console, 'log').mockClear();
      reportOrphans(paths, 'ts', dryRun);
      return log.mock.calls.join();
    };
    expect(say(['x.md'], false)).toMatch(
      /removed 1 file .*: x\.md\. .*hides it .*Copies are in .*ts.repo$/,
    );
    expect(say(['x.md', 'y.md'], true)).toMatch(
      /would remove 2 files .*: x\.md, y\.md\. .*hides them .*Copies would be in /,
    );
    expect(say([], false)).toBe('');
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

    copies({ 'memory/x.md': null, 'memory/sub/deep/y.md': 'y\n' });
    const deep = [join(local, 'memory', 'sub', 'deep', 'y.md')];
    applySelective({ changed: new Set(), deleted: deep }, local, synced);
    // A pull would put the empty folder in place of a link here.
    expect(existsSync(join(synced, 'memory', 'sub'))).toBe(false);
    const all = ['n.md', '.gitignore'].map((rel) => join(local, 'memory', rel));
    applySelective({ changed: new Set(), deleted: all }, local, synced);
    expect(readdirSync(synced)).toEqual([]);
    copies({ 'memory/.gitignore': '*\n' });
    mkdirSync(join(synced, 'memory', 'x.md', 'in'), { recursive: true });

    const plan = { staged: true, restore: [], keep: new Set<string>(), kept: 0 };
    const remove = ['.gitignore', 'x.md'].map((rel) => join('memory', rel));
    expect(() => applyMirror({ ...plan, remove }, w.repo, synced, () => undefined)).toThrow();
    expect(read('memory/.gitignore', synced)).toBe('*\n');
  });
});
