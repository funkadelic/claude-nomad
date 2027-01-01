import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g } from '../test-support/git.ts';
import {
  SKILLS,
  here,
  kept,
  lost,
  mine,
  preview,
  pull,
  push,
  said,
  skills,
  theirs,
  w,
  useSkills,
  type Files,
} from '../test-support/skill-edits.ts';
import { applyFiles } from '../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useSkills();

describe('a pull with a .gitignore in a skill', () => {
  it('keeps one that was edited or added here, and sends it', async () => {
    theirs({ 'x/.gitignore': 'secret\n' });
    await pull();
    mine({ 'x/.gitignore': 'secret\nmore\n', 'y/.gitignore': 'log\n', 'x/more': 'private\n' });
    await pull();
    expect(kept()).toEqual({ here: ['x/.gitignore', 'y/.gitignore'] });
    await push();
    expect(w.inOrigin(SKILLS)).toMatchObject({
      'x/.gitignore': 'secret\nmore',
      'y/.gitignore': 'log',
    });
    expect(w.inOrigin(SKILLS)).not.toHaveProperty(['x/more']);
  });

  it('takes the synced one when both changed, as push would hold back the one here', async () => {
    theirs({ 'x/.gitignore': 'secret\n' });
    await pull();
    mine({ 'x/.gitignore': 'mine\n', 'x/new.md': 'mine\n' });
    theirs({ 'x/.gitignore': 'secret\nnew.md\n' });
    await pull();
    expect(here('x/.gitignore')).toBe('secret\nnew.md\n');
    expect(lost()).toEqual([expect.stringContaining(join('x', '.gitignore'))]);
    expect(here('x/new.md')).toBe('mine\n');
    await push();
    expect(w.inOrigin(`${SKILLS}/x`)).not.toHaveProperty(['new.md']);
  });

  it('previews the rule it keeps for a private file in a skill another machine deleted', async () => {
    theirs({ 'x/.gitignore': 'secret\n' });
    await pull();
    mine({ 'x/secret': 'private\n' });
    theirs({ x: null });
    // A dry run rebases the sync repo too, so go back before the real one.
    await pull({ dryRun: true });
    expect(said.join('\n')).toContain('would not change this .gitignore');
    g(['reset', '-q', '--hard', 'HEAD~1'], w.repo);
    await pull();
    expect(said.join('\n')).toContain('did not change this .gitignore');
    expect(readdirSync(join(skills, 'x'))).toEqual(['.gitignore', 'secret']);
  });

  it('does not let a private file show because of an edited .gitignore', async () => {
    theirs({ 'x/.gitignore': 'secret\n', 'x/sub/.gitignore': 'secret\n', 'x/sub/k.md': '1\n' });
    await pull();
    // The upper one still hides it, until another machine takes that rule out.
    mine({ 'x/sub/.gitignore': 'other\n', 'x/sub/secret': 'private\n' });
    theirs({ 'x/.gitignore': 'none\n' });
    await pull();
    expect(here('x/sub/.gitignore')).toBe('other\n');
    expect(here('x/.gitignore')).toBe('secret\n');
    await push();
    expect(w.inOrigin(`${SKILLS}/x`)).not.toHaveProperty(['sub/secret']);
  });
});

describe('the push preview of a sync', () => {
  const both = { 'x/a.md': 'mine\n', 'x/new.md': 'mine\n' };

  it.each<[string, string[], Files, ...Files[]]>([
    ['an edit', ['x/a.md', 'x/new.md'], both, { 'x/b.md': '2\n' }],
    ['two edits', ['x/a.md', 'x/new.md'], both, { 'x/a.md': '2\n', 'x/new.md': '2' }],
    [
      'a rewritten skill',
      ['x/a.md'],
      { 'x/a.md': 'mine\n' },
      { 'x/SKILL.md': '2\n', 'x/a.md': null, 'x/b.md': null },
    ],
    [
      'a deletion on both sides',
      ['x/b.md'],
      { 'x/a.md': null, 'x/b.md': 'mine\n' },
      { 'x/c.md': null },
    ],
    [
      'a deleted skill',
      ['x/SKILL.md', 'x/a.md', 'x/b.md', 'x/c.md'],
      { 'x/a.md': 'mine\n' },
      { x: null, y: null },
    ],
    [
      'a folder for a file',
      [],
      { 'x/a.md': 'mine\n' },
      { 'x/a.md': null },
      { 'x/a.md/deep.md': '2\n' },
    ],
    ['a file for a folder', [], { 'x/d/m.md': 'mine\n' }, { 'x/d': '2\n' }],
    ['a new skill', ['own/SKILL.md'], { 'own/SKILL.md': 'mine\n' }, { 'x/a.md': '2\n' }],
    [
      'rules',
      ['x/.gitignore'],
      { 'x/.gitignore': 's\n', 'x/s': '1\n' },
      { 'x/.gitignore': 'a\n', 'x/a.md': '2\n' },
    ],
  ])('is what the push after the pull does, with %s', async (_name, sent, own, ...others) => {
    mine(own);
    for (const other of others) theirs(other);
    w.rebase();
    const before = await preview(true);
    await pull();
    expect(before).toEqual(await preview(false));
    expect(before).toMatchObject({ sent: sent.map((f) => join(SKILLS, f)) });
  });

  it('is that also for an older version next to an edit of a deleted file', async () => {
    theirs({ 'x/SKILL.md': '2\n' });
    await pull();
    mine({ 'x/SKILL.md': '1\n', 'x/b.md': 'mine\n' });
    theirs({ 'x/b.md': null });
    w.rebase();
    const before = await preview(true);
    await pull();
    expect(before).toEqual(await preview(false));
    expect(before).toMatchObject({ unsent: [], sent: [join(SKILLS, 'x', 'b.md')] });
  });

  it('still sends an edit in a shared folder, which native Windows takes in before the pull', async () => {
    w.upstream({ 'shared/commands/a.md': '1\n' });
    w.rebase();
    applyFiles(join(w.home, '.claude'), { 'commands/a.md': 'mine\n' });
    vi.resetModules();
    const { readSynced } = await import('./synced-state.ts');
    const state = { ...readSynced(w.repo), isPulledFirst: true };
    const root = (await import('./links.mirror.ts')).sharedNameRoot('commands');
    const { planFiles } = await import('./synced-files.ts');
    expect(planFiles(root, state).copy).toEqual(['a.md']);
  });
});
