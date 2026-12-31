import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SyncedRow } from './synced-decide.ts';
import type { SyncedRoot } from './synced-roots.ts';
import { g, setTestIdentity } from '../test-support/git.ts';
import { applyFiles, asOneFolder, isThere } from '../test-support/synced.ts';
import {
  TESTED,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  tmp,
  w,
} from '../test-support/synced-files.ts';

// Runs real git: the word execFileSync keeps this file in the subprocess project.

const syncedRootOf = (repo: string, local: string): SyncedRoot => ({
  repo,
  local,
  isExcluded: () => false,
  isOwned: () => false,
});

beforeEach(setUpSynced);

afterEach(tearDownSynced);

describe.each(TESTED)('push of $name', (folder) => {
  const { name, repo, local, push } = folder;
  const { inRepo, theirs, mine, copy, record, send, dropRecord } = syncedSteps(folder);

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
      // With no skill left, the whole folder would count as emptied.
      const all = { ...files, [`${x.slice(0, -1)}y/SKILL.md`]: 'y\n' };
      mine(all);
      await send();
      theirs(change);
      mine(gone);
      const synced = await send();
      expect(synced.spared).toEqual([`${repo}/${file}`]);
      expect(Object.keys(w.inOrigin(repo)).sort()).toEqual(
        Object.keys({ ...all, ...change }).sort(),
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

    it('never sends what a new .gitignore there hides when it was deleted in the sync repo', async () => {
      theirs(inX({ '.gitignore': '.secret\n', 'b.md': null }));
      mine(inX({ '.secret': 'private\n', 'SKILL.md': 'mine\n' }));
      w.rebase();
      rmSync(join(w.repo, repo, x, '.gitignore'));
      for (let i = 0; i < 2; i++) {
        expect((await send()).hidden).toEqual([`${repo}/${x}/.secret`]);
        expect(after()).toEqual({ '.gitignore': '.secret', 'SKILL.md': 'mine', 'b.md': 'b' });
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

    it('sends a file once the .gitignore that hid it is empty here', async () => {
      mine(inX({ '.gitignore': 'n.md\n', 'n.md': 'n\n' }));
      await send();
      mine(inX({ '.gitignore': '' }));
      expect((await send()).hidden).toEqual([]);
      expect(after()).toEqual({ '.gitignore': '', 'SKILL.md': 's', 'b.md': 'b', 'n.md': 'n' });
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

    it('is sent whole once a .gitignore from there that hid all of it is empty here', async () => {
      const above = x === 'x' ? '.gitignore' : 'skills/.gitignore';
      theirs({ ...inX({ 'SKILL.md': null, 'b.md': null }), [above]: 'x\n' });
      mine({ [above]: 'x\n' });
      w.rebase();
      await record();
      mine({ ...inX({ 'b.md': 'mine\n' }), [above]: '' });
      await send();
      expect(after()).toMatchObject({ 'SKILL.md': 's', 'b.md': 'mine' });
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
          // In two steps, as macOS takes X for the folder that is there.
          g(['mv', `${repo}/${x}`, `${repo}/${x}-between`], clone);
          g(['mv', `${repo}/${x}-between`, `${repo}/${X}`], clone);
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
});
