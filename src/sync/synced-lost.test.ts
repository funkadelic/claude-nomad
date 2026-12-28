import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type * as nodeFs from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import {
  recordPath,
  said,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  TESTED,
  w,
} from '../test-support/synced-files.ts';
import { applyFiles, asOneFolder, isThere } from '../test-support/synced.ts';
import type { Manifest } from './manifest.ts';
import type * as syncedIgnore from './synced-ignore.ts';
import type { SyncedState } from './synced-state.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
beforeEach(setUpSynced);
afterEach(() => {
  vi.doUnmock('./synced-ignore.ts');
  vi.doUnmock('node:fs');
  vi.resetModules();
  tearDownSynced();
});

describe.each(TESTED)('a missing .gitignore: $name', (folder) => {
  const { inRepo, theirs, mine, send, dropRecord } = syncedSteps(folder);
  const at = (rel: string): string => join(folder.local(), ...rel.split('/'));
  const here = (rel: string): string | undefined =>
    isThere(at(rel)) ? readFileSync(at(rel), 'latin1') : undefined;
  const lose = (rel: string): void => rmSync(at(rel), { recursive: true });
  const sent = (): string[] => Object.keys(w.inOrigin(folder.repo)).sort();
  const names = ({ freed }: SyncedState): string[] => freed.map(({ abs }) => abs);
  /** The steps of a real pull for both folders, in their order. */
  const pull = async (): Promise<SyncedState> => {
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    w.rebase();
    const post = gitOut(['rev-parse', 'HEAD'], w.repo);
    const { readForPull } = await import('./synced-state.ts');
    const { markAll, recordSynced, restoreLost } = await import('./synced-record.ts');
    const synced = readForPull(w.repo);
    const map = { projects: {} };
    markAll(map, synced);
    restoreLost(map, synced);
    (await import('./skills-sync.ts')).syncSkillsPull('ts-pull', { pre, post }, synced);
    (await import('./extras/extras.ts')).remapExtrasPull('ts-pull', { synced });
    recordSynced(null, { ts: 'ts-pull', synced });
    return synced;
  };
  const RULE = 'p.md\npriv/\n';

  beforeEach(async () => {
    mine({ 'x/.gitignore': RULE, 'x/a.md': 'a\n', 'x/p.md': 'one\n', 'y/c.md': 'c\n' });
    await send();
  });

  it.each([
    ['only the file', '.gitignore', {}],
    ['its folder', '', { 'x/p.md': 'two\n' }],
    ['its folder, and a new folder is private', '', { 'x/priv/n.md': 'new\n' }],
  ])('keeps files private on every push after losing %s', async (_what, lost, files) => {
    lose(join('x', lost));
    mine({ ...files, 'x/new.md': 'new\n' });
    const file = Object.keys(files)[0] ?? 'x/p.md';
    for (let i = 0; i < 2; i++) {
      const synced = await send();
      expect(names(synced)).toEqual([at(file)]);
      expect([...synced.lostRules]).toEqual([at('x/.gitignore')]);
      expect(sent()).toEqual(expect.arrayContaining(['x/.gitignore', 'x/new.md']));
      expect(sent()).not.toContain(file);
    }
    const text = here(file);
    await pull();
    expect([here('x/.gitignore'), here(file)]).toEqual([RULE, text]);
    expect(names(await send())).toEqual([]);
    expect(sent()).not.toContain(file);
  });

  it('comes back byte by byte', async () => {
    const own = Buffer.from('#\xe9\r\nk.md', 'latin1');
    mkdirSync(at('x/own'));
    writeFileSync(at('x/own/.gitignore'), own);
    writeFileSync(at('x/own/k.md'), 'k\n');
    await send();
    lose('x/own/.gitignore');
    theirs({ 'x/own/.gitignore': null });
    await pull();
    expect(here('x/own/.gitignore')).toBe(own.toString('latin1'));
  });

  it('is over when its folder is deleted, also for a later one from another machine', async () => {
    lose('x');
    await send();
    expect(sent()).toEqual(['y/c.md']);
    theirs({ 'x/a.md': 'a\n', 'x/p.md': 'shared\n' });
    await pull();
    theirs({ 'x/p.md': 'more\n' });
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([undefined, 'more\n']);
    mine({ 'x/p.md': 'edit\n' });
    expect(names(await send())).toEqual([]);
    expect(w.inOrigin(folder.repo)['x/p.md']).toBe('edit');
  });

  it('is over when it was removed for good and another machine shares the file', async () => {
    lose('x/p.md');
    lose('x/.gitignore');
    theirs({ 'x/.gitignore': null });
    await send();
    theirs({ 'x/p.md': 'shared\n' });
    await pull();
    theirs({ 'x/p.md': 'more\n' });
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([undefined, 'more\n']);
  });

  it('stays private when another machine deletes or opens the lost rule', async () => {
    mine({ 'y/.gitignore': 'none\n' });
    await send();
    lose('y/.gitignore');
    lose('x/.gitignore');
    expect([...(await send()).lostRules]).toEqual([at('x/.gitignore')]);
    theirs({ 'y/.gitignore': null });
    theirs({ 'x/.gitignore': 'other\n' });
    expect(names(await send())).toEqual([at('x/p.md')]);
    theirs({ 'x/.gitignore': null });
    const synced = await send();
    expect([names(synced), [...synced.lostRules]]).toEqual([[at('x/p.md')], [at('x/.gitignore')]]);
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([RULE, 'one\n']);
    // It hid nothing.
    expect(here('y/.gitignore')).toBeUndefined();
  });

  it('is not lost when a pull removed it for another machine', async () => {
    lose('x/p.md');
    theirs({ 'x/.gitignore': null });
    await pull();
    expect(here('x/.gitignore')).toBeUndefined();
    mine({ 'x/p.md': 'new\n' });
    expect(names(await send())).toEqual([]);
    expect(sent()).toContain('x/p.md');
  });

  it('stands in the way of no other change here, also when another machine changed it', async () => {
    mine({ 'x/b.md': 'b\n', 'y/.gitignore': 'one\n' });
    await send();
    // Both changed this one, so the push has to be planned twice.
    theirs({ 'x/.gitignore': 'other\n', 'y/.gitignore': 'theirs\n' });
    lose('x/.gitignore');
    mine({ 'x/b.md': null, 'y/.gitignore': 'mine\n' });
    expect(names(await send())).toEqual([at('x/p.md')]);
    expect(w.inOrigin(folder.repo)).toEqual({
      'x/.gitignore': 'other',
      'x/a.md': 'a',
      'y/.gitignore': 'mine',
      'y/c.md': 'c',
    });
  });

  it('goes for good once it is deleted from the sync repo folder too', async () => {
    lose('x/.gitignore');
    await send();
    expect(sent()).toContain('x/.gitignore');
    rmSync(inRepo('x/.gitignore'));
    expect(names(await send())).toEqual([at('x/p.md')]);
    expect(sent()).toEqual(['x/a.md', 'y/c.md']);
  });

  it('does not keep the last cache files of a deleted folder from going', async () => {
    mine({ 'x/__pycache__/r.pyc': 'r\n' });
    await send();
    lose('x');
    mine({ 'x/__pycache__/r.pyc': 'r\n' });
    await send();
    expect(sent()).not.toContain('x/.gitignore');
  });

  it('stays known when nothing else is left here', async () => {
    lose('');
    mine({ 'x/p.md': 'two\n' });
    expect((await send()).emptied).toHaveLength(1);
    expect((await send()).emptied).toEqual([]);
    await pull();
    expect([here('x/.gitignore'), here('x/a.md'), here('x/p.md')]).toEqual([RULE, 'a\n', 'two\n']);
  });

  /** Make the record say that the rule had this id here. */
  const recordAs = (id: string): void => {
    const record = JSON.parse(readFileSync(recordPath(), 'utf8')) as Manifest;
    for (const [key, entry] of Object.entries(record.files)) {
      if (key.includes('.gitignore')) entry.hash = id;
    }
    writeFileSync(recordPath(), JSON.stringify(record));
  };

  it('hides nothing when it was a link, as in Git', async () => {
    lose('x/.gitignore');
    recordAs(`120000 ${'a'.repeat(40)}`);
    theirs({ 'x/.gitignore': null });
    expect(names(await send())).toEqual([]);
    expect(sent()).toContain('x/p.md');
  });

  it('counts as hiding all when git lacks the version that was here', async () => {
    lose('x/.gitignore');
    recordAs(`100644 ${'a'.repeat(40)}`);
    theirs({ 'x/.gitignore': 'other\n' });
    mine({ 'x/new.md': 'new\n' });
    for (let i = 0; i < 2; i++) {
      expect(names(await send()).sort()).toEqual([at('x/new.md'), at('x/p.md')]);
      await pull();
      expect([here('x/.gitignore'), here('x/p.md')]).toEqual([undefined, 'one\n']);
    }
    mine({ 'x/.gitignore': 'p.md\n' });
    expect(names(await send())).toEqual([]);
    expect(sent()).toEqual(['x/.gitignore', 'x/a.md', 'x/new.md', 'y/c.md']);
  });

  it('counts as it was here after its project was renamed', async () => {
    lose('x/.gitignore');
    const record = readFileSync(recordPath(), 'utf8').replaceAll(`${folder.repo}/`, 'shared/old/');
    writeFileSync(recordPath(), record);
    theirs({ 'x/.gitignore': 'other\n' });
    for (let i = 0; i < 2; i++) expect(names(await send())).toEqual([at('x/p.md')]);
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([RULE, 'one\n']);
  });

  /** Let `node:fs` do `change` in place of writing a file in this folder. */
  const mockWrites = (change: (fs: typeof nodeFs, path: string) => void): void => {
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const fs = await importOriginal<typeof nodeFs>();
      const writeFileSync = (path: string, ...rest: [string, nodeFs.WriteFileOptions]): void => {
        const isHere = typeof path === 'string' && path.startsWith(folder.local());
        if (isHere) change(fs, path);
        fs.writeFileSync(path, ...rest);
      };
      return { ...fs, writeFileSync };
    });
  };

  it('is put back by the next pull when the disk was full halfway', async () => {
    lose('x/.gitignore');
    theirs({ 'x/.gitignore': null });
    mockWrites((fs, path) => {
      fs.writeFileSync(path, 'p.');
      throw new Error('ENOSPC');
    });
    await expect(pull()).rejects.toThrow('could not put back');
    expect(readdirSync(at('x')).sort()).toEqual(['a.md', 'p.md']);
    vi.doUnmock('node:fs');
    vi.resetModules();
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([RULE, 'one\n']);
  });

  it('does not replace one that appears meanwhile', async () => {
    lose('x/.gitignore');
    mockWrites((fs) => fs.writeFileSync(at('x/.gitignore'), 'p.md\nmine\n'));
    const { readForPull } = await import('./synced-state.ts');
    const { restoreLost } = await import('./synced-record.ts');
    const synced = readForPull(w.repo);
    restoreLost(null, synced);
    expect([here('x/.gitignore'), [...synced.putBack]]).toEqual(['p.md\nmine\n', []]);
    expect(readdirSync(at('x')).sort()).toEqual(['.gitignore', 'a.md', 'p.md']);
  });

  it.each([
    [
      'git',
      () => {
        vi.doMock('./synced-ignore.ts', async (importOriginal) => ({
          ...(await importOriginal<typeof syncedIgnore>()),
          ignoredIn: () => undefined,
        }));
      },
    ],
    [
      'a temporary folder that cannot be removed',
      () => {
        vi.doMock('node:fs', async (importOriginal) => {
          const fs = await importOriginal<typeof nodeFs>();
          const rmSync = (path: string, opts?: nodeFs.RmOptions): void => {
            fs.rmSync(path, opts);
            if (path.includes('nomad-ignore-')) throw new Error('EBUSY');
          };
          return { ...fs, rmSync };
        });
      },
    ],
  ])('may have hidden every file below it because of %s', async (_what, fail) => {
    lose('x/.gitignore');
    vi.resetModules();
    fail();
    const { readForPull } = await import('./synced-state.ts');
    const { findLost } = await import('./synced-lost.ts');
    const { recordedRoots } = await import('./synced-record.ts');
    const { root } = recordedRoots(null).find((r) => r.root.repo === folder.repo)!;
    const lost = findLost(root, readForPull(w.repo));
    expect([lost.isSure, [...lost.files].sort()]).toEqual([
      false,
      [join('x', 'a.md'), join('x', 'p.md')],
    ]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops a pull that cannot put it back',
    async () => {
      lose('x/.gitignore');
      chmodSync(at('x'), 0o555);
      await expect(pull()).rejects.toThrow(/could not put back .*\.gitignore \(EACCES/);
      chmodSync(at('x'), 0o755);
    },
  );

  it('leaves an update of a shared file alone that it hides too', async () => {
    mine({ 'x/.gitignore': `${RULE}a.md\n` });
    await send();
    lose('x/.gitignore');
    lose('x/p.md');
    theirs({ 'x/.gitignore': 'other\n', 'x/a.md': 'more\n' });
    await pull();
    expect([here('x/a.md'), here('x/.gitignore')]).toEqual(['more\n', 'other\n']);
  });

  it('counts every file below it as private when git cannot say', async () => {
    lose('x/.gitignore');
    mine({ 'x/new.md': 'new\n' });
    vi.resetModules();
    vi.doMock('./synced-ignore.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof syncedIgnore>()),
      ignoredIn: () => undefined,
    }));
    const synced = await send();
    expect(names(synced)).toEqual([]);
    expect(synced.unchecked.sort()).toEqual(
      ['x/new.md', 'x/p.md'].map((rel) => `${folder.repo}/${rel}`),
    );
    expect(sent()).not.toContain('x/p.md');
    // It could show a file that another one hides, so a pull does not put it back now.
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([undefined, 'one\n']);
  });

  it('counts for its folder in another case when the disk has one folder for both', async () => {
    lose('x');
    mine({ 'X/p.md': 'new\n' });
    vi.resetModules();
    vi.doMock('node:fs', asOneFolder(at('x'), at('X')));
    expect(names(await send())).toEqual([at('X/p.md')]);
  });

  it('counts for a file the sync repo has in another case when the disk has one for both', async () => {
    mine({ 'x/.gitignore': '[Kk].md\n', 'x/K.md': 'mine\n' });
    await send();
    lose('x/.gitignore');
    w.upstreamEdit((clone) => {
      applyFiles(clone, { [`${folder.repo}/x/k.md`]: 'theirs\n' });
      g(['add', '-f', `${folder.repo}/x/k.md`], clone);
    });
    vi.resetModules();
    vi.doMock('node:fs', asOneFolder(at('x/k.md'), at('x/K.md')));
    expect(names(await send())).toEqual([at('x/k.md')]);
    expect(w.inOrigin(folder.repo)['x/k.md']).toBe('theirs');
    const { readForPull } = await import('./synced-state.ts');
    const { findPrivate } = await import('./synced-private.ts');
    const { recordedRoots } = await import('./synced-record.ts');
    const { root } = recordedRoots(null).find((r) => r.root.repo === folder.repo)!;
    expect([...findPrivate(root, readForPull(w.repo)).files]).toContain(join('x', 'k.md'));
  });

  it.each([
    ['changed', 'other\n'],
    ['deleted', null],
  ])('is counted by a preview when another machine %s it', async (_what, change) => {
    lose('x/.gitignore');
    theirs({ 'x/.gitignore': change });
    w.rebase();
    const { readForPull } = await import('./synced-state.ts');
    const { previewPrivate } = await import('./synced-private.ts');
    const { recordedRoots, restoreLost } = await import('./synced-record.ts');
    const { root } = recordedRoots(null).find((r) => r.root.repo === folder.repo)!;
    const synced = readForPull(w.repo);
    restoreLost(null, synced, true);
    expect(said()).toContain(
      `would put back 1 file that went missing, so that private files stay hidden: ${at('x/.gitignore')}`,
    );
    expect(previewPrivate(root, synced).files).toContain(join('x', 'p.md'));
    expect([...synced.keptIgnores]).toEqual([[at('x/.gitignore'), 1]]);
    expect(here('x/.gitignore')).toBeUndefined();
  });

  it('counts the one in the sync repo when nomad knows nothing of this machine', async () => {
    lose('x/.gitignore');
    dropRecord();
    expect(names(await send())).toEqual([at('x/p.md')]);
    theirs({ 'x/.gitignore': null });
    mine({ 'y/c.md': 'more\n' });
    for (let i = 0; i < 2; i++) expect(names(await send())).toEqual([at('x/p.md')]);

    theirs({ 'x/.gitignore': 'p.md\n' });
    dropRecord();
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual(['p.md\n', 'one\n']);
  });

  it('stays known after a push without a record that had nothing to hold', async () => {
    lose('x/.gitignore');
    lose('x/p.md');
    dropRecord();
    await send();
    mine({ 'x/p.md': 'new\n' });
    expect(names(await send())).toEqual([at('x/p.md')]);
    await pull();
    expect([here('x/.gitignore'), here('x/p.md')]).toEqual([RULE, 'new\n']);
  });

  it('counts together with the others', async () => {
    mine({
      'x/.gitignore': 'q*\n__pycache__/\n',
      'x/q1.md': 'one\n',
      'x/__pycache__/r.pyc': 'r\n',
      'x/sub/.gitignore': '!q2.md\nq3.md\n',
      'x/sub/q2.md': 'two\n',
      'x/sub/q3.md': 'three\n',
    });
    await send();
    lose('x/.gitignore');
    expect(names(await send())).toEqual([at('x/q1.md')]);
    expect(sent()).toContain('x/sub/q2.md');
  });

  it.each([
    ['it is only in the sync repo and there is no record', true],
    ['it was here', false],
  ])('never shows a file that another rule here hides, when %s', async (_what, isTheirs) => {
    const sub = { 'x/sub/.gitignore': '!p.md\nq*\n', 'x/sub/n.md': 'n\n' };
    if (isTheirs) theirs(sub);
    else mine({ ...sub, 'x/.gitignore': 'other\n' });
    if (isTheirs) dropRecord();
    else await send();
    mine({ 'x/.gitignore': RULE, 'x/sub/.gitignore': null });
    mine({ 'x/sub/p.md': 'two\n', 'x/sub/q.md': 'q\n', 'x/p.md': 'one\n' });
    for (const step of [pull, send, send, pull, send]) {
      await step();
      expect([here('x/sub/p.md'), here('x/sub/q.md')]).toEqual(['two\n', 'q\n']);
      expect(here('x/sub/.gitignore')).toBeUndefined();
      expect(sent()).toEqual(expect.not.arrayContaining(['x/sub/p.md']));
      expect(sent()).toEqual(expect.not.arrayContaining(['x/sub/q.md']));
    }
    expect([...(await send()).lostRules]).toEqual([at('x/sub/.gitignore')]);
    // Another version that would show what this one hid is not taken over.
    theirs({ 'x/sub/.gitignore': 'other\n' });
    await pull();
    expect(here('x/sub/.gitignore')).toBeUndefined();
    expect(names(await send())).toEqual([at('x/sub/q.md')]);
    // One that shows nothing is.
    theirs({ 'x/.gitignore': `${RULE}more\n` });
    expect([...(await pull()).keptIgnores]).toEqual([[at('x/sub/.gitignore'), 1]]);
    expect(here('x/.gitignore')).toBe(`${RULE}more\n`);
  });
});

