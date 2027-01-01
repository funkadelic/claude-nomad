import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as nodeFs from 'node:fs';
import type * as remapSize from './remap.size.ts';
import type * as syncedIgnore from './synced-ignore.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, isThere } from '../test-support/synced.ts';
import {
  FOLDERS,
  TESTED,
  log,
  recordPath,
  said,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  tmp,
  w,
} from '../test-support/synced-files.ts';

beforeEach(setUpSynced);

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.doUnmock('./remap.size.ts');
  vi.doUnmock('./synced-ignore.ts');
  tearDownSynced();
});

describe.each(TESTED)('push of $name', (folder) => {
  const { name, repo, local, push } = folder;
  const { inRepo, theirs, mine, copy, record, send, dropRecord } = syncedSteps(folder);

  it('sends an edit with the size and time of the synced copy', async () => {
    mine({ 'x/a.md': 'base\n' });
    await send();
    const old = new Date(Date.now() - 60_000);
    utimesSync(inRepo('x/a.md'), old, old);
    // Git remembers that time, and only reads the file again if size or time differ.
    g(['update-index', '--refresh'], w.repo);
    mine({ 'x/a.md': 'mine\n' });
    utimesSync(join(local(), 'x/a.md'), old, old);

    await send();

    expect(w.inOrigin(repo)['x/a.md']).toBe('mine');
    // Linux and macOS never keep the time in a copy, so there only this shows what Windows needs.
    expect(lstatSync(inRepo('x/a.md')).mtimeMs).toBeGreaterThan(old.getTime());
  });

  describe('the rules, file by file', () => {
    const EDIT = { 'x/a.md': 'theirs\n' };
    const GONE = { 'x/a.md': null };
    const MINE = { 'x/a.md': 'mine\n' };

    it.each([
      // [case, has a record, changed here, changed there, in origin after, left, named]
      ['same on both sides', true, {}, {}, 'base', 0, false],
      ['edited there only', true, {}, EDIT, 'theirs', 1, false],
      ['deleted there only', true, {}, GONE, undefined, 1, false],
      ['deleted here only', true, GONE, {}, undefined, 0, false],
      ['deleted here, edited there', true, GONE, EDIT, 'theirs', 0, false],
      ['edited here only', true, MINE, {}, 'mine', 0, false],
      ['edited here, deleted there', true, MINE, GONE, 'mine', 0, false],
      ['edited on both sides', true, MINE, EDIT, 'mine', 0, true],
      ['no record, same on both sides', false, {}, {}, 'base', 0, false],
      ['no record, only here', false, {}, GONE, 'base', 0, false],
      ['no record, differs', false, {}, EDIT, 'base', 0, true],
      ['no record, only there', false, GONE, {}, 'base', 0, false],
    ] as const)('%s', async (caseName, hasRecord, here, there, after, left, isNamed) => {
      // An old copy of a skill file is told from an edit by the sync repo's history.
      const isOldSkill = name === 'skills' && /^no record, (only here|differs)$/.test(caseName);
      mine({ 'x/a.md': 'base\n', 'x/keep.md': 'keep\n' });
      await send();
      if (!hasRecord) dropRecord();
      mine(here);
      theirs(there);

      const synced = await send();

      const theirsAfter = 'x/a.md' in there && there['x/a.md'] === null ? undefined : 'theirs';
      expect(w.inOrigin(repo)['x/a.md']).toBe(isOldSkill ? theirsAfter : after);
      expect(w.inOrigin(repo)['x/keep.md']).toBe('keep');
      expect(synced.left).toBe(isOldSkill && theirsAfter !== undefined ? 1 : left);
      expect(synced.replaced).toEqual(isNamed && !isOldSkill ? [`${repo}/x/a.md`] : []);
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
    });

    it('keeps a file another machine added', async () => {
      mine({ 'x/a.md': 'base\n' });
      await send();
      theirs({ 'other/b.md': 'b\n' });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/a.md': 'base', 'other/b.md': 'b' });
    });
  });

  it('mirrors the folder when origin has no commits yet, whatever another remote has', async () => {
    const fresh = join(tmp, 'fresh');
    g(['init', '-q', '-b', 'main', '--bare', join(tmp, 'empty.git')], tmp);
    g(['clone', '-q', join(tmp, 'empty.git'), fresh], tmp);
    g(['remote', 'add', 'backup', w.origin], fresh);
    g(['fetch', '-q', 'backup'], fresh);
    applyFiles(fresh, { [`${repo}/stale.md`]: 'stale\n' });
    writeFileSync(join(fresh, 'path-map.json'), readFileSync(join(w.repo, 'path-map.json')));
    vi.stubEnv('NOMAD_REPO', fresh);
    mine({ 'x/a.md': 'a\n' });

    const { readSynced } = await import('./synced-state.ts');
    await push(readSynced(fresh));

    expect(readdirSync(join(fresh, repo))).toEqual(['x']);
    await record();
    expect(isThere(recordPath())).toBe(false);
  });

  describe('files a local .gitignore keeps private', () => {
    it.each([
      ['synced it before', true],
      ['has a file of that name from another machine', false],
    ])('stay private when the sync repo %s', async (_n, isOurs) => {
      if (isOurs) {
        mine({ 'x/conf.json': 'shared\n' });
        await send();
      } else theirs({ 'x/conf.json': 'shared\n' });
      mine({ 'x/.gitignore': 'conf.json\n', 'x/conf.json': 'private\n' });
      for (let i = 0; i < 2; i++) {
        expect((await send()).replaced).toEqual([]);
        expect(w.inOrigin(repo)).toEqual({ 'x/.gitignore': 'conf.json', 'x/conf.json': 'shared' });
      }
    });

    describe('that were never synced', () => {
      const PRIVATE = { 'x/private.json': '1\n', 'x/data/d.csv': '1\n' };

      beforeEach(async () => {
        mine({ 'x/S.md': 's\n', 'x/.gitignore': 'private.json\ndata/\n', ...PRIVATE });
        await send();
        expect(Object.keys(w.inOrigin(repo)).sort()).toEqual(['x/.gitignore', 'x/S.md']);
      });

      it.each([
        ['deleted', { 'x/.gitignore': null }],
        ['changed', { 'x/.gitignore': 'other\n' }],
        ['deleted with its folder', { 'x/.gitignore': null, 'x/S.md': null }],
      ])('stay private when another machine has it %s', async (_name, change) => {
        theirs(change);
        mine({ 'x/new.md': 'new\n' });
        const synced = await send();
        const sent = w.inOrigin(repo);
        expect(Object.keys(sent)).not.toContain('x/private.json');
        expect(Object.keys(sent)).not.toContain('x/data/d.csv');
        expect(sent['x/new.md']).toBe('new');
        expect(synced.unchecked).toEqual([]);
        expect(isThere(inRepo('x/private.json'))).toBe(false);
        expect(isThere(join(local(), 'x', 'private.json'))).toBe(true);
        // And again, with the record the first push wrote.
        await send();
        expect(w.inOrigin(repo)).toEqual(sent);
      });

      it.each([
        ['added one', {}],
        ['changed one that is missing here', { 'x/sub/.gitignore': 'none\n' }],
      ])('stay private when another machine %s that shows them', async (_name, own) => {
        mine({ 'x/sub/private.json': '1\n', 'x/sub/k.md': 'k\n', ...own });
        await send();
        for (const rel of Object.keys(own)) rmSync(join(local(), rel));
        theirs({ 'x/sub/.gitignore': '!private.json\n' });
        mine({ 'x/sub/new.md': 'new\n' });
        await send();
        const sent = w.inOrigin(repo);
        expect(sent['x/sub/.gitignore']).toBe('!private.json');
        expect(sent['x/sub/new.md']).toBe('new');
        expect(Object.keys(sent)).not.toContain('x/sub/private.json');
        expect(isThere(join(local(), 'x', 'sub', 'private.json'))).toBe(true);
      });

      it('stay private in a skill that is a clone of its own', async () => {
        theirs({ 'x/.gitignore': null });
        g(['init', '-q'], join(local(), 'x'));
        w.rebase();
        const { readSynced } = await import('./synced-state.ts');
        const { planFiles } = await import('./synced-files.ts');
        const { syncedRoot } = await import('./synced-roots.ts');
        const plan = planFiles(syncedRoot(local(), repo, new Set()), readSynced(w.repo));
        expect(plan.held.sort()).toEqual([join('x', 'data', 'd.csv'), join('x', 'private.json')]);
        expect(plan.copy).not.toContain(join('x', 'private.json'));
      });

      it('are held back, and named, when git cannot say', async () => {
        theirs({ 'x/.gitignore': null });
        mine({ 'x/new.md': 'new\n' });
        vi.resetModules();
        vi.doMock('./synced-ignore.ts', async (importOriginal) => ({
          ...(await importOriginal<typeof syncedIgnore>()),
          ignoredIn: () => undefined,
        }));
        const synced = await send();
        const names = ['x/data/d.csv', 'x/new.md', 'x/private.json'].map((f) => `${repo}/${f}`);
        expect(synced.unchecked.sort()).toEqual(names);
        expect(w.inOrigin(repo)).toEqual({ 'x/S.md': 's' });
      });

      it('never leave a copy in the sync repo, whose own .gitignore could stop hiding it', () => {
        expect(isThere(inRepo('x/.gitignore'))).toBe(true);
        expect(isThere(inRepo('x/private.json'))).toBe(false);
        expect(isThere(inRepo('x/data'))).toBe(false);
      });

      it('are left out of the dry-run scan too', async () => {
        theirs({ 'x/.gitignore': null });
        w.rebase();
        const { readSynced } = await import('./synced-state.ts');
        const { stageFiles } = await import('./synced-apply.ts');
        const { syncedRoot } = await import('./synced-roots.ts');
        const tree = join(tmp, 'tree');
        expect(stageFiles(syncedRoot(local(), repo, new Set()), readSynced(w.repo), tree)).toBe(0);
        expect(isThere(tree)).toBe(false);
      });
    });
  });

  it('still copies a file that only the global ignore file hides, for a pull to find', async () => {
    writeFileSync(join(tmp, 'global-ignore'), '*.log\n');
    const line = `[core]\n\texcludesFile = ${join(tmp, 'global-ignore').replaceAll('\\', '/')}\n`;
    writeFileSync(join(tmp, 'gitconfig'), line);
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmp, 'gitconfig'));
    mine({ 'x/.gitignore': 'venv/\n', 'x/a.md': 'a\n', 'x/notes.log': 'n\n' });
    await copy();
    expect(isThere(inRepo('x/notes.log'))).toBe(true);
  });

  it('counts the files only the sync repo has, leaving out what was replaced', async () => {
    theirs({ 'x/a.md': 'a\n', 'y/b.md': 'b\n', z: 'z\n' });
    mine({ 'z/c.md': 'c\n' });
    execFileSync('mkfifo', [join(local(), 'pipe')]);
    const synced = await send();
    expect([synced.kept, synced.record]).toEqual([2, undefined]);
    expect((await send()).record).toBeDefined();
  });

  describe('with no real folder on this machine', () => {
    const backup = (): string => join(w.home, '.cache', 'claude-nomad', 'backup');
    const take = { missing: () => undefined, 'a link': () => symlinkSync(tmp, local()) };

    beforeEach(async () => {
      mine({ 'x/a.md': 'a\n' });
      theirs({ 'other/b.md': 'b\n' });
      await send();
      applyFiles(w.repo, { [`${repo}/x/draft.md`]: 'draft\n', [`${repo}/x/a.md`]: 'draft\n' });
      rmSync(inRepo('other'), { recursive: true });
    });

    it.each(Object.entries(take))(
      '%s: leftovers do not go out, and nothing synced is removed',
      async (_n, put) => {
        rmSync(local(), { recursive: true });
        put();
        w.rebase();
        const before = gitOut(['status', '--porcelain'], w.repo);
        expect(before).not.toBe('');
        const { readSynced } = await import('./synced-state.ts');
        await push(readSynced(w.repo), true);
        expect(gitOut(['status', '--porcelain'], w.repo)).toBe(before);
        expect(said()).toContain(`would undo changes to 3 files in ${repo} of the sync repo`);

        await push(readSynced(w.repo));

        expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
        expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('a\n');
        expect(said()).toContain(`undid changes to 3 files in ${repo} of the sync repo`);
        const saved = readdirSync(backup()).map((ts) =>
          join(backup(), ts, 'repo', repo, 'x/draft.md'),
        );
        expect(saved.filter(isThere)).toHaveLength(1);
        log.length = 0;
        await push(readSynced(w.repo));
        expect(said()).not.toContain('undid');
      },
    );

    it('a link to the repo folder itself keeps the edits made through it', async () => {
      rmSync(local(), { recursive: true });
      symlinkSync(join(w.repo, repo), local());
      await copy();
      expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('draft\n');
    });

    it('changes nothing before the first push, when there is nothing to go back to', async () => {
      rmSync(local(), { recursive: true });
      const { readSynced } = await import('./synced-state.ts');
      await push({ ...readSynced(w.repo), firstCommit: '', theirs: new Map() });
      expect(readFileSync(inRepo('x/draft.md'), 'utf8')).toBe('draft\n');
    });
  });

  describe('a folder that is a link to its own copy in the sync repo', () => {
    beforeEach(async () => {
      mine({ 'x/a.md': 'a\n', 'x/b.md': 'b\n', 'y/a.md': 'y\n' });
      await send();
      rmSync(join(local(), 'x'), { recursive: true });
      symlinkSync(inRepo('x'), join(local(), 'x'));
    });

    it('stays as it is in the sync repo', async () => {
      const synced = await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/a.md': 'a', 'x/b.md': 'b', 'y/a.md': 'y' });
      expect(lstatSync(inRepo('x')).isDirectory()).toBe(true);
      expect(readlinkSync(join(local(), 'x'))).toBe(inRepo('x'));
      expect([synced.replaced, synced.spared, synced.unsent, synced.kept]).toEqual([[], [], [], 0]);
    });

    it('sends the edits made through it, also when the rest of the folder is put back', async () => {
      applyFiles(inRepo('x'), { 'a.md': 'edit\n', 'b.md': null, 'new.md': 'new\n' });
      applyFiles(inRepo('y'), { 'a.md': 'left by a stopped push\n' });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/a.md': 'edit', 'x/new.md': 'new', 'y/a.md': 'y' });
    });

    it('is not sent as a link after another machine deleted it', async () => {
      theirs({ 'x/a.md': null, 'x/b.md': null });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'y/a.md': 'y' });
    });

    it('is not sent after such a deletion when the link spells the name differently', async () => {
      const spelled = inRepo('x').replace(/x$/, 'X');
      rmSync(join(local(), 'x'));
      symlinkSync(spelled, join(local(), 'x'));
      theirs({ 'x/a.md': null, 'x/b.md': null });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'y/a.md': 'y' });
    });

    // Only a disk that respects case can have both folders.
    it.skipIf(process.platform !== 'linux')(
      'is not confused with another folder whose name differs only in case',
      async () => {
        applyFiles(w.repo, { [`${repo}/X/a.md`]: 'other\n' });
        rmSync(join(local(), 'x'));
        symlinkSync(inRepo('X'), join(local(), 'x'));
        const { isOwnLink } = await import('./synced-roots.ts');
        expect(isOwnLink(join(local(), 'x'), inRepo('x'))).toBe(false);
      },
    );

    it('is known as its own link also when the sync repo path is relative', async () => {
      const { isOwnLink } = await import('./synced-roots.ts');
      rmSync(inRepo('x'), { recursive: true });
      const own = relative(process.cwd(), inRepo('x'));
      expect(isOwnLink(join(local(), 'x'), own)).toBe(true);
    });

    it('is left alone when the link reaches it another way, never-sync names too', async () => {
      const alias = join(tmp, 'alias');
      symlinkSync(w.repo, alias);
      rmSync(join(local(), 'x'));
      symlinkSync(join(alias, repo, 'x'), join(local(), 'x'));
      theirs({ 'x/settings.local.json': '{}\n' });
      await send();
      expect(Object.keys(w.inOrigin(repo)).sort()).toEqual([
        'x/a.md',
        'x/b.md',
        'x/settings.local.json',
        'y/a.md',
      ]);
    });

    it('is deleted there once the link is removed here', async () => {
      await send();
      rmSync(join(local(), 'x'));
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'y/a.md': 'y' });
    });
  });

  describe('changes made in the sync repo itself', () => {
    const backups = (): string => join(w.home, '.cache', 'claude-nomad', 'backup');
    /** Where the last push saved a file of this folder. */
    const saved = (rel: string): string => {
      const runs = existsSync(backups()) ? readdirSync(backups()) : [];
      const last = runs.toSorted((x, y) => Number(x.slice(3)) - Number(y.slice(3))).at(-1);
      return join(backups(), last ?? 'none', 'repo', repo, rel);
    };
    const edit = (files: Record<string, string | null>): void => applyFiles(inRepo('.'), files);
    const unlessWindows = process.platform === 'win32' ? it.skip : it;

    beforeEach(async () => {
      mine({ 'x/a.md': 'a\n', 'x/b.md': 'b\n' });
      await send();
      rmSync(backups(), { recursive: true, force: true });
      log.length = 0;
    });

    const KINDS: [string, () => void, string, string][] = [
      ['a new file', () => edit({ 'x/new.md': 'hand\n' }), 'x/new.md', 'a\n'],
      ['an edit', () => edit({ 'x/a.md': 'hand\n' }), 'x/a.md', 'a\n'],
      [
        'an edit of a file that changed here too',
        () => {
          edit({ 'x/a.md': 'hand\n' });
          mine({ 'x/a.md': 'mine\n' });
        },
        'x/a.md',
        'mine\n',
      ],
      [
        'staged changes',
        () => {
          edit({ 'x/a.md': 'hand\n' });
          g(['add', '-A'], w.repo);
        },
        'x/a.md',
        'a\n',
      ],
      [
        'a folder in place of a file',
        () => edit({ 'x/a.md': null, 'x/a.md/c.md': 'hand\n' }),
        'x/a.md/c.md',
        'a\n',
      ],
      ['a new skill or folder', () => edit({ 'only/S.md': 'hand\n' }), 'only/S.md', 'a\n'],
    ];

    it.each(KINDS)(
      'are saved and named before they are undone: %s',
      async (_n, make, rel, after) => {
        make();
        const named = `file versions from the sync repo that were never sent: ${repo}/${rel}. An earlier run of nomad left them there, or someone edited the sync repo by hand. `;
        const { readSynced } = await import('./synced-state.ts');
        const before = gitOut(['status', '--porcelain', '-uall'], w.repo);
        await push(readSynced(w.repo), true);
        expect(said()).toContain(`would clear ${named}${local()} stays as it is.`);
        expect(existsSync(backups())).toBe(false);
        expect(gitOut(['status', '--porcelain', '-uall'], w.repo)).toBe(before);

        await push(readSynced(w.repo));

        expect(readFileSync(saved(rel), 'utf8')).toBe('hand\n');
        const copies = saved('').slice(0, -repo.length - 1);
        expect(said()).toContain(
          `cleared ${named}Copies are in ${copies}. ${local()} stays as it is.`,
        );
        expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe(after);
        expect(isThere(inRepo('x/new.md')) || isThere(inRepo('only'))).toBe(false);

        log.length = 0;
        await push(readSynced(w.repo));
        expect(said()).toBe('');
      },
    );

    unlessWindows(
      'are saved and named when a link or an exec bit is all that changed',
      async () => {
        rmSync(inRepo('x/a.md'));
        symlinkSync('nowhere', inRepo('x/a.md'));
        chmodSync(inRepo('x/b.md'), 0o755);
        await copy();
        expect(said()).toContain(`never sent: ${repo}/x/a.md, ${repo}/x/b.md. `);
        expect(readlinkSync(saved('x/a.md'))).toBe('nowhere');
        expect(lstatSync(saved('x/b.md')).mode & 0o100).toBe(0o100);
        expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
      },
    );

    unlessWindows('are named with nothing a terminal would act on', async () => {
      edit({ 'x/\u001b[2Jn.md': 'hand\n' });
      await copy();
      expect(said()).toContain('never sent');
      expect(said()).not.toContain('\u001b');
    });

    unlessWindows('are undone without a word when they are neither files nor links', async () => {
      edit({ 'x/new.md': 'hand\n' });
      execFileSync('mkfifo', [join(local(), 'pipe')]);
      if (name === 'skills') execFileSync('mkfifo', [inRepo('x/pipe')]);
      await copy();
      expect(said()).toContain(`never sent: ${repo}/x/new.md. `);
      expect(isThere(inRepo('x/pipe'))).toBe(false);
    });

    it('are named by folder for a clone', async () => {
      edit({ 'x/clone/S.md': 'hand\n' });
      g(['init', '-q'], inRepo('x/clone'));
      await copy();
      expect(said()).toContain(`never sent: ${repo}/x/clone/. `);
      expect(readFileSync(saved('x/clone/S.md'), 'utf8')).toBe('hand\n');
      expect(isThere(inRepo('x/clone'))).toBe(false);
    });

    it('get no message when nothing is lost', async () => {
      edit({ 'x/a.md': 'mine\n', 'x/b.md': null, 'x/new.md': 'new\n', 'x/.gitkeep': '' });
      mine({ 'x/a.md': 'mine\n', 'x/new.md': 'new\n' });
      await copy();
      expect(said()).toBe('');
      expect(readFileSync(inRepo('x/b.md'), 'utf8')).toBe('b\n');
      // An ordinary edit on this machine replaces the synced version, which git has.
      mine({ 'x/b.md': 'mine\n' });
      await copy();
      expect(said()).toBe('');
      if (name === 'skills') expect(existsSync(backups())).toBe(false);
    });

    describe('in a file that is too large to read', () => {
      const LARGE = 100 * 1024 * 1024 + 1;

      it('are saved and named', async () => {
        vi.resetModules();
        // Node refuses to read a file from 2 GiB on.
        vi.doMock('node:fs', async (importOriginal) => {
          const actual = await importOriginal<typeof nodeFs>();
          const readFile = (...args: Parameters<typeof readFileSync>): unknown => {
            if (typeof args[0] === 'string' && actual.lstatSync(args[0]).size >= LARGE) {
              throw new RangeError('File size is greater than 2 GiB');
            }
            return actual.readFileSync(...args);
          };
          return { ...actual, readFileSync: readFile };
        });
        for (const file of ['x/a.md', 'x/b.md']) truncateSync(inRepo(file), LARGE);
        mine({ 'x/b.md': null });
        const { readSynced } = await import('./synced-state.ts');
        await push(readSynced(w.repo));
        expect(said()).toContain(`never sent: ${repo}/x/a.md, ${repo}/x/b.md. `);
        expect(isThere(inRepo('x/b.md'))).toBe(false);
        expect(lstatSync(saved('x/a.md')).size).toBe(LARGE);
        expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('a\n');
      });

      it('get no message when this machine has the same file', async () => {
        edit({ 'x/big': '' });
        mine({ 'x/big': '' });
        for (const file of [inRepo('x/big'), join(local(), 'x', 'big')]) truncateSync(file, LARGE);
        const { readSynced } = await import('./synced-state.ts');
        await push(readSynced(w.repo));
        expect(said()).toBe('');
      });
    });

    it('are not said to be undone in the preview of a sync, whose pull takes them over', async () => {
      edit({ 'x/a.md': 'hand\n' });
      const { readSynced } = await import('./synced-state.ts');
      await push({ ...readSynced(w.repo), isPulledFirst: true }, true);
      expect(said()).toBe('');
    });

    it('are saved without a word where git ignores the file, as nomad copies those too', async () => {
      applyFiles(join(w.repo, '.git', 'info'), { exclude: '*.log\n' });
      mine({ 'x/n.log': 'one\n' });
      await copy();
      mine({ 'x/n.log': 'two\n' });
      await copy();
      expect(said()).toBe('');
      expect(readFileSync(saved('x/n.log'), 'utf8')).toBe('one\n');
      expect(readFileSync(inRepo('x/n.log'), 'utf8')).toBe('two\n');
    });

    unlessWindows('stay when they were made through a link to that folder', async () => {
      rmSync(join(local(), 'x'), { recursive: true });
      symlinkSync(inRepo('x'), join(local(), 'x'));
      edit({ 'x/a.md': 'hand\n' });
      await copy();
      expect(said()).toBe('');
      expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('hand\n');
    });
  });

  describe('what a stopped push left in the sync repo', () => {
    beforeEach(async () => {
      mine({ 'x/a.md': 'base\n' });
      theirs({ 'other/b.md': 'b\n' });
      await send();
    });

    it('is not published once this machine no longer has it', async () => {
      applyFiles(join(w.repo, repo), { 'x/new.md': 'secret\n', 'x/a.md': 'secret\n' });
      rmSync(inRepo('other'), { recursive: true });
      await copy();
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
      expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('base\n');
      expect(readFileSync(inRepo('other/b.md'), 'utf8')).toBe('b\n');
    });

    it('is undone for an exec bit too', async () => {
      chmodSync(inRepo('x/a.md'), 0o755);
      await copy();
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
    });

    it('leaves the version of a file another machine changed inside an unsent commit', async () => {
      const lines = Array.from({ length: 9 }, (_, i) => `${i}\n`);
      const edit = (n: number, text: string): string => lines.with(n, text).join('');
      mine({ 'x/a.md': lines.join('') });
      await send();
      mine({ 'x/a.md': edit(0, 'mine\n') });
      await copy();
      w.commit();
      theirs({ 'x/a.md': edit(8, 'theirs\n') });
      mine({ 'x/a.md': lines.join('') });

      const synced = await send();

      expect(synced.left).toBe(1);
      expect(`${w.inOrigin(repo)['x/a.md']}\n`).toBe(edit(8, 'theirs\n'));
    });
  });

  describe('files, folders and links that change type', () => {
    const link = (target: string, rel: string): void => {
      rmSync(join(local(), rel), { recursive: true, force: true });
      mkdirSync(dirname(join(local(), rel)), { recursive: true });
      symlinkSync(target, join(local(), rel));
    };

    it('sends a file that became a folder, and back', async () => {
      mine({ 'x/a': 'file\n' });
      await send();
      mine({ 'x/a': null, 'x/a/b.md': 'b\n' });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/a/b.md': 'b' });
      mine({ 'x/a': 'file\n' });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/a': 'file' });
    });

    it('names a file of another machine that stood where this one now has a folder', async () => {
      mine({ 'x/keep.md': 'k\n' });
      await send();
      theirs({ 'x/a': 'theirs\n', 'x/b/c.md': 'theirs\n' });
      mine({ 'x/a/b.md': 'b\n', 'x/b': 'file\n' });
      const synced = await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/a/b.md': 'b', 'x/b': 'file', 'x/keep.md': 'k' });
      expect(synced.replaced.sort()).toEqual([`${repo}/x/a`, `${repo}/x/b/c.md`]);
    });

    it('sends links as links, a dangling one included, and never their targets', async () => {
      mine({ 'x/a.md': 'a\n', 'x/b.md': 'b\n' });
      await send();
      link('b.md', 'x/a.md');
      link('nowhere', 'x/gone');
      await send();
      expect(readlinkSync(inRepo('x/a.md'))).toBe('b.md');
      expect(w.inOrigin(repo)['x/gone']).toBe('nowhere');
      expect((await send()).replaced).toEqual([]);
      mine({ 'x/a.md': 'a\n' });
      await send();
      expect(w.inOrigin(repo)['x/a.md']).toBe('a');
    });

    it.skipIf(process.platform === 'win32')(
      'ignores something that is neither a file nor a link',
      async () => {
        mine({ 'x/a.md': 'a\n' });
        execFileSync('mkfifo', [join(local(), 'x', 'pipe')]);
        await send();
        expect(w.inOrigin(repo)).toEqual({ 'x/a.md': 'a' });
      },
    );

    it('removes a link at the folder itself without touching what it points to', async () => {
      const outside = join(tmp, 'outside');
      applyFiles(outside, { 'x/a.md': 'outside\n', 'y.md': 'y\n' });
      mine({ 'x/a.md': 'a\n' });
      await send();
      rmSync(join(w.repo, repo), { recursive: true });
      symlinkSync(outside, join(w.repo, repo));
      await copy();
      expect(lstatSync(join(w.repo, repo)).isDirectory()).toBe(true);
      expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('a\n');
      expect(readFileSync(join(outside, 'x', 'a.md'), 'utf8')).toBe('outside\n');
      expect(readFileSync(join(outside, 'y.md'), 'utf8')).toBe('y\n');
    });

    it('replaces a plain file at the folder itself', async () => {
      mine({ 'x/a.md': 'a\n' });
      applyFiles(w.repo, { [repo]: 'a file\n' });
      await copy();
      expect(readFileSync(inRepo('x/a.md'), 'utf8')).toBe('a\n');
    });

    it.each(['link', 'file'])('refuses a %s in place of a parent folder', async (kind) => {
      const { NomadFatal } = await import('../core/utils.ts');
      mine({ 'x/a.md': 'a\n' });
      w.rebase();
      const { readSynced } = await import('./synced-state.ts');
      const synced = readSynced(w.repo);
      const parent = dirname(join(w.repo, repo));
      const outside = join(tmp, 'outside');
      mkdirSync(outside);
      rmSync(parent, { recursive: true, force: true });
      mkdirSync(dirname(parent), { recursive: true });
      if (kind === 'link') symlinkSync(outside, parent);
      else writeFileSync(parent, 'file\n');
      // Extras creates `shared/extras` itself, which must not hide the refusal either.
      await expect(push(synced)).rejects.toThrow(NomadFatal);
      expect(readdirSync(outside)).toEqual([]);
    });
  });

  it.skipIf(process.platform === 'win32')(
    'sends an exec bit change, unless git ignores exec bits here',
    async () => {
      const mode = (): string =>
        gitOut(['ls-tree', 'main', `${repo}/x/a.sh`], w.origin).split(' ')[0];
      mine({ 'x/a.sh': 'a\n' });
      await send();
      chmodSync(join(local(), 'x', 'a.sh'), 0o755);
      expect((await send()).replaced).toEqual([]);
      expect(mode()).toBe('100755');
      g(['config', 'core.filemode', 'false'], w.repo);
      chmodSync(join(local(), 'x', 'a.sh'), 0o644);
      const synced = await send();
      expect(mode()).toBe('100755');
      expect([synced.left, synced.replaced]).toEqual([0, []]);
    },
  );

  describe('line endings', () => {
    it.each([
      ['* text=auto\n', 'false'],
      ['', 'true'],
    ])('a CRLF copy is not a change (attributes %j, autocrlf %s)', async (attrs, autocrlf) => {
      w.upstream({ '.gitattributes': attrs });
      g(['config', 'core.autocrlf', autocrlf], w.repo);
      mine({ 'x/a.md': 'one\ntwo\n' });
      await send();
      mine({ 'x/a.md': 'one\r\ntwo\r\n' });
      theirs({ 'x/a.md': 'theirs\n' });
      const synced = await send();
      expect([synced.left, synced.replaced]).toEqual([1, []]);
      expect(w.inOrigin(repo)['x/a.md']).toBe('theirs');
    });

    it('asks git about them once when this machine and the sync repo have the same copy', async () => {
      g(['config', 'core.autocrlf', 'true'], w.repo);
      mine({ 'x/a.md': 'one\r\ntwo\r\n' });
      await send();
      const trace = join(tmp, 'trace');
      vi.stubEnv('GIT_TRACE2_EVENT', trace);
      const { readSynced } = await import('./synced-state.ts');
      await push(readSynced(w.repo), true);
      vi.stubEnv('GIT_TRACE2_EVENT', undefined);
      const calls = readFileSync(trace, 'utf8').split('\n');
      const asked = calls.filter((c) => c.includes('"event":"start"') && c.includes('check-attr'));
      expect(asked).toHaveLength(1);
    });

    it('a CRLF-only edit is sent where git stores line endings as they are', async () => {
      w.upstream({ '.gitattributes': '* -text\n' });
      mine({ 'x/a.md': 'one\ntwo\n' });
      await send();
      mine({ 'x/a.md': 'one\r\ntwo\r\n' });
      await send();
      expect(w.inOrigin(repo)['x/a.md']).toBe('one\r\ntwo');
    });
  });

  it.runIf(process.platform === 'linux')(
    'takes a name that only changed case for the same file where the disk does',
    async () => {
      mine({ 'x/Note.md': 'base\n' });
      await send();
      // A hard link with one spelling hidden from the listing is how such a disk looks to nomad.
      const dir = join(local(), 'x');
      linkSync(join(dir, 'Note.md'), join(dir, 'note.md'));
      vi.resetModules();
      vi.doMock('./remap.size.ts', async (importOriginal) => {
        const actual = await importOriginal<typeof remapSize>();
        return {
          ...actual,
          listFiles: (...args: Parameters<typeof actual.listFiles>) =>
            actual
              .listFiles(...args)
              .filter((f) => args[0] !== local() || f !== join('x', 'Note.md')),
        };
      });
      const synced = await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/Note.md': 'base' });
      expect([synced.left, synced.replaced]).toEqual([0, []]);
    },
  );

  it.runIf(process.platform === 'linux')(
    'holds back a hidden file when the sync repo spells its folder in another case',
    async () => {
      theirs({ 'Foo/S.md': 's\n', 'Foo/.gitignore': 'private.json\n' });
      mine({ 'foo/private.json': '1\n', 'foo/.gitignore': 'private.json\n' });
      // How a disk that ignores case looks to nomad, as above.
      mkdirSync(join(local(), 'Foo'));
      linkSync(join(local(), 'foo', '.gitignore'), join(local(), 'Foo', '.gitignore'));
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
      const { readSynced } = await import('./synced-state.ts');
      const { planFiles } = await import('./synced-files.ts');
      const { syncedRoot } = await import('./synced-roots.ts');
      const plan = planFiles(syncedRoot(local(), repo, new Set()), readSynced(w.repo));
      expect(plan.held).toEqual([join('foo', 'private.json')]);
    },
  );

  it.runIf(process.platform === 'linux')(
    'sends a case-only rename as a rename where the disk has two files',
    async () => {
      mine({ 'x/Note.md': 'base\n' });
      await send();
      mine({ 'x/Note.md': null, 'x/note.md': 'base\n' });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/note.md': 'base' });
      theirs({ 'x/NOTE.md': 'theirs\n' });
      await send();
      expect(w.inOrigin(repo)).toEqual({ 'x/note.md': 'base', 'x/NOTE.md': 'theirs' });
    },
  );

  it('never sends, records or counts a never-sync name, and removes it from the repo', async () => {
    mine({ 'x/a.md': 'a\n', 'x/settings.local.json': 'mine\n' });
    theirs({ 'x/.env': 'theirs\n', 'x/settings.local.json': 'theirs\n' });
    const synced = await send();
    expect(w.inOrigin(repo)).toEqual({ 'x/a.md': 'a' });
    expect([synced.left, synced.replaced]).toEqual([0, []]);
    const saved = JSON.parse(readFileSync(recordPath(), 'utf8')) as { files: object };
    expect(Object.keys(saved.files).filter((key) => !key.startsWith(`${repo}/\0`))).toEqual([
      `${repo}/x/a.md\0${join(local(), 'x', 'a.md')}`,
    ]);
  });

  it('checks for line endings in more files than one git command takes', async () => {
    g(['config', 'core.autocrlf', 'true'], w.repo);
    const many = (eol: string): Record<string, string> =>
      Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`x/${i}.md`, `${i}${eol}`]));
    mine(many('\n'));
    await send();
    mine(many('\r\n'));
    w.upstreamEdit((clone) => rmSync(join(clone, repo), { recursive: true }));
    expect((await send()).left).toBe(60);
  });
});

