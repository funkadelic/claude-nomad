import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  said,
  setUpSynced,
  syncedSteps,
  tearDownSynced,
  TESTED,
  w,
} from '../test-support/synced-files.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
beforeEach(setUpSynced);
afterEach(tearDownSynced);

/** Take a folder away and make it again, with nothing in it. */
const empty = (dir: string): void => {
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
};

describe.each(TESTED)('an emptied folder: $name', (folder) => {
  const { inRepo, theirs, mine, send, dropRecord } = syncedSteps(folder);
  const inOrigin = (): string[] => Object.keys(w.inOrigin(folder.repo)).sort();
  const files = { 'x/a.md': 'a\n', 'x/b.md': 'b\n', 'y/c.md': 'c\n' };
  const kept = (count: number) => [{ local: folder.local(), repo: folder.repo, count }];

  it('deletes nothing and says so once, also when files are added after that', async () => {
    mine(files);
    await send();
    theirs({ 'y/new.md': 'theirs\n' });
    empty(folder.local());
    const synced = await send();
    expect(synced.emptied).toEqual(kept(4));
    expect([synced.spared, synced.replaced]).toEqual([[], []]);
    expect((await send()).emptied).toEqual([]);
    // The same content as a synced file does not make that one a moved file.
    for (const text of ['a\n', '2\n', '3\n']) {
      mine({ 'z/new.md': text });
      expect((await send()).emptied).toEqual([]);
    }
    expect(inOrigin()).toEqual([...Object.keys(files), 'y/new.md', 'z/new.md']);
  });

  it('counts private files as nothing', async () => {
    mine({ ...files, 'y/.gitignore': 'private.md\n' });
    await send();
    empty(folder.local());
    mine({ 'y/.gitignore': '*\n', 'y/private.md': 'p\n' });
    expect((await send()).emptied).toEqual(kept(3));
    expect(inOrigin()).toEqual(['x/a.md', 'x/b.md', 'y/.gitignore', 'y/c.md']);
  });

  it('is deleted once its folder in the sync repo is deleted too', async () => {
    mine(files);
    await send();
    empty(folder.local());
    await send();
    rmSync(inRepo(''), { recursive: true });
    const synced = await send();
    expect([synced.emptied, synced.replaced]).toEqual([[], []]);
    expect(inOrigin()).toEqual([]);
  });

  it('loses only the files that are deleted in the sync repo too', async () => {
    mine(files);
    await send();
    empty(folder.local());
    await send();
    rmSync(inRepo('x/a.md'));
    rmSync(inRepo('x/b.md'));
    const synced = await send();
    expect([synced.emptied, synced.replaced]).toEqual([[], []]);
    expect(inOrigin()).toEqual(['y/c.md']);
  });

  it('is not one with a new file in it, so the others go', async () => {
    mine(files);
    await send();
    empty(folder.local());
    mine({ 'z/a.md': 'edited\n' });
    expect((await send()).emptied).toEqual([]);
    expect(inOrigin()).toEqual(['z/a.md']);
  });

  it('keeps its files without this message when there is no record', async () => {
    mine(files);
    await send();
    empty(folder.local());
    dropRecord();
    expect((await send()).emptied).toEqual([]);
    expect(inOrigin()).toEqual(Object.keys(files));
    expect(said()).not.toContain('nothing you sync');
  });
});

it('says what a pull and a push do with it', async () => {
  const { mine, send } = syncedSteps(TESTED[0]);
  mine({ 'x/a.md': 'a\n' });
  await send();
  empty(TESTED[0].local());
  const { reportPush } = await import('./synced-report.ts');
  reportPush(await send(), true);
  expect(said()).toContain(
    `delete the folder ${join(w.repo, TESTED[0].repo)} too, then run \`nomad push\``,
  );
});
