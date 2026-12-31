// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ValidatedSharedNames } from '../core/config.ts';
import type * as remapSize from './remap.size.ts';
import type * as syncedIgnore from './synced-ignore.ts';
import type { SyncedState } from './synced-state.ts';
import { g, gitOut } from '../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  isThere,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';

let tmp: string;
let w: SyncedWorld;
let out: string[];
let runs = 0;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-private-'));
  w = makeSyncedWorld(tmp);
  out = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void out.push(m));
  }
});

afterEach(() => {
  vi.doUnmock('./remap.size.ts');
  vi.doUnmock('./synced-ignore.ts');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

type Files = Record<string, string | null>;

/** What push and pull do right before their rebase. */
const drop = async (): Promise<void> => {
  (await import('./synced-clean.ts')).dropHiddenCopies(w.repo, `drop-${runs++}`);
};

/** The two folders, with the step that pulls each one. */
const FOLDERS = [
  {
    name: 'skills',
    repo: 'shared/skills',
    local: (): string => join(w.home, '.claude', 'skills'),
    step: async (ts: string, synced: SyncedState, pre: string, post: string): Promise<void> =>
      (await import('./skills-sync.ts')).syncSkillsPull(ts, { pre, post }, synced),
  },
  {
    name: '.claude',
    repo: 'shared/extras/p/.claude',
    local: (): string => join(w.proj, '.claude'),
    step: async (ts: string, synced: SyncedState): Promise<void> => {
      (await import('./extras/extras.ts')).remapExtrasPull(ts, { synced });
    },
  },
];

// Both go through the same code, and starting git is slow on Windows, so one is enough there.
const TESTED = process.platform === 'win32' ? FOLDERS.slice(0, 1) : FOLDERS;

describe.each(TESTED)('a pull of $name', ({ name, repo, local, step }) => {
  const mine = (files: Files): void => applyFiles(local(), files);
  const theirs = (files: Files): void =>
    w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${repo}/${f}`, c])));
  const here = (rel: string): string | undefined =>
    isThere(join(local(), rel)) ? readFileSync(join(local(), rel), 'utf8') : undefined;

  /** A push that reaches origin, then the record. */
  const send = async (): Promise<SyncedState> => {
    await drop();
    w.rebase();
    const { readSynced } = await import('./synced-state.ts');
    const synced = readSynced(w.repo);
    const ts = `push-${runs++}`;
    (await import('./skills-sync.ts')).syncSkillsPush(ts, { synced });
    (await import('./extras/extras.ts')).remapExtrasPush(ts, { synced });
    w.commit();
    g(['push', '-q'], w.repo);
    (await import('./synced-record.ts')).recordSynced(null);
    return synced;
  };
  /** The steps of a real pull that touch this folder, in their order. */
  const pull = async (): Promise<SyncedState> => {
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    await drop();
    w.rebase();
    const post = gitOut(['rev-parse', 'HEAD'], w.repo);
    const { readForPull } = await import('./synced-state.ts');
    const synced = readForPull(w.repo);
    const ts = `pull-${runs++}`;
    await step(ts, synced, pre, post);
    (await import('./synced-record.ts')).recordSynced(null, { ts, synced });
    return synced;
  };
  /** Kept `.gitignore` files with their counts, by path in this folder. */
  const kept = (synced: SyncedState): Record<string, number> =>
    Object.fromEntries(
      [...synced.keptIgnores].map(([path, n]) => [
        path.slice(local().length + 1).replaceAll('\\', '/'),
        n,
      ]),
    );

  it('takes an old .gitignore back only for the files it has to hide', async () => {
    mine({
      'x/S.md': 's\n',
      'x/.gitignore': 'a.json\n',
      'x/a.json': '1\n',
      'x/sub/.gitignore': 'b.json\n',
      'x/sub/b.json': '1\n',
    });
    await send();
    theirs({ 'x/.gitignore': 'a.json\nc\n', 'x/sub/.gitignore': 'none\n', 'x/S.md': '2\n' });
    expect(kept(await pull())).toEqual({ 'x/sub/.gitignore': 1 });
    expect(here('x/.gitignore')).toBe('a.json\nc\n');
    expect(here('x/sub/.gitignore')).toBe('b.json\n');
    expect(here('x/S.md')).toBe('2\n');
    expect([here('x/a.json'), here('x/sub/b.json')]).toEqual(['1\n', '1\n']);
  });

  it('looks again after keeping one file, which can matter for a file below it', async () => {
    mine({
      'x/.gitignore': 'a.json\n',
      'x/a.json': '1\n',
      'x/sub/.gitignore': 'b.json\n',
      'x/sub/b.json': '1\n',
    });
    await send();
    // The new rules hide b.json from the parent folder, but drop a.json there.
    theirs({ 'x/.gitignore': 'b.json\n', 'x/sub/.gitignore': null });
    expect(kept(await pull())).toEqual({ 'x/.gitignore': 1, 'x/sub/.gitignore': 1 });
    await send();
    expect(Object.keys(w.inOrigin(repo))).toEqual(['x/.gitignore']);
  });

  it.each([
    ['up', { 'x/.gitignore': 'b.json\n', 'x/sub/.gitignore': null }, 'x/sub/.gitignore'],
    ['down', { 'x/.gitignore': null, 'x/sub/.gitignore': 'b.json\n' }, 'x/.gitignore'],
  ])('takes a rule that moved %s to another .gitignore', async (way, change, gone) => {
    const [from, to] = way === 'up' ? ['x/sub', 'x'] : ['x', 'x/sub'];
    mine({ [`${from}/.gitignore`]: 'b.json\n', 'x/sub/b.json': '1\n' });
    mine({ [`${to}/.gitignore`]: 'else\n', 'y/.gitignore': 'c.json\n', 'y/c.json': '1\n' });
    await send();
    // Something else has to be kept, so the files are tried one by one.
    theirs({ ...change, 'y/.gitignore': 'none\n' });
    expect(kept(await pull())).toEqual({ 'y/.gitignore': 1 });
    expect(here(gone)).toBeUndefined();
    expect(here('x/sub/b.json')).toBe('1\n');
  });

  it('does not take a new .gitignore that would show a hidden file', async () => {
    mine({ 'x/.gitignore': '*.json\n', 'x/sub/a.json': '1\n', 'x/sub/k.md': 'k\n' });
    await send();
    theirs({ 'x/sub/.gitignore': '!a.json\n', 'x/sub/n.md': 'n\n' });
    expect(kept(await pull())).toEqual({ 'x/sub/.gitignore': 1 });
    expect(here('x/sub/.gitignore')).toBeUndefined();
    expect(here('x/sub/n.md')).toBe('n\n');
    expect(here('x/sub/a.json')).toBe('1\n');
  });

  it('keeps hidden files on an ordinary pull, and the newer of two copies', async () => {
    mine({ 'x/.gitignore': 'a.json\n.env\n', 'x/a.json': 'old\n', 'x/.env': 'K=1\n' });
    await send();
    // A push by an older nomad left an ignored copy in the sync repo's folder.
    applyFiles(join(w.repo, repo), { 'x/a.json': 'old\n' });
    mine({ 'x/a.json': 'new\n' });
    expect(kept(await pull())).toEqual({});
    expect(here('x/a.json')).toBe('new\n');
    expect(isThere(join(w.repo, repo, 'x', 'a.json'))).toBe(false);
    await pull();
    expect([here('x/a.json'), here('x/.env')]).toEqual(['new\n', 'K=1\n']);
  });

  it.each([
    ['the copy an older nomad left', true],
    ['no copy', false],
  ])('a private file removed here stays gone, and is never sent (%s)', async (_n, isOld) => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': 'secret\n', 'x/k.md': 'k\n' });
    await send();
    expect(existsSync(join(w.repo, repo, 'x', 'a.json'))).toBe(false);
    if (isOld) applyFiles(join(w.repo, repo), { 'x/a.json': 'secret\n' });
    theirs({ 'x/.gitignore': null });
    expect(kept(await pull())).toEqual({ 'x/.gitignore': 1 });
    // What the message says to do.
    mine({ 'x/a.json': null });
    await pull();
    expect([here('x/a.json'), here('x/.gitignore')]).toEqual([undefined, undefined]);
    await send();
    expect(Object.keys(w.inOrigin(repo))).toEqual(['x/k.md']);
  });

  it('keeps never-sync names a .gitignore hides in a folder another machine deleted', async () => {
    mine({
      'x/S.md': 's\n',
      'x/sub/.gitignore': '.env\n',
      'x/sub/.env': 'K=1\n',
      'x/sub/k.md': 'k\n',
    });
    await send();
    theirs({ 'x/sub/.gitignore': null, 'x/sub/k.md': null });
    // Never sent, so nothing has to go on hiding it.
    expect(kept(await pull())).toEqual({});
    expect(here('x/sub/.env')).toBe('K=1\n');
    expect([here('x/sub/k.md'), here('x/sub/.gitignore')]).toEqual([undefined, undefined]);
  });

  it('says nothing about a folder that hides itself, such as a Python venv', async () => {
    mine({ 'x/S.md': 's\n', 'x/venv/.gitignore': '*\n', 'x/venv/bin/python': 'p\n' });
    await send();
    theirs({ 'x/S.md': '2\n' });
    expect(kept(await pull())).toEqual({});
    expect(here('x/venv/bin/python')).toBe('p\n');
    expect(here('x/venv/.gitignore')).toBe('*\n');
  });

  it('still removes and replaces what a .gitignore does not hide, but for edits in skills', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/k.md': 'k\n', 'x/gone.md': 'g\n' });
    await send();
    mine({ 'x/k.md': 'edited\n', 'x/new.md': 'new\n' });
    theirs({ 'x/gone.md': null });
    await pull();
    const edits = name === 'skills' ? ['edited\n', 'new\n'] : ['k\n', undefined];
    expect([here('x/k.md'), here('x/new.md'), here('x/gone.md')]).toEqual([...edits, undefined]);
  });

  it('keeps a hidden file when the sync repo has another one of that name', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': 'mine\n', 'x/k.md': 'k\n' });
    theirs({ 'x/a.json': 'theirs\n', 'x/k.md': 'k\n' });
    await pull();
    expect([here('x/a.json'), here('x/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
    await send();
    expect(w.inOrigin(repo)).toMatchObject({ 'x/a.json': 'theirs', 'x/.gitignore': 'a.json' });
  });

  it('still sends a rule added here when a pull came first and kept it', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/k.md': 'k\n' });
    await send();
    mine({ 'x/.gitignore': 'a.json\nb.json\n', 'x/b.json': 'mine\n' });
    // In skills it stays as any other edit does.
    expect(kept(await pull())).toEqual(name === 'skills' ? {} : { 'x/.gitignore': 1 });
    await send();
    expect(w.inOrigin(repo)).toEqual({ 'x/.gitignore': 'a.json\nb.json', 'x/k.md': 'k' });
  });

  it('does not send a kept .gitignore again after another machine deleted it', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': 'mine\n', 'x/k.md': 'k\n' });
    await send();
    theirs({ 'x/.gitignore': null });
    await pull();
    mine({ 'x/k.md': 'edited\n' });
    expect((await send()).left).toBe(0);
    expect(w.inOrigin(repo)).toEqual({ 'x/k.md': 'edited' });
    expect(here('x/a.json')).toBe('mine\n');
  });

  it('does not take a .gitignore that a stopped push left for an incoming one', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': 'mine\n', 'x/k.md': 'k\n' });
    await send();
    theirs({ 'x/.gitignore': null });
    w.rebase();
    applyFiles(join(w.repo, repo), { 'x/.gitignore': 'a.json\n' });
    expect(kept(await pull())).toEqual({ 'x/.gitignore': 1 });
    expect([here('x/a.json'), here('x/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
    await send();
    expect(w.inOrigin(repo)).toEqual({ 'x/k.md': 'k' });
  });

  it('does not name a new .gitignore that a stopped push left', async () => {
    mine({ 'x/k.md': 'k\n' });
    await send();
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': 'mine\n' });
    applyFiles(join(w.repo, repo), { 'x/.gitignore': 'a.json\n' });
    expect(kept(await pull())).toEqual({});
    expect([here('x/a.json'), here('x/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
  });

  it('does not take the edit of a .gitignore that a stopped push left for an incoming one', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/k.md': 'k\n' });
    await send();
    applyFiles(join(w.repo, repo), { 'x/.gitignore': 'none\n' });
    await pull();
    expect(here('x/.gitignore')).toBe('a.json\n');
    mine({ 'x/a.json': 'mine\n' });
    await send();
    expect(w.inOrigin(repo)).toEqual({ 'x/.gitignore': 'a.json', 'x/k.md': 'k' });
    // Another machine's edit still comes in.
    theirs({ 'x/.gitignore': 'a.json\nb\n' });
    await pull();
    expect(here('x/.gitignore')).toBe('a.json\nb\n');
  });

  it('takes what git merged into the edit of a .gitignore that a stopped push left', async () => {
    mine({ 'x/.gitignore': 'a\nb\nc\nd\ne\n', 'x/k.md': 'k\n' });
    await send();
    mine({ 'x/.gitignore': '1\nb\nc\nd\ne\n' });
    applyFiles(join(w.repo, repo), { 'x/.gitignore': '1\nb\nc\nd\ne\n' });
    theirs({ 'x/.gitignore': 'a\nb\nc\nd\n2\n' });
    await pull();
    expect(here('x/.gitignore')).toBe('1\nb\nc\nd\n2\n');
  });

  it.skipIf(process.platform === 'win32').each([
    ['a link to a folder with the same rule', 'same'],
    ['a link to a folder with another rule', 'other'],
    ['a link out of the sync repo', '..'],
  ])('keeps a file private when its folder becomes %s', async (_name, target) => {
    mine({ 'z/.gitignore': 'a.json\n', 'z/k.md': 'k\n' });
    mine({ 'same/.gitignore': 'a.json\n', 'other/.gitignore': 'b.json\n' });
    await send();
    mine({ 'z/a.json': 'mine\n' });
    w.upstreamEdit((clone) => {
      writeFileSync(join(tmp, '.gitignore'), 'b.json\n');
      const z = join(clone, repo, 'z');
      rmSync(z, { recursive: true });
      symlinkSync(target === '..' ? tmp : target, z);
    });
    expect(kept(await pull())).toEqual({ 'z/.gitignore': 1 });
    expect([here('z/a.json'), here('z/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
    await send();
    expect(w.inOrigin(repo)).not.toHaveProperty(['z/a.json']);
    // What the message says to do.
    mine({ 'z/a.json': null });
    expect(kept(await pull())).toEqual({});
    expect(lstatSync(join(local(), 'z')).isSymbolicLink()).toBe(true);
  });

  it('keeps a file private when its .gitignore becomes a folder', async () => {
    mine({ 'z/.gitignore': 'a.json\n', 'z/k.md': 'k\n' });
    await send();
    mine({ 'z/a.json': 'mine\n' });
    theirs({ 'z/.gitignore': null, 'z/.gitignore/n.md': 'n\n' });
    expect(kept(await pull())).toEqual({ 'z/.gitignore': 1 });
    expect([here('z/a.json'), here('z/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
    await send();
    expect(w.inOrigin(repo)).not.toHaveProperty(['z/a.json']);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps a file private when a folder further up becomes a link',
    async () => {
      mine({ 'z/sub/.gitignore': 'a.json\n', 'x/sub/.gitignore': 'b.json\n' });
      await send();
      mine({ 'z/sub/a.json': 'mine\n' });
      w.upstreamEdit((clone) => {
        rmSync(join(clone, repo, 'z'), { recursive: true });
        symlinkSync('x', join(clone, repo, 'z'));
      });
      expect(kept(await pull())).toEqual({ 'z/sub/.gitignore': 1 });
      await send();
      expect(here('z/sub/a.json')).toBe('mine\n');
      expect(w.inOrigin(repo)).not.toHaveProperty(['z/sub/a.json']);
    },
  );

  it.skipIf(process.platform === 'win32').each(['a link', 'a link that leads nowhere'])(
    'keeps a file private when another machine has the same new folder, with %s as .gitignore',
    async (kind) => {
      mine({ 'n/.gitignore': 'a.json\n', 'n/a.json': 'mine\n' });
      w.upstreamEdit((clone) => {
        applyFiles(join(clone, repo), { 'n/rules': 'b.json\n' });
        symlinkSync(kind === 'a link' ? 'rules' : 'gone', join(clone, repo, 'n', '.gitignore'));
      });
      expect(kept(await pull())).toEqual({ 'n/.gitignore': 1 });
      await send();
      expect([here('n/a.json'), here('n/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
      expect(w.inOrigin(repo)).not.toHaveProperty(['n/a.json']);
    },
  );

  it('keeps a file private when another machine has the same new folder, with a folder as .gitignore', async () => {
    mine({ 'n/.gitignore': 'a.json\n', 'n/a.json': 'mine\n' });
    theirs({ 'n/.gitignore/n.md': 'n\n' });
    expect(kept(await pull())).toEqual({ 'n/.gitignore': 1 });
    await send();
    expect([here('n/a.json'), here('n/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
    expect(w.inOrigin(repo)).not.toHaveProperty(['n/a.json']);
  });

  it.skipIf(process.platform === 'win32')(
    'names no .gitignore of a new skill that the pull leaves alone anyway',
    async () => {
      mine({ 'n/.gitignore': 'a.json\n', 'n/a.json': 'mine\n' });
      theirs({ 'x/.gitignore': 'b.json\n' });
      w.upstreamEdit((clone) => symlinkSync('x', join(clone, repo, 'n')));
      expect(kept(await pull())).toEqual(name === 'skills' ? {} : { 'n/.gitignore': 1 });
      expect([here('n/a.json'), here('n/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a file private when a stopped push left a link in place of its folder',
    async () => {
      mine({ 'z/.gitignore': 'a.json\n', 'z/k.md': 'k\n', 'x/.gitignore': 'b.json\n' });
      await send();
      mine({ 'z/a.json': 'mine\n' });
      rmSync(join(w.repo, repo, 'z'), { recursive: true });
      symlinkSync('x', join(w.repo, repo, 'z'));
      await pull();
      expect([here('z/a.json'), here('z/.gitignore')]).toEqual(['mine\n', 'a.json\n']);
      await send();
      expect(w.inOrigin(repo)).not.toHaveProperty(['z/a.json']);
    },
  );

  /** Folders a pull kept in place of an incoming file or link, with their private files. */
  const keptFolders = (synced: SyncedState): Record<string, string[]> =>
    Object.fromEntries(
      [...synced.keptFolders].map(([dir, { files }]) => [
        relative(local(), dir),
        files.map((file) => relative(dir, file).replaceAll('\\', '/')),
      ]),
    );
  /** Another machine puts a file or a link in place of the folder `z`, and adds the folder `new`. */
  const replaceZ = (kind: string): void =>
    w.upstreamEdit((clone) => {
      applyFiles(join(clone, repo), { z: kind === 'a file' ? 'file\n' : null, 'new/k.md': 'n\n' });
      if (kind === 'a link') symlinkSync('x', join(clone, repo, 'z'));
    });
  /** That `z` and `new` are here as the other machine has them. */
  const expectReplaced = (kind: string): void => {
    expect(lstatSync(join(local(), 'z')).isSymbolicLink()).toBe(kind === 'a link');
    expect(here(kind === 'a link' ? 'z/k.md' : 'z')).toBe(kind === 'a link' ? 'x\n' : 'file\n');
    expect(here('new/k.md')).toBe('n\n');
  };
  const KINDS = process.platform === 'win32' ? ['a file'] : ['a file', 'a link'];

  it.each(KINDS)('puts %s in place of a folder left with only its unsent rule', async (kind) => {
    mine({ 'z/k.md': 'k\n', 'x/k.md': 'x\n' });
    await send();
    mine({ 'z/.gitignore': 'a.json\n', 'z/a.json': 'mine\n' });
    replaceZ(kind);
    const synced = await pull();
    expect(kept(synced)).toEqual({ 'z/.gitignore': 1 });
    expect(keptFolders(synced)).toEqual({});
    // What the message says to do.
    mine({ 'z/a.json': null });
    await pull();
    expectReplaced(kind);
    expect(out.join('\n')).toContain(join('z', '.gitignore'));
  });

  it.each(KINDS)('names a private file that keeps %s out, then puts it there', async (kind) => {
    mine({ '.gitignore': 'a.json\n', 'z/k.md': 'k\n', 'x/k.md': 'x\n' });
    await send();
    mine({ 'z/a.json': 'mine\n', 'z/k.md': 'edited\n' });
    replaceZ(kind);
    expect(keptFolders(await pull())).toEqual({ z: ['a.json'] });
    // A pull keeps an edit in your own skills.
    expect([here('z/a.json'), here('z/k.md'), here('new/k.md')]).toEqual([
      'mine\n',
      name === 'skills' ? 'edited\n' : undefined,
      'n\n',
    ]);
    // What the messages say to do. It leaves an empty folder.
    mine({ 'z/a.json': null, 'z/k.md': null });
    expect(keptFolders(await pull())).toEqual({});
    expectReplaced(kind);
  });

  it('names a folder it keeps in place of an incoming file also when git cannot say', async () => {
    mine({ '.gitignore': 'a.json\n', 'z/k.md': 'k\n', 'x/k.md': 'x\n' });
    await send();
    mine({ 'z/a.json': 'mine\n', 'y/.env': 'K=1\n' });
    theirs({ y: 'file\n' });
    replaceZ('a file');
    vi.resetModules();
    vi.doMock('./synced-ignore.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof syncedIgnore>()),
      ignoredIn: () => undefined,
    }));
    const synced = await pull();
    expect(here('z/a.json')).toBe('mine\n');
    expect(synced.unsure.size).toBe(1);
    expect(keptFolders(synced)).toEqual({ y: ['.env'], z: ['a.json', 'k.md'] });
  });

  it.runIf(name === 'skills').each(KINDS)(
    'without a record, puts %s in place of a skill that was never sent, saves that and names it',
    async (kind) => {
      mine({ 'x/k.md': 'x\n' });
      await send();
      mine({ 'z/SKILL.md': 'mine\n' });
      rmSync(join(w.home, '.cache/claude-nomad/synced-files-test-host.json'));
      replaceZ(kind);
      await pull();
      const ts = `pull-${runs - 1}`;
      expectReplaced(kind);
      expect(out.join('\n')).toContain(join(local(), 'z', 'SKILL.md'));
      const saved = join(w.home, '.cache/claude-nomad/backup', ts, 'skills/z/SKILL.md');
      expect(readFileSync(saved, 'utf8')).toBe('mine\n');
    },
  );

  it.runIf(name === 'skills')(
    'without a record, replaces what is of another kind in a skill that was never sent, and leaves the rest',
    async () => {
      mine({ 'x/k.md': 'x\n' });
      await send();
      mine({ 'z/k.md': 'mine\n', 'z/synced/k.md': 'mine\n', 'z/f': 'mine\n' });
      rmSync(join(w.home, '.cache/claude-nomad/synced-files-test-host.json'));
      theirs({ 'z/synced': 'file\n', 'z/f/k.md': 'theirs\n' });
      await pull();
      expect([here('z/k.md'), here('z/synced'), here('z/f/k.md')]).toEqual([
        'mine\n',
        'file\n',
        'theirs\n',
      ]);
      expect(out.join('\n')).toContain(join(local(), 'z', 'synced', 'k.md'));
    },
  );

  it.runIf(name === 'skills')(
    'keeps a skill that was never sent when only a stopped push left a file in its place',
    async () => {
      mine({ 'x/k.md': 'x\n' });
      await send();
      mine({ 'z/k.md': 'mine\n' });
      applyFiles(join(w.repo, repo), { z: 'old\n' });
      theirs({ 'new/k.md': 'n\n' });
      expect(keptFolders(await pull())).toEqual({});
      expect([here('z/k.md'), here('new/k.md')]).toEqual(['mine\n', 'n\n']);
      await send();
      expect(w.inOrigin(repo)).toMatchObject({ 'z/k.md': 'mine' });
    },
  );

  it.runIf(name === 'skills' && process.platform !== 'win32')(
    'knows an incoming file under another spelling when the disk ignores case',
    async () => {
      mine({ 'zA/k.md': 'mine\n' });
      theirs({ Za: 'file\n' });
      w.rebase();
      vi.resetModules();
      vi.doMock('node:fs', asOneFolder(join(w.repo, repo, 'zA'), join(w.repo, repo, 'Za')));
      try {
        const { keepPrivate } = await import('./synced-private.ts');
        const { readForPull } = await import('./synced-state.ts');
        const { syncedRoot } = await import('./synced-roots.ts');
        const root = syncedRoot(local(), repo, new Set());
        expect([...keepPrivate(root, readForPull(w.repo), () => false).files]).toEqual([]);
      } finally {
        vi.doUnmock('node:fs');
      }
    },
  );

  it('keeps a file that never syncs over any number of pulls, also without a record', async () => {
    mine({ 'x/k.md': 'x\n', 'y/k.md': 'k\n' });
    await send();
    mine({ 'y/.env': 'K=1\n', 'z/k.md': 'mine\n', 'z/sub/.env': 'K=1\n', 'z/sub/k.md': 'mine\n' });
    theirs({ y: 'file\n', 'z/k.md': 'theirs\n', 'z/sub': 'file\n' });
    const folders = { y: ['.env'], [join('z', 'sub')]: ['.env'] };
    for (const isLost of [false, false, true, false]) {
      if (isLost) rmSync(join(w.home, '.cache/claude-nomad/synced-files-test-host.json'));
      expect(keptFolders(await pull())).toEqual(folders);
      expect([here('y/.env'), here('z/sub/.env')]).toEqual(['K=1\n', 'K=1\n']);
    }
    // Neither does it go when another machine deletes what was in the way.
    theirs({ y: null, z: null });
    expect(keptFolders(await pull())).toEqual({});
    expect([here('y/.env'), here('z/sub/.env')]).toEqual(['K=1\n', 'K=1\n']);
    expect(here('z/k.md')).toBeUndefined();
  });

  it.each<[string, Files, Files, boolean]>([
    ['only a file that never syncs', {}, { 'z/.env': 'K=1\n' }, false],
    ['nothing else that is sent', { 'z/k.md': 'k\n' }, { 'z/q/.env': 'K=1\n' }, false],
    ['a hidden file', { '.gitignore': 'a\n' }, { 'z/a': '1\n' }, false],
    ['a file in place of a synced one', { z: 'file\n' }, { z: null, 'z/.env': 'K=1\n' }, true],
    // A pull removes these from `.claude`.
    ['an edit', { 'z/k.md': 'k\n' }, { 'z/k.md': 'edit\n', 'z/.env': 'K=1\n' }, name === 'skills'],
    ['a new file', {}, { 'z/k.md': 'mine\n', 'z/.env': 'K=1\n' }, name === 'skills'],
  ])('knows what the next push does with a kept folder that has %s', async (...row) => {
    const [, before, own, isReplaced] = row;
    mine({ 'x/k.md': 'x\n', ...before });
    await send();
    mine(own);
    replaceZ('a file');
    const { runPullCore } = await import('../commands/pull/pull.ts');
    const preview = runPullCore({ dryRun: true }).keptFolders;
    expect([...preview.values()].map((kept) => kept.mayBeAtRisk())).toEqual([isReplaced]);
    const { keptFolders: real } = await pull();
    expect([...real.values()].map((kept) => kept.isAtRisk())).toEqual([isReplaced]);
    await send();
    const sent = gitOut(['ls-tree', 'main', '--', `${repo}/z`], w.origin);
    expect(sent.includes('blob')).toBe(!isReplaced);
  });

  it.runIf(name === 'skills').each([
    // Push decides a skill as a whole, so any file of its own that is left to send counts.
    ['a file of its own next to the folder', 'z/own.md', true],
    ['an edit next to it', 'z/k.md', true],
    ['a file next to it that the pull replaces', 'z/old.md', false],
  ])('says in a preview what may happen to a link in a skill with %s', async (_n, file, risk) => {
    mine({ 'x/k.md': 'x\n', 'z/old.md': 'mine\n' });
    await send();
    mine({ 'z/sub/.env': 'K=1\n', [file]: 'mine\n' });
    theirs({ 'z/k.md': 'theirs\n', 'z/old.md': 'theirs\n', 'z/sub': 'file\n' });
    const { runPullCore } = await import('../commands/pull/pull.ts');
    const { keptFolders: kept } = runPullCore({ dryRun: true });
    expect([...kept.values()].map((folder) => folder.mayBeAtRisk())).toEqual([risk]);
  });

  it.runIf(name === 'skills')('says so without a record too, for a skill never sent', async () => {
    mine({ 'x/k.md': 'x\n' });
    await send();
    rmSync(join(w.home, '.cache/claude-nomad/synced-files-test-host.json'));
    mine({ 'z/sub/.env': 'K=1\n', 'z/own.md': 'mine\n' });
    theirs({ 'z/sub': 'file\n' });
    const { runPullCore } = await import('../commands/pull/pull.ts');
    const { keptFolders: kept } = runPullCore({ dryRun: true });
    expect([...kept.values()].map((folder) => folder.mayBeAtRisk())).toEqual([true]);
  });

  it('takes a push for one that replaces the file when nobody can tell', async () => {
    mine({ 'x/k.md': 'x\n', 'z/.gitignore': 'a\n' });
    await send();
    mine({ 'z/a': '1\n', 'y/.env': 'K=1\n' });
    theirs({ y: 'file\n', z: 'file\n' });
    vi.resetModules();
    vi.doMock('./synced-ignore.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof syncedIgnore>()),
      ignoredIn: () => undefined,
    }));
    const kept = (await pull()).keptFolders;
    expect(
      [...kept].map(([dir, k]) => [relative(local(), dir), k.isAtRisk(), k.mayBeAtRisk()]),
    ).toEqual([
      ['z', true, true],
      ['y', false, false],
    ]);
    g(['branch', '--unset-upstream'], w.repo);
    expect(kept.get(join(local(), 'y'))?.isAtRisk()).toBe(true);
  });

  it.runIf(name === 'skills')('does not mention a gsd skill it never touches', async () => {
    mine({ 'x/k.md': 'x\n' });
    await send();
    mine({ 'gsd-a/.env': 'K=1\n' });
    theirs({ 'gsd-a': 'file\n' });
    expect(keptFolders(await pull())).toEqual({});
    expect(here('gsd-a/.env')).toBe('K=1\n');
  });

  it.runIf(name === 'skills').each([
    ['a hidden file', { 'z/.gitignore': 'a.json\n', 'z/a.json': '1\n' }, 'a.json'],
    ['a file that never syncs', { 'z/sub/.env': 'K=1\n' }, 'sub/.env'],
  ])(
    'leaves a skill that was never sent as it is for %s, and names that',
    async (_n, own, file) => {
      mine({ 'x/k.md': 'x\n' });
      await send();
      const files = { ...own, 'z/k.md': 'mine\n' };
      mine(files);
      replaceZ('a file');
      expect(keptFolders(await pull())).toEqual({ z: [file] });
      for (const [rel, text] of Object.entries(files)) expect(here(rel)).toBe(text);
      expect(here('new/k.md')).toBe('n\n');
      // What the messages say to do.
      mine({ [`z/${file}`]: null, 'z/k.md': null });
      await pull();
      expectReplaced('a file');
    },
  );

  it('takes a new folder with a .gitignore where a file of that name is here', async () => {
    mine({ 'x/k.md': 'k\n', 'x/d': 'd\n' });
    await send();
    theirs({ 'x/d': null });
    theirs({ 'x/d/.gitignore': 'a.json\n' });
    await pull();
    expect(here('x/d/.gitignore')).toBe('a.json\n');
  });

  it('does not write a leftover .gitignore that would show a hidden file', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/d/.gitignore': 'b\n', 'x/d/k.md': 'k\n' });
    await send();
    mine({ 'x/d/a.json': 'mine\n' });
    theirs({ 'x/d/.gitignore': null });
    w.rebase();
    applyFiles(join(w.repo, repo), { 'x/d/.gitignore': '!a.json\n', 'x/d/n.md': 'n\n' });
    await pull();
    expect(here('x/d/n.md')).toBe('n\n');
    expect(here('x/d/a.json')).toBe('mine\n');
    expect(here('x/d/.gitignore')).not.toBe('!a.json\n');
    await send();
    expect(w.inOrigin(repo)).not.toHaveProperty(['x/d/a.json']);
  });

  // Hard links stand in for a disk that gives every file the same id.
  it('knows a leftover .gitignore also where another one has the same file id', async () => {
    mine({ 'x/k.md': 'k\n' });
    await send();
    theirs({ 'x/a/.gitignore': '*.tmp\n' });
    w.rebase();
    mkdirSync(join(w.repo, repo, 'x', 'b'));
    linkSync(join(w.repo, repo, 'x/a/.gitignore'), join(w.repo, repo, 'x/b/.gitignore'));
    await pull();
    expect([here('x/a/.gitignore'), here('x/b/.gitignore')]).toEqual(['*.tmp\n', undefined]);
  });

  it.runIf(process.platform === 'linux')(
    'knows a leftover .gitignore in a folder whose name differs only in case',
    async () => {
      mine({ 'x/k.md': 'k\n' });
      await send();
      theirs({ 'x/a/.gitignore': '*.tmp\n' });
      w.rebase();
      applyFiles(join(w.repo, repo), { 'x/A/.gitignore': '*.log\n' });
      await pull();
      expect([here('x/a/.gitignore'), here('x/A/.gitignore')]).toEqual(['*.tmp\n', undefined]);
    },
  );

  it('leaves private files out of the way of incoming files and folders', async () => {
    mine({ 'x/.gitignore': 'p\nq/\n', 'x/p': 'mine\n', 'x/q/r.json': 'mine\n', 'x/q2': 'k\n' });
    await send();
    rmSync(join(w.repo, repo), { recursive: true });
    g(['checkout', '-q', '--', '.'], w.repo);
    w.upstreamEdit((clone) => {
      applyFiles(join(clone, repo), { 'x/p/f.md': 'theirs\n', 'x/q': 'theirs\n', 'x/n.md': 'n\n' });
      g(['add', '-f', '-A'], clone);
    });
    // Only the folder `q` stays as a folder. For `p` the sync repo has one.
    expect(keptFolders(await pull())).toEqual({ [join('x', 'q')]: ['r.json'] });
    expect([here('x/p'), here('x/q/r.json'), here('x/n.md')]).toEqual(['mine\n', 'mine\n', 'n\n']);
  });

  it('reads no rules from a .gitignore that is a link, as git does', async () => {
    mine({ 'x/rules': 'a.json\n', 'x/a.json': '1\n' });
    symlinkSync('rules', join(local(), 'x', '.gitignore'));
    await send();
    expect(Object.keys(w.inOrigin(repo)).sort()).toEqual(['x/.gitignore', 'x/a.json', 'x/rules']);
  });

  it('tells the global ignore file from the folder rules', async () => {
    const global = join(tmp, 'global-ignore');
    writeFileSync(global, 'both.json\nonly.json\n');
    writeFileSync(
      join(tmp, 'gitconfig'),
      `[core]\n\texcludesFile = ${global.replaceAll('\\', '/')}\n`,
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmp, 'gitconfig'));
    mine({
      'x/S.md': 's\n',
      'x/.gitignore': 'both.json\n',
      'x/both.json': '1\n',
    });
    await send();
    // Never sent; another tool's ignore rule is no reason for a pull to keep it.
    mine({ 'x/only.json': '1\n' });
    theirs({ 'x/.gitignore': null });
    // Push reads only the folder's own rules, so pull keeps the .gitignore for both.json.
    expect(kept(await pull())).toEqual({ 'x/.gitignore': 1 });
    expect([here('x/.gitignore'), here('x/both.json'), here('x/only.json')]).toEqual([
      'both.json\n',
      '1\n',
      undefined,
    ]);
    await send();
    expect(isThere(join(w.repo, repo, 'x/both.json'))).toBe(false);
  });

  it.each(['cannot say', 'cannot compare'])('keeps all it may have to when git %s', async (how) => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/new.md': 'n\n', 'x/k.md': 'k\n' });
    await send();
    mine({ 'x/mine.md': 'm\n' });
    theirs({ 'x/.gitignore': 'other\n', 'x/k.md': '2\n' });
    if (how === 'cannot say') {
      vi.resetModules();
      vi.doMock('./synced-ignore.ts', async (importOriginal) => ({
        ...(await importOriginal<typeof syncedIgnore>()),
        ignoredIn: () => undefined,
      }));
    } else {
      vi.stubEnv('TMPDIR', join(tmp, 'missing'));
    }
    const synced = await pull();
    expect(here('x/a.json')).toBe('1\n');
    expect(here('x/.gitignore')).toBe('a.json\n');
    expect(here('x/k.md')).toBe('2\n');
    expect(here('x/mine.md')).toBe(how === 'cannot say' ? 'm\n' : undefined);
    expect(synced.unsure.size).toBe(how === 'cannot say' ? 1 : 0);
    expect(synced.keptIgnores.size).toBe(how === 'cannot say' ? 0 : 1);
  });

  it('keeps files next to a .gitignore, and says so, when the sync repo cannot be read', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/S.md': 's\n' });
    await send();
    theirs({ 'x/.gitignore': null });
    w.rebase();
    g(['branch', '--unset-upstream'], w.repo);
    const { readForPull } = await import('./synced-state.ts');
    const synced = readForPull(w.repo);
    const head = gitOut(['rev-parse', 'HEAD'], w.repo);
    await step('pull-x', synced, head, head);
    expect(out.join('\n')).toContain('Until then a pull leaves files next to a .gitignore');
    expect([here('x/a.json'), here('x/.gitignore')]).toEqual(['1\n', 'a.json\n']);
  });

  it('still takes a new .gitignore when the sync repo cannot be read', async () => {
    mine({ 'x/S.md': 's\n' });
    await send();
    theirs({ 'x/.gitignore': 'b.json\n' });
    w.rebase();
    g(['branch', '--unset-upstream'], w.repo);
    const { readForPull } = await import('./synced-state.ts');
    const head = gitOut(['rev-parse', 'HEAD'], w.repo);
    await step('pull-x', readForPull(w.repo), head, head);
    expect(here('x/.gitignore')).toBe('b.json\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops with a clear message when a .gitignore in the sync repo cannot be read',
    async () => {
      mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/S.md': 's\n' });
      await send();
      const { readForPull } = await import('./synced-state.ts');
      const synced = readForPull(w.repo);
      const head = gitOut(['rev-parse', 'HEAD'], w.repo);
      chmodSync(join(w.repo, repo, 'x/.gitignore'), 0);
      await expect(step('pull-x', synced, head, head)).rejects.toThrow(
        /could not tell which files in .* are private \(EACCES/,
      );
      expect(here('x/a.json')).toBe('1\n');
    },
  );

  it('never mentions a folder that only this machine has', async () => {
    mine({ 'x/S.md': 's\n' });
    await send();
    mine({ 'own/.gitignore': 'a.json\n', 'own/a.json': '1\n' });
    const synced = await pull();
    // A pull removes a new folder from `.claude` today, but not one that has private files.
    expect(kept(synced)).toEqual(name === 'skills' ? {} : { 'own/.gitignore': 1 });
    expect(here('own/a.json')).toBe('1\n');
    expect(here('own/.gitignore')).toBe('a.json\n');
  });

  it.runIf(process.platform === 'linux')(
    'finds a hidden file when the sync repo spells its folder in another case',
    async () => {
      theirs({ 'Foo/.gitignore': 'a.json\n' });
      mine({ 'FOO/.gitignore': 'a.json\n', 'FOO/a.json': '1\n' });
      // A second name for one file, hidden from the listing, is how a disk that ignores case looks.
      mkdirSync(join(local(), 'Foo'));
      linkSync(join(local(), 'FOO', '.gitignore'), join(local(), 'Foo', '.gitignore'));
      vi.resetModules();
      vi.doMock('./remap.size.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof remapSize>();
        return {
          ...actual,
          listFiles: (...args: Parameters<typeof actual.listFiles>) =>
            actual
              .listFiles(...args)
              .filter((f) => args[0] !== local() || f !== join('Foo', '.gitignore')),
        };
      });
      w.rebase();
      const { findPrivate } = await import('./synced-private.ts');
      const { readForPull } = await import('./synced-state.ts');
      const { syncedRoot } = await import('./synced-roots.ts');
      const priv = findPrivate(syncedRoot(local(), repo, new Set()), readForPull(w.repo));
      expect([...priv.files]).toEqual([join('FOO', 'a.json')]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a .gitignore under the spelling the sync repo has too when the disk ignores case',
    async () => {
      mine({ 'X/.gitignore': 'p\n', 'X/p': 'private\n' });
      theirs({ 'x/.gitignore': 'q\n' });
      w.rebase();
      vi.resetModules();
      vi.doMock('node:fs', asOneFolder(join(local(), 'x'), join(local(), 'X')));
      try {
        const { keepPrivate } = await import('./synced-private.ts');
        const { readForPull } = await import('./synced-state.ts');
        const { syncedRoot } = await import('./synced-roots.ts');
        const keep = keepPrivate(syncedRoot(local(), repo, new Set()), readForPull(w.repo));
        expect([...keep.files].sort()).toEqual(['X/.gitignore', 'X/p', 'x/.gitignore', 'x/p']);
        expect(keep.dirs).toContain('x');
      } finally {
        vi.doUnmock('node:fs');
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'sees an incoming .gitignore that shows a file under another spelling of its folder',
    async () => {
      mine({ '.gitignore': 'p\n', 'X/.gitignore': 'o\n', 'X/p': 'private\n' });
      theirs({ '.gitignore': 'p\n', 'x/.gitignore': '!p\n' });
      w.rebase();
      vi.resetModules();
      // The disk of the sync repo ignores case too.
      vi.doMock('node:fs', asOneFolder(join(w.repo, repo, 'X'), join(w.repo, repo, 'x')));
      try {
        const { keepPrivate } = await import('./synced-private.ts');
        const { readForPull } = await import('./synced-state.ts');
        const { syncedRoot } = await import('./synced-roots.ts');
        const keep = keepPrivate(syncedRoot(local(), repo, new Set()), readForPull(w.repo));
        expect([...keep.files].sort()).toEqual(['X/.gitignore', 'X/p']);
      } finally {
        vi.doUnmock('node:fs');
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a preview does not fail on a folder it cannot read',
    async () => {
      mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/sub/k.md': 'k\n' });
      chmodSync(join(local(), 'x', 'sub'), 0o000);
      const { previewPrivate } = await import('./synced-private.ts');
      const { readForPull } = await import('./synced-state.ts');
      const { syncedRoot } = await import('./synced-roots.ts');
      const root = syncedRoot(local(), repo, new Set());
      expect(previewPrivate(root, readForPull(w.repo)).files.size).toBe(0);
      chmodSync(join(local(), 'x', 'sub'), 0o755);
    },
  );
});

describe('the comparison before a pull', () => {
  it('does not say a kept .gitignore will be replaced', async () => {
    const dir = join(w.proj, '.claude');
    applyFiles(dir, { 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/k.md': 'k\n' });
    w.upstream({
      'shared/extras/p/.claude/x/.gitignore': 'other\n',
      'shared/extras/p/.claude/x/k.md': 'theirs\n',
    });
    w.rebase();
    const { divergenceCheckExtras } = await import('./extras/extras.ts');
    expect(divergenceCheckExtras('ts', undefined, true).replaced).toBe(1);
    expect(out.join('\n')).toContain(join('x', 'k.md'));
    expect(out.join('\n')).not.toContain('.gitignore');
  });
});

describe('a project skill another machine deleted, with changes never sent', () => {
  const skill = 'shared/extras/p/.claude/skills/x/SKILL.md';
  const claude = (): string => join(w.proj, '.claude');

  beforeEach(async () => {
    applyFiles(claude(), { 'skills/x/SKILL.md': '1\n', 'a.md': '1\n' });
    w.upstream({ [skill]: '1\n', 'shared/extras/p/.claude/a.md': '1\n' });
    w.rebase();
    (await import('./synced-record.ts')).recordSynced(null);
    applyFiles(claude(), { 'skills/x/SKILL.md': 'mine\n' });
    w.upstream({ [skill]: null });
    w.rebase();
  });

  it('is removed, saved and named by a pull', async () => {
    (await import('./extras/extras.ts')).remapExtrasPull('pull-x', {});
    expect(isThere(join(claude(), 'skills'))).toBe(false);
    expect(out.join('\n')).toContain('removed 1 skill the sync repo does not have, with changes');
    expect(out.join('\n')).toContain(join(claude(), 'skills', 'x', 'SKILL.md'));
  });

  it('is named too when it is new and was never sent', async () => {
    applyFiles(claude(), { 'skills/new/SKILL.md': 'new\n' });
    (await import('./extras/extras.ts')).remapExtrasPull('pull-x', {});
    expect(out.join('\n')).toContain('removed 2 skills the sync repo does not have');
    expect(out.join('\n')).toContain(join(claude(), 'skills', 'new', 'SKILL.md'));
  });

  it('is named by a file that is gone, not by the .gitignore the pull keeps', async () => {
    applyFiles(claude(), {
      'skills/new/.gitignore': 'priv\n',
      'skills/new/priv': 'p\n',
      'skills/new/SKILL.md': 'new\n',
    });
    (await import('./extras/extras.ts')).remapExtrasPull('pull-x', {});
    expect(isThere(join(claude(), 'skills', 'new', '.gitignore'))).toBe(true);
    expect(out.join('\n')).toContain(join(claude(), 'skills', 'new', 'SKILL.md'));
  });

  it('is named too when a .gitignore that comes with the pull hides it', async () => {
    w.upstream({ 'shared/extras/p/.claude/skills/.gitignore': 'new/\n' });
    w.rebase();
    applyFiles(claude(), { 'skills/new/SKILL.md': 'new\n' });
    (await import('./extras/extras.ts')).remapExtrasPull('pull-x', {});
    expect(out.join('\n')).toContain(join(claude(), 'skills', 'new', 'SKILL.md'));
  });

  it('cannot be told when the folder in the sync repo cannot be read', async () => {
    const { findUnsent } = await import('./synced-unsent.ts');
    const { claudeExtraRoot } = await import('./extras/core.ts');
    const { readForPull } = await import('./synced-state.ts');
    const root = claudeExtraRoot('p', w.proj, { projects: {} });
    expect(findUnsent(root, readForPull(w.repo))?.skills).toHaveLength(1);
    applyFiles(w.repo, { 'shared/extras/p': 'a file\n' });
    expect(findUnsent(root, readForPull(w.repo))).toBeUndefined();
  });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'cannot tell about removed skills when the local folder cannot be looked up',
  async () => {
    const { findUnsent } = await import('./synced-unsent.ts');
    const { claudeExtraRoot } = await import('./extras/core.ts');
    const { readForPull } = await import('./synced-state.ts');
    const synced = readForPull(w.repo);
    chmodSync(w.proj, 0);
    const found = findUnsent(claudeExtraRoot('p', w.proj, { projects: {} }), synced);
    chmodSync(w.proj, 0o700);
    expect(found).toBeUndefined();
  },
);

it('keeps a skill another machine deleted when the sync repo cannot be read', async () => {
  const skills = join(w.home, '.claude', 'skills');
  applyFiles(skills, { 'x/SKILL.md': 'mine\n' });
  w.upstream({ 'shared/skills/x/SKILL.md': '1\n', 'shared/skills/y/SKILL.md': '1\n' });
  w.rebase();
  const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
  w.upstream({ 'shared/skills/x/SKILL.md': null });
  w.rebase();
  const post = gitOut(['rev-parse', 'HEAD'], w.repo);
  g(['branch', '--unset-upstream'], w.repo);
  const { readForPull } = await import('./synced-state.ts');
  const { syncSkillsPull } = await import('./skills-sync.ts');
  syncSkillsPull('pull-x', { pre, post }, readForPull(w.repo));
  expect(readFileSync(join(skills, 'x/SKILL.md'), 'utf8')).toBe('mine\n');
  expect(isThere(join(skills, 'y/SKILL.md'))).toBe(true);
});

it('reads no rules through a link, also where the system cannot refuse one', async () => {
  const { rulesOnDisk } = await import('./synced-ignore.ts');
  applyFiles(tmp, { rules: 'a.json\n' });
  symlinkSync('rules', join(tmp, 'link'));
  expect(rulesOnDisk(join(tmp, 'rules'))?.toString()).toBe('a.json\n');
  expect(rulesOnDisk(join(tmp, 'link'))).toBeUndefined();
  expect(rulesOnDisk(tmp)).toBeUndefined();
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'skips only the Windows shared folder whose .gitignore cannot be read',
  async () => {
    const claude = join(w.home, '.claude');
    w.upstream({
      'shared/commands/.gitignore': 'a.json\n',
      'shared/commands/x.md': '1\n',
      'shared/rules/r.md': '1\n',
    });
    w.rebase();
    applyFiles(join(claude, 'commands'), { '.gitignore': 'a.json\n', 'a.json': 'mine\n' });
    const { applySharedLinksWin32 } = await import('./links.win32.ts');
    const { readForPull } = await import('./synced-state.ts');
    const names = ['commands', 'rules'] as unknown as ValidatedSharedNames;
    const synced = readForPull(w.repo);
    chmodSync(join(w.repo, 'shared/commands/.gitignore'), 0);
    applySharedLinksWin32(names, claude, w.repo, 'pull-x', false, undefined, synced);
    expect(out.join('\n')).toMatch(/commands could not be updated \(EACCES/);
    expect(readFileSync(join(claude, 'commands/a.json'), 'utf8')).toBe('mine\n');
    expect(isThere(join(claude, 'commands/x.md'))).toBe(false);
    expect(readFileSync(join(claude, 'rules/r.md'), 'utf8')).toBe('1\n');
  },
);

describe('the native Windows copy of a shared folder', () => {
  // Only the copy step is that of native Windows, so the link works where the test runs.
  const kinds = process.platform === 'win32' ? ['folder'] : ['folder', 'link'];
  it.each(kinds)('keeps the .gitignore of a private file for a %s', async (kind) => {
    const claude = join(w.home, '.claude');
    w.upstream({
      'shared/commands/z/.gitignore': 'a.json\n',
      'shared/commands/x/.gitignore': 'b\n',
    });
    applyFiles(join(claude, 'commands'), { 'z/.gitignore': 'a.json\n', 'z/a.json': 'mine\n' });
    w.upstreamEdit((clone) => {
      const z = join(clone, 'shared/commands/z');
      rmSync(z, { recursive: true });
      if (kind === 'link') symlinkSync('x', z);
      else applyFiles(z, { '.gitignore/n.md': 'n\n' });
    });
    w.rebase();
    const { applySharedLinksWin32 } = await import('./links.win32.ts');
    const { readForPull } = await import('./synced-state.ts');
    const names = ['commands'] as unknown as ValidatedSharedNames;
    const synced = readForPull(w.repo);
    applySharedLinksWin32(names, claude, w.repo, 'pull-x', false, undefined, synced);
    expect(readFileSync(join(claude, 'commands/z/.gitignore'), 'utf8')).toBe('a.json\n');
    expect(readFileSync(join(claude, 'commands/z/a.json'), 'utf8')).toBe('mine\n');
    expect([...synced.keptIgnores.values()]).toEqual([1]);
  });

  it.each([
    ['only a private file', {}, false],
    // The pull removes this one.
    ['a new file too', { 'z/k.md': 'mine\n' }, false],
  ])('previews what the next push does with a kept folder that has %s', async (_n, more, risk) => {
    const claude = join(w.home, '.claude');
    applyFiles(join(claude, 'commands'), { 'z/.env': 'K=1\n', ...more });
    w.upstream({ 'shared/commands/z': 'file\n' });
    w.rebase();
    const { applySharedLinksWin32 } = await import('./links.win32.ts');
    const { readForPull } = await import('./synced-state.ts');
    const names = ['commands'] as unknown as ValidatedSharedNames;
    const synced = readForPull(w.repo);
    applySharedLinksWin32(names, claude, w.repo, 'pull-x', true, () => undefined, synced);
    expect([...synced.keptFolders.values()].map((kept) => kept.mayBeAtRisk())).toEqual([risk]);
  });
});

describe('a link in place of the whole folder', () => {
  it('has no private files of its own', async () => {
    mkdirSync(join(w.home, '.claude'), { recursive: true });
    symlinkSync(tmp, join(w.home, '.claude', 'skills'));
    const { findPrivate } = await import('./synced-private.ts');
    const { readSynced } = await import('./synced-state.ts');
    const { skillsRoot } = await import('./skills-sync.ts');
    expect(findPrivate(skillsRoot(), readSynced(w.repo)).files.size).toBe(0);
    expect(lstatSync(join(w.home, '.claude', 'skills')).isSymbolicLink()).toBe(true);
  });
});