describe('names only one folder leaves out', () => {
  it('skills: removes gsd skills and Claude Code folders from the repo, and never sends them', async () => {
    const [skills] = FOLDERS;
    const hidden = ['gsd-a', 'synced', '.trash', '.staging'];
    const own = ['mine/synced', 'mine/.trash'];
    applyFiles(
      skills.local(),
      Object.fromEntries([...hidden, ...own].map((dir) => [`${dir}/S.md`, 'x\n'])),
    );
    w.upstreamEdit((clone) => applyFiles(join(clone, skills.repo), { 'gsd-b/S.md': 'x\n' }));
    w.rebase();
    const { readSynced } = await import('./synced-state.ts');
    await skills.push(readSynced(w.repo));
    w.commit();
    expect(gitOut(['ls-files', skills.repo], w.repo).split('\n')).toEqual([
      'shared/skills/mine/.trash/S.md',
      'shared/skills/mine/synced/S.md',
    ]);
  });

  it('.claude: never opens worktrees/ or projects/', async () => {
    const [, claude] = FOLDERS;
    applyFiles(claude.local(), { 'a.md': 'a\n', 'worktrees/w/x': 'x\n', 'projects/p/x': 'x\n' });
    for (const dir of ['worktrees', 'projects']) chmodSync(join(claude.local(), dir), 0o000);
    const { readSynced } = await import('./synced-state.ts');
    await claude.push(readSynced(w.repo));
    for (const dir of ['worktrees', 'projects']) chmodSync(join(claude.local(), dir), 0o755);
    expect(readdirSync(join(w.repo, claude.repo))).toEqual(['a.md']);
  });
});