it('goes, and shares what it hid, in a shared folder of native Windows', async () => {
  w.upstream({ 'shared/rules/.gitignore': 'p.md\n' });
  w.rebase();
  const { readSynced } = await import('./synced-state.ts');
  const { sharedNameRoot } = await import('./links.mirror.ts');
  const { folderKey, recordKey } = await import('./synced-roots.ts');
  const { planFiles } = await import('./synced-files.ts');
  const root = sharedNameRoot('rules');
  mkdirSync(root.local, { recursive: true });
  writeFileSync(join(root.local, 'p.md'), 'one\n');
  const state = readSynced(w.repo);
  const repoPath = 'shared/rules/.gitignore';
  const key = recordKey({ repoPath, abs: join(root.local, '.gitignore') });
  const entry = { size: 0, mtime: 0, hash: state.theirs.get(repoPath)! };
  state.record = { [folderKey(root)]: entry, [key]: entry };
  const plan = planFiles(root, state);
  expect([plan.freed, plan.remove, plan.copy]).toEqual([[], ['.gitignore'], ['p.md']]);
});

describe('the message of push', () => {
  const { mine, send } = syncedSteps(TESTED[0]);

  it('names the files and what to do, but not before the pull of a sync', async () => {
    mine({ 'x/.gitignore': 'p.md\n', 'x/a.md': 'a\n', 'x/p.md': 'one\n' });
    await send();
    const rule = join(TESTED[0].local(), 'x', '.gitignore');
    rmSync(rule);
    const synced = await send();
    const { reportPush } = await import('./synced-report.ts');
    reportPush({ ...synced, isPulledFirst: true }, true);
    expect(said()).not.toContain('missing here');
    reportPush(synced);
    reportPush(synced, true);
    const what = `because the .gitignore that hid them is missing here: ${join(dirname(rule), 'p.md')}.`;
    expect(said()).toContain(`did not send 1 file ${what}`);
    expect(said()).toContain(`would not send 1 file ${what}`);
    expect(said()).toContain(`empty or edit it after that. Then push: ${rule}`);
  });
});
