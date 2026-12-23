import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as remapSize from './remap.size.ts';
import type * as syncedIgnore from './synced-ignore.ts';
import type { SyncedRow } from './synced-decide.ts';
import type { SyncedRoot } from './synced-roots.ts';
import type { SyncedState } from './synced-state.ts';
import { g, gitOut, setTestIdentity } from '../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  isThere,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';

let tmp: string;
let w: SyncedWorld;
let pushes = 0;
let log: string[];
const said = (): string => log.join('\n');

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-synced-'));
  w = makeSyncedWorld(tmp);
  log = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void log.push(m));
  }
});

afterEach(() => {
  vi.doUnmock('./remap.size.ts');
  vi.doUnmock('./synced-ignore.ts');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const recordPath = (): string =>
  join(w.home, '.cache', 'claude-nomad', 'synced-files-test-host.json');

const syncedRootOf = (repo: string, local: string): SyncedRoot => ({
  repo,
  local,
  isExcluded: () => false,
});

/** The two folders push sends by the same rules on every platform. */
const FOLDERS = [
  {
    name: 'skills',
    repo: 'shared/skills',
    local: (): string => join(w.home, '.claude', 'skills'),
    push: async (synced: SyncedState, dryRun = false): Promise<void> =>
      (await import('./skills-sync.ts')).syncSkillsPush(`ts-${pushes++}`, { synced, dryRun }),
  },
  {
    name: '.claude',
    repo: 'shared/extras/p/.claude',
    local: (): string => join(w.proj, '.claude'),
    push: async (synced: SyncedState, dryRun = false): Promise<void> => {
      (await import('./extras/extras.ts')).remapExtrasPush(`ts-${pushes++}`, { synced, dryRun });
    },
  },
];

// Both go through the same code, and starting git is slow on Windows, so one is enough there.
const TESTED = process.platform === 'win32' ? FOLDERS.slice(0, 1) : FOLDERS;

describe.each(TESTED)('push of $name', ({ name, repo, local, push }) => {
  /** The folder in this machine's sync repo. */
  const inRepo = (rel: string): string => join(w.repo, repo, rel);
  /** Other machine's change to the folder. */
  const theirs = (files: Record<string, string | null>): void =>
    w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${repo}/${f}`, c])));
  const mine = (files: Record<string, string | null>): void => applyFiles(local(), files);

  /** Rebase and copy, as push does before it commits. */
  const copy = async (): Promise<SyncedState> => {
    w.rebase();
    const { readSynced } = await import('./synced-state.ts');
    const synced = readSynced(w.repo);
    await push(synced);
    return synced;
  };
  const record = async (): Promise<void> => (await import('./synced-record.ts')).recordSynced(null);
  /** A whole push that reaches origin. */
  const send = async (): Promise<SyncedState> => {
    const synced = await copy();
    w.commit();
    g(['push', '-q'], w.repo);
    await record();
    return synced;
  };
  const dropRecord = (): void => rmSync(recordPath());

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

  describe('a skill another machine deleted', () => {
    const x = name === 'skills' ? 'x' : 'skills/x';
    const y = name === 'skills' ? 'y' : 'skills/y';
    const inX = (files: Record<string, string | null>): Record<string, string | null> =>
      Object.fromEntries(Object.entries(files).map(([f, c]) => [`${x}/${f}`, c]));
    /** As `inOrigin` reads them, without the last newline. */
    const sent = (files: Record<string, string>): Record<string, string> =>
      Object.fromEntries(Object.entries(files).map(([f, c]) => [`${x}/${f}`, c.trimEnd()]));
    const SKILL = { 'SKILL.md': 's\n', 'sub/b.md': 'b\n' };
    const GONE = { 'SKILL.md': null, 'sub/b.md': null };

    it.each<[string, Record<string, string>]>([
      ['changed', { 'sub/b.md': 'mine\n' }],
      ['new', { 'n.md': 'n\n' }],
    ])('goes out whole again with a %s file here, and only that skill', async (_n, change) => {
      mine({ ...inX(SKILL), [`${y}/SKILL.md`]: 'y\n' });
      await send();
      theirs({ ...inX(GONE), [`${y}/SKILL.md`]: null });
      mine(inX(change));
      await send();
      expect(w.inOrigin(repo)).toEqual(sent({ ...SKILL, ...change }));
    });

    it('goes out whole again when a new file appeared in it there after the deletion', async () => {
      mine(inX(SKILL));
      await send();
      theirs(inX({ ...GONE, 'made.bin': 'm\n' }));
      mine(inX({ 'sub/b.md': 'mine\n' }));
      await send();
      expect(w.inOrigin(repo)).toEqual(sent({ ...SKILL, 'sub/b.md': 'mine\n' }));
    });

    it('is not one whose files only moved there, and a new file here does not undo that', async () => {
      mine(inX(SKILL));
      await send();
      theirs(inX({ ...GONE, 'in/SKILL.md': 's\n', 'in/sub/b.md': 'b\n' }));
      mine(inX({ 'n.md': 'n\n' }));
      expect((await send()).resent).toEqual([]);
      expect(w.inOrigin(repo)).toEqual(sent({ 'in/SKILL.md': 's\n', 'in/sub/b.md': 'b\n' }));
    });

    it('stays deleted when the only change here is a private file', async () => {
      mine(inX({ ...SKILL, '.gitignore': 'a.json\n' }));
      await send();
      theirs(inX({ ...GONE, '.gitignore': null }));
      mine(inX({ 'a.json': '1\n' }));
      await send();
      expect(w.inOrigin(repo)).toEqual({});
    });

    it('stays deleted, each time, when the only change here is a file git ignores', async () => {
      w.upstream({ '.gitignore': 'made/\n' });
      mine(inX(SKILL));
      await send();
      mine(inX({ 'made/c': 'c\n' }));
      for (const back of [SKILL, {}]) {
        theirs(inX(GONE));
        const synced = await send();
        expect(w.inOrigin(repo)).toEqual({});
        expect([synced.resent, synced.left]).toEqual([[], 2]);
        theirs(inX(back));
        await send();
      }
    });

    it.skipIf(process.platform === 'win32')(
      'goes out whole with a new file here when a link took its place there',
      async () => {
        mine(inX(SKILL));
        await send();
        w.upstreamEdit((clone) => {
          rmSync(join(clone, repo, x), { recursive: true });
          symlinkSync('/nowhere', join(clone, repo, x));
        });
        mine(inX({ 'n.md': 'n\n' }));
        await send();
        expect(w.inOrigin(repo)).toEqual(sent({ ...SKILL, 'n.md': 'n\n' }));
      },
    );

    it('is not named again when the sync repo ignores the file that changed here', async () => {
      mine(inX(SKILL));
      await send();
      theirs(inX(GONE));
      w.upstream({ '.gitignore': `${repo}/${x}/\n` });
      mine(inX({ 'SKILL.md': 'mine\n' }));
      expect((await send()).resent).toEqual([]);
    });

    it.runIf(process.platform === 'linux')(
      'goes out whole beside one whose name only changed case there',
      async () => {
        const X = x.slice(0, -1) + 'X';
        mine(inX(SKILL));
        await send();
        theirs({ ...inX(GONE), [`${X}/SKILL.md`]: 's\n' });
        mine(inX({ 'n.md': 'n\n' }));
        const synced = await send();
        expect(synced.resent).toEqual([`${repo}/${x}/n.md`]);
        expect(w.inOrigin(repo)).toEqual({
          ...sent({ ...SKILL, 'n.md': 'n\n' }),
          [`${X}/SKILL.md`]: 's',
        });
      },
    );

    it('goes out without a file that a changed .gitignore here now hides', async () => {
      mine(inX({ ...SKILL, '.gitignore': 'none\n' }));
      await send();
      theirs(inX({ ...GONE, '.gitignore': null }));
      mine(inX({ '.gitignore': 'b.md\n' }));
      await send();
      expect(w.inOrigin(repo)).toEqual(sent({ 'SKILL.md': 's\n', '.gitignore': 'b.md\n' }));
      expect(isThere(inRepo(`${x}/sub/b.md`))).toBe(false);
    });

    it('wins whole with a new SKILL.md here when only a file was removed there, and names that', async () => {
      mine(inX(SKILL));
      await send();
      theirs(inX({ 'sub/b.md': null }));
      mine(inX({ 'SKILL.md': 'mine\n' }));
      expect((await send()).replaced).toEqual([`${repo}/${x}/sub/b.md`]);
      expect(w.inOrigin(repo)).toEqual(sent({ ...SKILL, 'SKILL.md': 'mine\n' }));
    });
  });

  describe('a skill deleted here', () => {
    const x = name === 'skills' ? 'x' : 'skills/x';
    const files = { [`${x}/SKILL.md`]: 's\n', [`${x}/b.md`]: 'b\n' };
    const gone = { [`${x}/SKILL.md`]: null, [`${x}/b.md`]: null };

    it.each([
      ['changed', { [`${x}/b.md`]: 'theirs\n' }, `${x}/b.md`],
      ['added', { [`${x}/n.md`]: 'n\n' }, `${x}/n.md`],
    ])('stays whole when another machine %s a file in it', async (_n, change, file) => {
      mine(files);
      await send();
      theirs(change);
      mine(gone);
      const synced = await send();
      expect(synced.spared).toEqual([`${repo}/${file}`]);
      expect(Object.keys(w.inOrigin(repo)).sort()).toEqual(
        Object.keys({ ...files, ...change }).sort(),
      );
    });

    it('stays whole on the next push too, when a new file appeared in it here', async () => {
      mine(files);
      await send();
      theirs({ [`${x}/b.md`]: 'theirs\n' });
      mine({ ...gone, [`${x}/made.bin`]: 'm\n' });
      for (let i = 0; i < 2; i++) expect((await send()).spared).toEqual([`${repo}/${x}/b.md`]);
      expect(w.inOrigin(repo)).toEqual({ [`${x}/SKILL.md`]: 's', [`${x}/b.md`]: 'theirs' });
    });

    it('is not one whose files only moved here', async () => {
      mine(files);
      await send();
      theirs({ [`${x}/b.md`]: 'theirs\n' });
      mine({ ...gone, [`${x}/in/SKILL.md`]: 's\n', [`${x}/in/b.md`]: 'b\n' });
      const synced = await send();
      expect([synced.spared, synced.replaced]).toEqual([[], [`${repo}/${x}/b.md`]]);
      expect(Object.keys(w.inOrigin(repo)).sort()).toEqual([`${x}/in/SKILL.md`, `${x}/in/b.md`]);
    });

    // Elsewhere both spellings are one folder.
    it.runIf(process.platform === 'linux')(
      'stays whole when it was renamed here in case only',
      async () => {
        const X = x.slice(0, -1) + 'X';
        mine(files);
        await send();
        theirs({ [`${x}/b.md`]: 'theirs\n' });
        mine({ ...gone, [`${X}/SKILL.md`]: 's\n' });
        expect((await send()).spared).toEqual([`${repo}/${x}/b.md`]);
        expect(w.inOrigin(repo)).toMatchObject({ [`${x}/SKILL.md`]: 's', [`${X}/SKILL.md`]: 's' });
      },
    );

    it('stays whole when what took its place here is private', async () => {
      mine(files);
      await send();
      theirs({ [`${x}/b.md`]: 'theirs\n' });
      mine({ [x]: 'a file\n', [`${dirname(x) === '.' ? '' : 'skills/'}.gitignore`]: 'x\n' });
      expect((await send()).spared).toEqual([`${repo}/${x}/b.md`]);
      expect(w.inOrigin(repo)).toMatchObject({ [`${x}/SKILL.md`]: 's', [`${x}/b.md`]: 'theirs' });
    });

    it('goes when a file took its place here, naming only what another machine changed', async () => {
      mine(files);
      await send();
      theirs({ [`${x}/b.md`]: 'theirs\n' });
      mine({ [x]: 'a file\n' });
      const synced = await send();
      expect([synced.spared, synced.replaced]).toEqual([[], [`${repo}/${x}/b.md`]]);
      expect(w.inOrigin(repo)).toEqual({ [x]: 'a file' });
    });

    it('keeps a single file deleted here when another machine changed the skill, and says so', async () => {
      mine(files);
      await send();
      theirs({ [`${x}/SKILL.md`]: 'theirs\n' });
      mine({ [`${x}/b.md`]: null });
      const synced = await send();
      expect([synced.spared, synced.unsent]).toEqual([[], [`${repo}/${x}/b.md`]]);
      expect(w.inOrigin(repo)).toEqual({ [`${x}/SKILL.md`]: 'theirs', [`${x}/b.md`]: 'b' });
    });
  });

  describe('a skill both machines changed', () => {
    const x = name === 'skills' ? 'x' : 'skills/x';
    const inX = (files: Record<string, string | null>): Record<string, string | null> =>
      Object.fromEntries(Object.entries(files).map(([f, c]) => [`${x}/${f}`, c]));
    const SKILL = { 'SKILL.md': 's\n', 'b.md': 'b\n' };
    /** The skill in origin. */
    const after = (): Record<string, string> =>
      Object.fromEntries(
        Object.entries(w.inOrigin(repo)).map(([f, c]) => [f.slice(x.length + 1), c]),
      );

    beforeEach(async () => {
      mine(inX(SKILL));
      await send();
    });

    it('keeps their SKILL.md when it was only used here', async () => {
      theirs(inX({ 'SKILL.md': 'theirs\n' }));
      mine(inX({ 'state.json': '1\n', '__pycache__/r.pyc': '1\n' }));
      const synced = await send();
      expect(after()).toMatchObject({ 'SKILL.md': 'theirs', 'b.md': 'b', 'state.json': '1' });
      expect([synced.replaced, synced.left]).toEqual([[], 1]);
    });

    it('does not count what running it made as a change', async () => {
      mine(inX({ '__pycache__/r.pyc': '1\n' }));
      theirs(inX({ 'SKILL.md': null, 'b.md': null }));
      const synced = await send();
      expect([after(), synced.resent]).toEqual([{}, []]);
    });

    it('keeps a newer one when the record is lost, and lets a deletion there through', async () => {
      theirs(inX({ 'SKILL.md': 'theirs\n', 'b.md': 'theirs\n' }));
      dropRecord();
      expect((await send()).replaced).toEqual([]);
      expect(after()).toEqual({ 'SKILL.md': 'theirs', 'b.md': 'theirs' });
      theirs(inX({ 'SKILL.md': null, 'b.md': null }));
      expect((await send()).resent).toEqual([]);
      expect(after()).toEqual({});
    });

    it.skipIf(name === 'skills')('is told from an edit after the project was renamed', async () => {
      const map = { projects: { q: { 'test-host': w.proj } }, extras: { q: ['.claude'] } };
      w.upstreamEdit((clone) => {
        g(['mv', 'shared/extras/p', 'shared/extras/q'], clone);
        applyFiles(clone, {
          'path-map.json': JSON.stringify(map),
          [`shared/extras/q/.claude/${x}/b.md`]: 'theirs\n',
        });
      });
      expect((await send()).replaced).toEqual([]);
      expect(w.inOrigin('shared/extras/q/.claude')[`${x}/b.md`]).toBe('theirs');
    });

    it('is told from an edit where git stores other line endings', async () => {
      theirs(inX({ 'b.md': 'theirs\n' }));
      dropRecord();
      g(['config', 'core.autocrlf', 'true'], w.repo);
      mine(inX({ 'SKILL.md': 's\r\n', 'b.md': 'b\r\n' }));
      expect((await send()).replaced).toEqual([]);
      expect(after()['b.md']).toBe('theirs');
    });

    it.each<[string, Record<string, string | null>, Record<string, string | null>]>([
      ['removed a file too', { '.gitignore': '.secret\n', 'b.md': null }, {}],
      [
        'removed a file too, and this copy wins',
        { '.gitignore': '.secret\n', 'b.md': null },
        { 'SKILL.md': 'mine\n' },
      ],
      ['stopped syncing it', { '.gitignore': 'b.md\n', 'b.md': null }, { 'SKILL.md': 'mine\n' }],
    ])('never sends what a new .gitignore there hides when it %s', async (_n, there, here) => {
      theirs(inX(there));
      mine(inX({ '.secret': 'private\n', ...here }));
      const rule = there['.gitignore']!.trimEnd();
      for (let i = 0; i < 2; i++) {
        await send();
        expect(after()['.gitignore']).toBe(rule);
        expect(Object.keys(after())).not.toContain(rule);
      }
    });

    it('keeps their .gitignore over one changed here while it hides a file, and says so', async () => {
      mine(inX({ '.gitignore': 'a\n' }));
      await send();
      theirs(inX({ '.gitignore': 'a\n.secret\n' }));
      mine(inX({ '.gitignore': 'a\nmine\n', '.secret': 'private\n' }));
      const synced = await send();
      expect(after()['.gitignore']).toBe('a\n.secret');
      expect(synced.unsent).toEqual([`${repo}/${x}/.gitignore`]);
      expect(synced.hidden).toEqual([`${repo}/${x}/.secret`]);
    });

    it('sends a file once the .gitignore that hid it is deleted here', async () => {
      mine(inX({ '.gitignore': 'n.md\n', 'n.md': 'n\n' }));
      await send();
      mine(inX({ '.gitignore': null }));
      expect((await send()).hidden).toEqual([]);
      expect(after()).toEqual({ 'SKILL.md': 's', 'b.md': 'b', 'n.md': 'n' });
    });

    it('does not blame another machine for a .gitignore a stopped push left', async () => {
      applyFiles(join(w.repo, repo), inX({ '.gitignore': 'n.md\n' }));
      mine(inX({ 'n.md': 'n\n' }));
      expect((await send()).hidden).toEqual([]);
      expect(after()).toEqual({ 'SKILL.md': 's', 'b.md': 'b', 'n.md': 'n' });
    });

    it('never sends what their .gitignore hides after a push that stopped', async () => {
      mine(inX({ '.gitignore': 'a\n' }));
      await send();
      theirs(inX({ '.gitignore': 'a\n.secret\n', 'b.md': null }));
      mine(inX({ 'SKILL.md': 'mine\n' }));
      await copy();
      mine(inX({ '.secret': 'private\n' }));
      const synced = await send();
      expect(synced.hidden).toEqual([`${repo}/${x}/.secret`]);
      // The .gitignore here is an old one, not a change that was not sent.
      expect(synced.unsent).toEqual([]);
      expect(after()['.gitignore']).toBe('a\n.secret');
    });

    it('never sends what their .gitignore hides after a stopped push had staged it', async () => {
      mine(inX({ '.secret': 'private\n', 'SKILL.md': 'mine\n' }));
      await copy();
      g(['add', '-A'], w.repo);
      theirs(inX({ '.gitignore': '.secret\n' }));
      expect((await send()).hidden).toEqual([`${repo}/${x}/.secret`]);
      expect(after()).toEqual({ '.gitignore': '.secret', 'SKILL.md': 'mine', 'b.md': 'b' });
    });

    it('goes on when git now ignores a file a stopped push had staged with other content', async () => {
      mine(inX({ 'n.log': 'old\n', 'SKILL.md': 'mine\n' }));
      await copy();
      g(['add', '-A'], w.repo);
      w.upstream({ '.gitignore': '*.log\n' });
      mine(inX({ 'n.log': 'new\n' }));
      await send();
      expect(after()).toEqual({ 'SKILL.md': 'mine', 'b.md': 'b' });
    });

    it('is sent again with a file that only its own .gitignore shows', async () => {
      theirs({ '.gitignore': '*.log\n' });
      mine({ '.gitignore': '*.log\n', ...inX({ '.gitignore': '!keep.log\n', 'keep.log': 'k\n' }) });
      await send();
      theirs(inX({ '.gitignore': null, 'SKILL.md': null, 'b.md': null, 'keep.log': null }));
      mine(inX({ 'SKILL.md': 'mine\n' }));
      await send();
      expect(after()).toMatchObject({ 'SKILL.md': 'mine', 'b.md': 'b', 'keep.log': 'k' });
    });

    it('names a new file hidden by a .gitignore whose older content here is not sent', async () => {
      for (const rules of ['a\n', 'a\nn.md\n']) {
        mine(inX({ '.gitignore': rules }));
        await send();
      }
      theirs(inX({ 'SKILL.md': 'theirs\n' }));
      mine(inX({ '.gitignore': 'a\n', 'n.md': 'n\n' }));
      expect((await send()).hidden).toEqual([`${repo}/${x}/n.md`]);
    });

    it('does not call a file hidden that the .gitignore sent from here shows', async () => {
      mine(inX({ '.gitignore': 'a\n' }));
      await send();
      theirs({ '.gitignore': '*.json\n', ...inX({ '.gitignore': 'a\nb\n' }) });
      mine(inX({ '.gitignore': 'a\n!c.json\n', 'c.json': 'c\n' }));
      expect((await send()).hidden).toEqual([]);
      expect(after()['c.json']).toBe('c');
    });

    it('never sends what their .gitignore hides when the edited one here was kept by a pull', async () => {
      const [KEPT, THEIRS] = ['priv\n', 'keys\n'];
      mine(inX({ '.gitignore': KEPT, priv: 'p\n' }));
      await send();
      theirs(inX({ '.gitignore': THEIRS }));
      w.rebase();
      const { readSynced } = await import('./synced-state.ts');
      const pulled = readSynced(w.repo);
      pulled.keptIgnores.set(join(local(), x, '.gitignore'), 1);
      const { recordSynced } = await import('./synced-record.ts');
      recordSynced(null, { ts: 'pull', synced: pulled });
      mine(inX({ '.gitignore': `${KEPT}more\n`, keys: 'private\n' }));
      const synced = await send();
      expect(after()).toEqual({ '.gitignore': 'keys', 'SKILL.md': 's', 'b.md': 'b' });
      expect(synced.unsent).toEqual([`${repo}/${x}/.gitignore`]);
      // With nothing left to hide, the edit goes out, and is named.
      mine(inX({ keys: null }));
      expect((await send()).replaced).toEqual([`${repo}/${x}/.gitignore`]);
      expect(after()['.gitignore']).toBe('priv\nmore');
    });

    it.skipIf(process.platform === 'win32')(
      'reads the ignore files of a sync repo that is behind a link',
      async () => {
        w.upstream({ '.gitignore': '*.log\n' });
        theirs(inX({ '.gitignore': '.secret\n', 'b.md': null }));
        mine(inX({ '.secret': 'private\n', 'run.log': 'l\n', 'SKILL.md': 'mine\n' }));
        w.rebase();
        const link = join(tmp, 'link');
        symlinkSync(w.repo, link);
        const { readSynced } = await import('./synced-state.ts');
        const synced = readSynced(link);
        await push(synced);
        expect(synced.hidden).toEqual([`${repo}/${x}/.secret`]);
        expect(readFileSync(inRepo(`${x}/.gitignore`), 'utf8')).toBe('.secret\n');
      },
    );

    it('is sent whole once a .gitignore from there that hid all of it is removed here', async () => {
      const above = x === 'x' ? '.gitignore' : 'skills/.gitignore';
      theirs({ ...inX({ 'SKILL.md': null, 'b.md': null }), [above]: 'x\n' });
      mine({ [above]: 'x\n' });
      w.rebase();
      await record();
      mine({ ...inX({ 'b.md': 'mine\n' }), [above]: null });
      await send();
      expect(after()).toEqual({ 'SKILL.md': 's', 'b.md': 'mine' });
    });

    it('is not warned about for cache files a .gitignore from there hides', async () => {
      theirs(inX({ '.gitignore': '__pycache__/\n' }));
      mine(inX({ '__pycache__/r.pyc': 'x' }));
      expect((await send()).hidden).toEqual([]);
    });

    it('says that a hidden file in the way of theirs is removed by the next pull', async () => {
      theirs(inX({ '.gitignore': 'data/\n', data: 'a file\n' }));
      mine(inX({ 'data/mine.md': 'm\n' }));
      const synced = await send();
      expect([synced.hidden, synced.unsent]).toEqual([[], [`${repo}/${x}/data/mine.md`]]);
      expect(after().data).toBe('a file');
    });

    it('leaves a file that their .gitignore hides out of what a dry run checks', async () => {
      theirs(inX({ '.gitignore': '.secret\n' }));
      mine(inX({ '.secret': 'private\n', 'n.md': 'n\n' }));
      w.rebase();
      const { readSynced } = await import('./synced-state.ts');
      const { stageFiles } = await import('./synced-apply.ts');
      const root = { ...syncedRootOf(repo, local()), skills: x === 'x' ? '' : 'skills' } as const;
      expect(stageFiles(root, readSynced(w.repo), join(tmp, 'tree'))).toBe(1);
    });

    it.skipIf(process.platform === 'win32')(
      'protects a .gitignore in a folder spelled in another case on a disk that ignores case',
      async () => {
        theirs(inX({ 'sub/.gitignore': 'keys\n', 'sub/k.md': 'k\n' }));
        mine(inX({ 'Sub/k.md': 'k\n', 'Sub/keys': 'private\n', 'Sub/n.md': 'n\n' }));
        vi.resetModules();
        vi.doMock('node:fs', asOneFolder(join(local(), x, 'sub'), join(local(), x, 'Sub')));
        try {
          expect((await send()).hidden).toEqual([`${repo}/${x}/sub/keys`]);
        } finally {
          vi.doUnmock('node:fs');
        }
        expect(Object.keys(after()).sort()).toEqual(
          ['SKILL.md', 'b.md', 'sub/.gitignore', 'sub/k.md', 'sub/n.md'].sort(),
        );
      },
    );

    it('is not named as sent again when a .gitignore there hides all of it', async () => {
      const above = x === 'x' ? '.gitignore' : 'skills/.gitignore';
      theirs({ ...inX({ 'SKILL.md': null, 'b.md': null }), [above]: 'x\n' });
      mine(inX({ 'b.md': 'mine\n' }));
      const synced = await send();
      expect([synced.resent, synced.hidden]).toEqual([[], [`${repo}/${x}/b.md`]]);
    });

    it.skipIf(process.platform === 'win32')(
      'is not changed by a file git ignores, also when another skill became a link there',
      async () => {
        const y = x.slice(0, -1) + 'y';
        w.upstream({ '.gitignore': '.DS_Store\n' });
        mine({ [`${y}/SKILL.md`]: 'y\n' });
        await send();
        mine({
          [`${y}/.DS_Store`]: 'd\n',
          ...inX({ '.DS_Store': 'd\n', 'data/.DS_Store': 'd\n' }),
        });
        w.upstreamEdit((clone) => {
          rmSync(join(clone, repo, y), { recursive: true });
          symlinkSync('/nowhere', join(clone, repo, y));
          applyFiles(join(clone, repo), inX({ 'b.md': 'theirs\n', data: 'a file\n' }));
        });
        const synced = await send();
        expect(synced.replaced).toEqual([]);
        expect(w.inOrigin(repo)).toEqual({
          [y]: '/nowhere',
          [`${x}/SKILL.md`]: 's',
          [`${x}/b.md`]: 'theirs',
          [`${x}/data`]: 'a file',
        });
      },
    );

    it('is not taken for an old copy of a skill with the same name elsewhere', async () => {
      const places = ['shared/extras/q/.claude/skills', 'shared/skills'];
      for (const place of places.filter((p) => p !== repo)) {
        w.upstream({ [`${place}/x/b.md`]: 'mine\n' });
      }
      theirs(inX({ 'SKILL.md': 'theirs\n' }));
      dropRecord();
      mine(inX({ 'b.md': 'mine\n' }));
      await send();
      expect(after()).toMatchObject({ 'SKILL.md': 'theirs', 'b.md': 'mine' });
    });

    it.skipIf(process.platform === 'win32')(
      'is told from an edit when git log is set to print signatures',
      async () => {
        // Stands in for gpg: signs anything, and has something to say about every signature.
        const gpg = join(tmp, 'gpg');
        const sign =
          'echo "[GNUPG:] SIG_CREATED " >&2; echo "-----BEGIN PGP SIGNATURE-----"; echo x; echo "-----END PGP SIGNATURE-----"';
        writeFileSync(
          gpg,
          `#!/bin/sh\ncase "$*" in *--verify*) echo "gpg: Good signature from t <t@x.invalid> [ultimate]" >&2;; *) cat >/dev/null; ${sign};; esac\n`,
        );
        chmodSync(gpg, 0o755);
        for (const [key, value] of [
          ['log.showSignature', 'true'],
          ['commit.gpgSign', 'true'],
          ['gpg.program', gpg],
        ]) {
          for (const clone of [w.repo, w.other]) g(['config', key, value], clone);
        }
        mine(inX({ 'b.md': 'signed\n' }));
        await send();
        theirs(inX({ 'b.md': 'theirs\n' }));
        dropRecord();
        expect((await send()).replaced).toEqual([]);
        expect(after()['b.md']).toBe('theirs');
      },
    );

    it('is looked up in the first commit too, whatever git log is set to leave out', async () => {
      writeFileSync(join(tmp, 'gitconfig'), '[log]\n\tshowRoot = false\n');
      vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmp, 'gitconfig'));
      const [bare, clone] = [join(tmp, 'first.git'), join(tmp, 'first')];
      g(['init', '-q', '-b', 'main', '--bare', bare], tmp);
      g(['clone', '-q', bare, clone], tmp);
      setTestIdentity(clone);
      const repoPath = `${repo}/${x}/b.md`;
      for (const text of ['b\n', 'newer\n']) {
        applyFiles(clone, { [repoPath]: text });
        g(['add', '-A'], clone);
        g(['commit', '-q', '-m', text], clone);
      }
      g(['push', '-q', '-u', 'origin', 'HEAD:main'], clone);
      const { readSynced } = await import('./synced-state.ts');
      const { historyOf } = await import('./synced-history.ts');
      const row = { repoPath, abs: join(local(), x, 'b.md') } as SyncedRow;
      expect(historyOf(readSynced(clone))(row)).toBe(true);
    });

    it('stops the push when git cannot say what it ignores', async () => {
      mine(inX({ 'n.md': 'n\n' }));
      w.rebase();
      const { readSynced } = await import('./synced-state.ts');
      const { ignoreRules } = await import('./synced-ignore.ts');
      const synced = readSynced(w.repo);
      const ask = (at: string, paths: string[]): Map<string, string> =>
        ignoreRules({ ...synced, repo: at }, repo, paths, new Map());
      applyFiles(join(tmp, 'broken'), { '.git/x': '', a: '' });
      expect(() => ask(join(tmp, 'broken'), ['a'])).toThrow('could not read what');
      expect(ask(tmp, ['a'])).toEqual(new Map());
      expect(ask(w.repo, [])).toEqual(new Map());
    });

    it('names a new file that a .gitignore from there hides', async () => {
      theirs(inX({ '.gitignore': 'n*.md\n!n2.md\n' }));
      mine(inX({ 'n.md': 'n\n', 'n2.md': 'n\n', 'SKILL.md': 'needs n.md\n' }));
      const synced = await send();
      expect(synced.hidden).toEqual([`${repo}/${x}/n.md`]);
      expect(Object.keys(after()).sort()).toEqual(['.gitignore', 'SKILL.md', 'b.md', 'n2.md']);
    });

    it.skipIf(process.platform === 'win32')(
      'takes one with a new file there for the same skill when the disk ignores case',
      async () => {
        const X = x.slice(0, -1) + 'X';
        w.upstreamEdit((clone) => {
          g(['mv', `${repo}/${x}`, `${repo}/${X}`], clone);
        });
        mine(inX({ 'n.md': 'n\n' }));
        vi.resetModules();
        vi.doMock('node:fs', asOneFolder(join(local(), X), join(local(), x)));
        try {
          await send();
        } finally {
          vi.doUnmock('node:fs');
        }
        expect(Object.keys(w.inOrigin(repo)).sort()).toEqual(
          ['SKILL.md', 'b.md', 'n.md'].map((f) => `${X}/${f}`),
        );
      },
    );

    it.skipIf(name === 'skills' || process.platform === 'win32')(
      'is one with all others when the skills folder itself became a link there',
      async () => {
        w.upstreamEdit((clone) => {
          rmSync(join(clone, repo, 'skills'), { recursive: true });
          symlinkSync('../elsewhere', join(clone, repo, 'skills'));
        });
        const synced = await send();
        expect(w.inOrigin(repo)).toEqual({ skills: '../elsewhere' });
        expect(synced.left).toBe(2);
        mine(inX({ 'b.md': 'mine\n' }));
        await send();
        expect(after()).toEqual({ 'SKILL.md': 's', 'b.md': 'mine' });
      },
    );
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
        ['changed one this machine deleted', { 'x/sub/.gitignore': 'none\n' }],
      ])('stay private when another machine %s that shows them', async (_name, own) => {
        mine({ 'x/sub/private.json': '1\n', 'x/sub/k.md': 'k\n', ...own });
        await send();
        for (const rel of Object.keys(own)) rmSync(join(local(), rel));
        theirs({ 'x/sub/.gitignore': '!private.json\n' });
        mine({ 'x/sub/new.md': 'new\n' });
        await send();
        const sent = w.inOrigin(repo);
        // In a skill, the copy with something new wins whole over one it cannot be combined with.
        const isGone = name === 'skills' && 'x/sub/.gitignore' in own;
        expect(sent['x/sub/.gitignore']).toBe(isGone ? undefined : '!private.json');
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