it('leaves an old copy without a record to the pull that follows, except in a skill', async () => {
  const [folder, skill] = ['shared/extras/p/.claude/commands', 'shared/extras/p/.claude/skills/s'];
  for (const text of ['one\n', 'two\n']) {
    w.upstream({ [`${folder}/old.md`]: text, [`${folder}/own.md`]: text, [`${skill}/a.md`]: text });
  }
  // With a file that only one side has, push sends the skill whole, its old files too.
  const [md, gone] = [`${skill}/SKILL.md`, `${skill}/gone.md`];
  w.upstream({ [md]: 'theirs\n', [gone]: 'one\n' });
  w.upstream({ [gone]: null });
  w.rebase();
  const here = join(w.proj, '.claude');
  applyFiles(here, { 'commands/old.md': 'one\n', 'commands/own.md': 'mine\n' });
  applyFiles(join(here, 'skills', 's'), {
    'a.md': 'one\n',
    'gone.md': 'one\n',
    'SKILL.md': 'mine\n',
  });
  const { planFiles } = await import('./synced-files.ts');
  const { readSynced } = await import('./synced-state.ts');
  const { claudeExtraRoot } = await import('./extras/core.ts');
  const root = claudeExtraRoot('p', w.proj, { projects: { p: { 'test-host': w.proj } } });
  const plan = (isBeforePull: boolean): string[] =>
    planFiles(root, { ...readSynced(w.repo), isBeforePull }).replaced.sort();
  const [old, own] = ['old.md', 'own.md'].map((name) => join('commands', name));
  const whole = ['SKILL.md', 'a.md'].map((name) => join('skills', 's', name));
  expect(plan(false)).toEqual([old, own, ...whole]);
  expect(plan(true)).toEqual([own, ...whole]);
  applyFiles(here, { 'commands/old.md': null, 'commands/own.md': null });
  expect(plan(true)).toEqual(whole);
});

