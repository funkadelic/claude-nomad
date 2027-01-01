import { readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SKILLS,
  here,
  kept,
  mine,
  onPosix,
  preview,
  pull,
  push,
  said,
  skills,
  theirs,
  w,
  useSkills,
} from '../test-support/skill-edits.ts';
import { asOneFolder, isThere } from '../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useSkills();

afterEach(() => {
  vi.doUnmock('node:fs');
});

describe('a pull that finds a skill deleted by another machine', () => {
  it('keeps all of a skill that another machine deleted, but not one without an edit', async () => {
    theirs({ 'z/SKILL.md': '1\n' });
    await pull();
    mine({ 'x/a.md': 'mine\n', 'z/SKILL.md': 'mine\n' });
    theirs({ x: null, y: null, z: null });
    // The last skill takes the folder in the sync repo with it.
    for (const opts of [{ dryRun: true }, {}, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ skills: ['x/a.md', 'z/SKILL.md'] });
    }
    expect(readdirSync(skills)).toEqual(['x', 'z']);
    expect(here('x/SKILL.md')).toBe('1\n');
    expect((await push()).resent).toHaveLength(2);
    expect(Object.keys(w.inOrigin(`${SKILLS}/x`))).toEqual(['SKILL.md', 'a.md', 'b.md', 'c.md']);
  });

  it.each([
    ['', false, 1],
    [', the last one', true, 1],
    [', after a preview that brought the deletion', false, 2],
    [', the last one after such a preview', true, 2],
  ])('removes a deleted skill that only has new files here%s', async (_name, isLast, previews) => {
    mine({ 'x/new.md': 'mine\n', 'x/sub/new.md': 'mine\n', 'y/new.md': 'mine\n' });
    theirs(isLast ? { x: null, y: null } : { x: null });
    const others = isLast ? {} : { here: ['y/new.md'] };
    for (let i = 0; i < previews - 1; i++) {
      await pull({ dryRun: true });
      expect(kept()).toEqual(others);
    }
    const before = previews === 2 ? await preview(true) : undefined;
    await pull();
    expect(kept()).toEqual(others);
    expect(readdirSync(skills)).toEqual(isLast ? [] : ['y']);
    const line = said.find((text) => text.includes('the sync repo does not have'));
    expect(line).toContain(`removed ${isLast ? '2 skills' : '1 skill'} `);
    expect(line).toContain(join(skills, 'x', 'new.md'));
    const folder = /Copies are in (.*?)\. To keep/.exec(line!)![1];
    expect(readFileSync(join(folder, 'skills', 'x', 'sub', 'new.md'), 'utf8')).toBe('mine\n');
    if (before !== undefined) expect(before).toEqual(await preview(false));
    const { resent } = await push();
    expect(resent).toEqual([]);
    expect(Object.keys(w.inOrigin(SKILLS)).filter((f) => f.startsWith('x/'))).toEqual([]);
    await pull();
    expect(readdirSync(skills)).toEqual(isLast ? [] : ['y']);
  });

  it('removes a deleted skill of which only new files are left here', async () => {
    mine({ x: null });
    mine({ 'x/new.md': 'mine\n' });
    theirs({ x: null });
    await pull({ dryRun: true });
    await pull();
    expect([kept(), readdirSync(skills)]).toEqual([{}, ['y']]);
    expect(said.join('\n')).toContain(join(skills, 'x', 'new.md'));
  });

  it('names the unedited files when the last skill was deleted, and makes no folder for it', async () => {
    theirs({ x: null, y: null });
    await pull();
    expect(readdirSync(skills)).toEqual([]);
    expect(said.join('\n')).toContain('removed 6 files another machine deleted');
    expect(isThere(join(w.repo, SKILLS))).toBe(false);
  });

  it('sends a deleted skill again with its new files when a synced file was edited too', async () => {
    mine({ 'x/a.md': 'mine\n', 'x/new.md': 'mine\n', 'one.md': '1\n' });
    await push();
    mine({ 'x/a.md': 'again\n', 'x/late.md': 'mine\n', 'one.md': 'mine\n' });
    theirs({ x: null, 'one.md': null });
    for (const opts of [{ dryRun: true }, {}, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ skills: ['one.md', 'x/a.md'] });
    }
    expect((await push()).resent).toHaveLength(2);
    expect(w.inOrigin(SKILLS)).toMatchObject({
      'one.md': 'mine',
      'x/a.md': 'again',
      'x/b.md': '1',
      'x/late.md': 'mine',
      'x/new.md': 'mine',
    });
  });

  it('keeps a private file of a deleted skill, but not a new one next to it', async () => {
    theirs({ 'x/.gitignore': 'secret\n' });
    await pull();
    mine({ 'x/secret': 'private\n', 'x/new.md': 'mine\n' });
    theirs({ x: null });
    await pull();
    expect(readdirSync(join(skills, 'x'))).toEqual(['.gitignore', 'secret']);
    expect(said.join('\n')).toContain('did not change this .gitignore');
    expect(said.join('\n')).toContain(join(skills, 'x', 'new.md'));
    await push();
    expect(Object.keys(w.inOrigin(SKILLS))).toEqual(['y/SKILL.md', 'y/a.md']);
    // What is made there after that is a skill of this machine.
    mine({ 'x/SKILL.md': 'mine\n' });
    await pull();
    expect(here('x/SKILL.md')).toBe('mine\n');
  });

  it('keeps a new file in a folder of a skill that another machine deleted only in part', async () => {
    theirs({ 'x/d/a.md': '1\n', 'x/d/b.md': '1\n' });
    await pull();
    mine({ 'x/d/new.md': 'mine\n' });
    theirs({ 'x/d': null });
    await pull();
    expect([kept(), readdirSync(join(skills, 'x', 'd'))]).toEqual([
      { here: ['x/d/new.md'] },
      ['new.md'],
    ]);
  });

  it('keeps a deleted skill also while others are left, and deletes it with a push', async () => {
    mine({ 'x/a.md': 'mine\n' });
    theirs({ x: null });
    await pull();
    expect(kept()).toEqual({ skills: ['x/a.md'] });
    expect(readdirSync(join(skills, 'x')).sort()).toEqual(['SKILL.md', 'a.md', 'b.md', 'c.md']);
    mine({ x: null });
    await push();
    await pull();
    expect(readdirSync(skills)).toEqual(['y']);
    expect(Object.keys(w.inOrigin(SKILLS))).toEqual(['y/SKILL.md', 'y/a.md']);
  });

  it.each([[false], [true]])(
    'names the edit of a deleted skill that goes as it has a Git repo, after a dry run: %s',
    async (isPreviewed) => {
      mine({ 'y/.GIT/HEAD': 'mine\n', 'y/0.md': 'mine\n', 'y/a.md': 'mine\n' });
      theirs({ y: null });
      if (isPreviewed) await pull({ dryRun: true });
      await pull();
      expect([kept(), isThere(join(skills, 'y'))]).toEqual([{}, false]);
      const line = said.find((text) => text.includes('the sync repo does not have'));
      expect(line).toContain(`never sent: ${join(skills, 'y', 'a.md')}. Copies`);
    },
  );

  it('keeps all of a deleted skill of which the sync repo still has a system file', async () => {
    theirs({ 'x/.DS_Store': '1\n' });
    await pull();
    mine({ 'x/a.md': 'mine\n' });
    theirs({ x: null });
    theirs({ 'x/.DS_Store': '1\n' });
    await pull();
    expect(kept()).toEqual({ skills: ['x/a.md'] });
    expect(said.join('\n')).not.toContain('another machine deleted: ');
    expect(readdirSync(join(skills, 'x')).sort()).toEqual([
      '.DS_Store',
      'SKILL.md',
      'a.md',
      'b.md',
      'c.md',
    ]);
    await push();
    expect(Object.keys(w.inOrigin(`${SKILLS}/x`))).toHaveLength(5);
  });

  it.each(['x/x.log', 'x/a.md'])(
    'does not keep a deleted skill as a new .gitignore hides %s',
    async (rel) => {
      mine({ [rel]: 'mine\n' });
      theirs({ x: null, '.gitignore': '*.log\na.md\n' });
      await pull();
      expect(kept()).toEqual({});
      expect(isThere(join(skills, 'x'))).toBe(false);
      expect(said.join('\n')).toContain('removed 1 skill');
    },
  );

  onPosix('removes a deleted skill with new files whose folder has another case here', async () => {
    renameSync(join(skills, 'x'), join(skills, 'between'));
    renameSync(join(skills, 'between'), join(skills, 'X'));
    vi.doMock('node:fs', asOneFolder(join(skills, 'x'), join(skills, 'X')));
    mine({ 'X/new.md': 'mine\n' });
    theirs({ x: null });
    await pull();
    expect([kept(), readdirSync(skills)]).toEqual([{}, ['y']]);
    expect(said.join('\n')).toContain(join(skills, 'X', 'new.md'));
  });
});
