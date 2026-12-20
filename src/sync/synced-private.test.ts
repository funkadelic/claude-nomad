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
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as remapSize from './remap.size.ts';
import type * as syncedStateModule from './synced-state.ts';
import type { SyncedState } from './synced-state.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, isThere, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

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
  vi.doUnmock('./synced-state.ts');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

type Files = Record<string, string | null>;

/** What push and pull do right before their rebase. */
const drop = async (): Promise<void> =>
  (await import('./synced-record.ts')).dropHiddenCopies(w.repo, `drop-${runs++}`);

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

  it('still removes and replaces everything a .gitignore does not hide', async () => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/k.md': 'k\n', 'x/gone.md': 'g\n' });
    await send();
    mine({ 'x/k.md': 'edited\n', 'x/new.md': 'new\n' });
    theirs({ 'x/gone.md': null });
    await pull();
    expect([here('x/k.md'), here('x/new.md'), here('x/gone.md')]).toEqual([
      'k\n',
      undefined,
      undefined,
    ]);
  });

  it('leaves private files out of the way of incoming files and folders', async () => {
    mine({ 'x/.gitignore': 'p\nq/\n', 'x/p': 'mine\n', 'x/q/r.json': 'mine\n', 'x/q2': 'k\n' });
    await send();
    rmSync(join(w.repo, repo), { recursive: true });
    g(['checkout', '-q', '--', '.'], w.repo);
    w.upstreamEdit((clone) => {
      applyFiles(join(clone, repo), { 'x/p/f.md': 'theirs\n', 'x/q': 'theirs\n', 'x/n.md': 'n\n' });
      g(['add', '-f', '-A'], clone);
    });
    await pull();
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
    // The global file still hides it here, so the deletion of the .gitignore is taken.
    expect(kept(await pull())).toEqual({});
    expect([here('x/.gitignore'), here('x/both.json'), here('x/only.json')]).toEqual([
      undefined,
      '1\n',
      undefined,
    ]);
  });

  it.each(['cannot say', 'cannot compare'])('keeps all it may have to when git %s', async (how) => {
    mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/new.md': 'n\n', 'x/k.md': 'k\n' });
    await send();
    mine({ 'x/mine.md': 'm\n' });
    theirs({ 'x/.gitignore': 'other\n', 'x/k.md': '2\n' });
    if (how === 'cannot say') {
      vi.resetModules();
      vi.doMock('./synced-state.ts', async (importOriginal) => ({
        ...(await importOriginal<typeof syncedStateModule>()),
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

  it.skipIf(process.platform === 'win32')(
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
      const { syncedRoot } = await import('./synced-files.ts');
      const priv = findPrivate(syncedRoot(local(), repo, new Set()), readForPull(w.repo));
      expect([...priv.files]).toEqual([join('FOO', 'a.json')]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a preview does not fail on a folder it cannot read',
    async () => {
      mine({ 'x/.gitignore': 'a.json\n', 'x/a.json': '1\n', 'x/sub/k.md': 'k\n' });
      chmodSync(join(local(), 'x', 'sub'), 0o000);
      const { previewPrivate } = await import('./synced-private.ts');
      const { readForPull } = await import('./synced-state.ts');
      const { syncedRoot } = await import('./synced-files.ts');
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

describe('copies of private files in the sync repo folder', () => {
  const skills = (): string => join(w.home, '.claude', 'skills');
  const inRepo = (rel: string): string => join(w.repo, 'shared', 'skills', rel);
  const HIDES = { 'x/.gitignore': 'a.json\n', 'x/k.md': 'k\n' };

  it('are removed, and saved only when this machine no longer has the file', async () => {
    // `x/sub` is a plain file here, so nothing can be looked up below it.
    applyFiles(skills(), { ...HIDES, 'x/a.json': 'mine\n', 'x/sub': 'a file\n' });
    applyFiles(inRepo('.'), { ...HIDES, 'x/a.json': 'old\n', 'x/sub/a.json': 'gone\n' });
    await drop();
    expect([isThere(inRepo('x/a.json')), isThere(inRepo('x/sub'))]).toEqual([false, false]);
    expect(readFileSync(inRepo('x/k.md'), 'utf8')).toBe('k\n');
    expect(readFileSync(join(skills(), 'x', 'a.json'), 'utf8')).toBe('mine\n');
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('removed 1 file from the sync repo folder');
    const ts = `drop-${runs - 1}`;
    const saved = join(w.home, '.cache', 'claude-nomad', 'backup', ts, 'repo', 'shared', 'skills');
    expect(readFileSync(join(saved, 'x', 'sub', 'a.json'), 'utf8')).toBe('gone\n');
    expect(isThere(join(saved, 'x', 'a.json'))).toBe(false);
  });

  it.each(['the skills folder', 'one skill'])('stay where %s is a link to them', async (what) => {
    applyFiles(inRepo('.'), { ...HIDES, 'x/a.json': 'only copy\n' });
    mkdirSync(join(w.home, '.claude'), { recursive: true });
    if (what === 'one skill') mkdirSync(skills());
    const [target, link] =
      what === 'one skill' ? [inRepo('x'), join(skills(), 'x')] : [inRepo('.'), skills()];
    symlinkSync(target, link, 'junction');
    await drop();
    expect(readFileSync(inRepo('x/a.json'), 'utf8')).toBe('only copy\n');
    expect(out).toEqual([]);
  });

  it('are found in shared names on native Windows only', async () => {
    const platform = vi.spyOn(process, 'platform', 'get');
    vi.stubEnv('USERPROFILE', w.home);
    applyFiles(w.repo, {
      'shared/commands/.gitignore': 'a.json\n',
      'shared/commands/a.json': '1\n',
    });
    platform.mockReturnValue('linux');
    await drop();
    expect(isThere(join(w.repo, 'shared', 'commands', 'a.json'))).toBe(true);
    platform.mockReturnValue('win32');
    await drop();
    expect(isThere(join(w.repo, 'shared', 'commands', 'a.json'))).toBe(false);
  });

  it('are still removed from skills when path-map.json is damaged or missing', async () => {
    for (const text of ['{', null]) {
      applyFiles(w.repo, { 'path-map.json': text });
      applyFiles(inRepo('.'), { ...HIDES, 'x/a.json': '1\n' });
      await drop();
      expect(isThere(inRepo('x/a.json'))).toBe(false);
    }
  });

  it('stop the command before its rebase when git cannot list them', async () => {
    applyFiles(inRepo('.'), HIDES);
    writeFileSync(join(w.repo, '.git', 'index'), 'damaged');
    await expect(drop()).rejects.toThrow('could not look for copies of private files');
    rmSync(join(w.repo, '.git'), { recursive: true });
    await expect(drop()).resolves.toBeUndefined();
  });
});