it('leaves files alone that a rebase merged, and remembers what is here as an old copy', async () => {
  const skill = 'shared/skills/s';
  const here = join(w.home, '.claude', 'skills', 's');
  w.upstream({ [`${skill}/a.md`]: '1\n', [`${skill}/b.md`]: '1\n', [`${skill}/gone.md`]: '1\n' });
  w.rebase();
  applyFiles(here, { 'a.md': '1\n', 'b.md': '1\n', 'gone.md': '1\n' });
  const { recordSynced } = await import('./synced-record.ts');
  const { planFiles } = await import('./synced-files.ts');
  const { readSynced } = await import('./synced-state.ts');
  const { skillsRoot } = await import('./skills-sync.ts');
  recordSynced(null);
  applyFiles(here, { 'a.md': 'mine\n', 'b.md': 'mine\n', 'gone.md': 'mine\n' });
  w.upstream({
    [`${skill}/a.md`]: 'both\n',
    [`${skill}/gone.md`]: null,
    [`${skill}/new.md`]: '1\n',
  });
  w.rebase();
  const paths = ['a.md', 'gone.md', 'new.md'].map((name) => `${skill}/${name}`);
  const merged = new Set(paths);
  const verdicts = (more: { merged?: ReadonlySet<string> } = {}): Record<string, string> =>
    Object.fromEntries(
      planFiles(skillsRoot(), { ...readSynced(w.repo), ...more }).rows.map((r) => [
        r.repoPath.slice(skill.length + 1),
        r.verdict,
      ]),
    );
  const left = { 'a.md': 'leave', 'gone.md': 'leave', 'new.md': 'keep' };
  expect(verdicts()).toMatchObject({ 'a.md': 'replace' });
  expect(verdicts({ merged })).toEqual({ ...left, 'b.md': 'copy' });
  // The next push still knows it, without being told.
  recordSynced(null, { synced: { ...readSynced(w.repo), merged } });
  expect(verdicts()).toMatchObject(left);
  // One that is the same, or private, needs no word.
  applyFiles(here, { 'a.md': 'both\n', '.gitignore': 'gone.md\n' });
  expect(verdicts({ merged })).toMatchObject({ 'a.md': 'same', 'gone.md': 'hold' });
});

it('sends a change to a skill next to what a rebase merged, although the other side rewrote it', async () => {
  const skill = 'shared/skills/s';
  const here = join(w.home, '.claude', 'skills', 's');
  const names = ['SKILL.md', 'b.md', 'gone.md'];
  w.upstream(Object.fromEntries(names.map((name) => [`${skill}/${name}`, '1\n'])));
  w.rebase();
  applyFiles(here, Object.fromEntries(names.map((name) => [name, '1\n'])));
  const { recordSynced } = await import('./synced-record.ts');
  const { planFiles } = await import('./synced-files.ts');
  const { readSynced } = await import('./synced-state.ts');
  const { skillsRoot } = await import('./skills-sync.ts');
  recordSynced(null);
  applyFiles(here, { 'b.md': 'mine\n' });
  w.upstream({ [`${skill}/SKILL.md`]: 'theirs\n', [`${skill}/gone.md`]: null });
  w.rebase();
  const copies = (merged: string[]): string[] =>
    planFiles(skillsRoot(), { ...readSynced(w.repo), merged: new Set(merged) }).copy;
  expect(copies([])).toEqual([]);
  expect(copies([`${skill}/SKILL.md`, `${skill}/gone.md`])).toEqual([join('s', 'b.md')]);
});
