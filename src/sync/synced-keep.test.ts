import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import {
  SKILLS,
  here,
  kept,
  lost,
  mine,
  onPosix,
  preview,
  pull,
  push,
  said,
  skills,
  theirs,
  tmp,
  w,
  useSkills,
} from '../test-support/skill-edits.ts';
import { applyFiles, asOneFolder, isThere } from '../test-support/synced.ts';
import type * as utils from '../core/utils.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useSkills();

afterEach(() => {
  vi.doUnmock('../core/utils.ts');
  vi.doUnmock('node:fs');
});

describe('a pull with unsent changes in skills', () => {
  it('keeps an edit and a new file, names them, and the next push sends them', async () => {
    mine({ 'x/a.md': 'mine\n', 'x/new.md': 'mine\n', 'own/SKILL.md': 'mine\n' });
    theirs({ 'x/b.md': '2\n', 'x/c.md': null });
    for (const opts of [{ dryRun: true }, {}, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ here: ['x/a.md', 'x/new.md'] });
      expect(lost()).toEqual([]);
    }
    expect([here('x/a.md'), here('x/new.md'), here('x/b.md')]).toEqual(['mine\n', 'mine\n', '2\n']);
    expect(here('x/c.md')).toBeUndefined();
    const { replaced } = await push();
    expect(replaced).toEqual([]);
    expect(w.inOrigin(SKILLS)).toEqual({
      'own/SKILL.md': 'mine',
      'x/SKILL.md': '1',
      'x/a.md': 'mine',
      'x/b.md': '2',
      'x/new.md': 'mine',
      'y/SKILL.md': '1',
      'y/a.md': '1',
    });
    // Sent now, so it follows the other machines again.
    theirs({ 'x/a.md': '3\n', 'x/new.md': null });
    await pull();
    expect(kept()).toEqual({});
    expect([here('x/a.md'), here('x/new.md')]).toEqual(['3\n', undefined]);
  });

  it('keeps a file that another machine changed, added or deleted too, and says so', async () => {
    mine({ 'x/a.md': 'mine\n', 'x/b.md': 'mine\n', 'x/new.md': 'mine\n' });
    theirs({ 'x/a.md': '2\n', 'x/b.md': null, 'x/new.md': '2\n', 'x/SKILL.md': '2\n' });
    for (const opts of [{ dryRun: true }, {}, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ both: ['x/a.md', 'x/b.md', 'x/new.md'] });
    }
    expect(here('x/SKILL.md')).toBe('2\n');
    const { replaced } = await push();
    // Nothing is replaced where the other machine deleted the file.
    expect([...replaced].sort()).toEqual([`${SKILLS}/x/a.md`, `${SKILLS}/x/new.md`]);
    expect(w.inOrigin(`${SKILLS}/x`)).toEqual({
      'SKILL.md': '2',
      'a.md': 'mine',
      'b.md': 'mine',
      'c.md': '1',
      'new.md': 'mine',
    });
  });

  it('gives the other version once the file is moved away, as the message says', async () => {
    mine({ 'x/a.md': 'mine\n', 'x/b.md': 'mine\n' });
    theirs({ 'x/a.md': '2\n', 'x/b.md': null });
    await pull();
    expect(kept()).toEqual({ both: ['x/a.md', 'x/b.md'] });
    mine({ 'x/a.md': null, 'x/b.md': null });
    await pull();
    expect(kept()).toEqual({});
    expect([here('x/a.md'), here('x/b.md')]).toEqual(['2\n', undefined]);
    await push();
    expect(w.inOrigin(`${SKILLS}/x`)).toEqual({ 'SKILL.md': '1', 'a.md': '2', 'c.md': '1' });
  });

  it('names a version that another machine sends between the pull and the push', async () => {
    mine({ 'x/a.md': 'mine\n' });
    theirs({ 'x/a.md': '2\n' });
    await pull();
    theirs({ 'x/a.md': '3\n' });
    expect((await push()).replaced).toEqual([`${SKILLS}/x/a.md`]);
    expect(w.inOrigin(`${SKILLS}/x`)).toHaveProperty(['a.md'], 'mine');
  });

  it('keeps a skill made only here, also with a text that was synced once', async () => {
    mine({ 'own/SKILL.md': 'mine\n', 'z/SKILL.md': '1\n' });
    theirs({ 'z/SKILL.md': '1\n' });
    theirs({ z: null });
    await pull();
    await pull();
    expect([kept(), readdirSync(skills)]).toEqual([{}, ['own', 'x', 'y', 'z']]);
  });

  it('takes the synced version of a file put back to an older text, unless it was pushed first', async () => {
    theirs({ 'x/a.md': '2\n', 'x/b.md': '2\n', 'x/c.md': null });
    await pull();
    mine({ 'x/a.md': '1\n', 'x/b.md': '1\n', 'x/c.md': '1\n' });
    theirs({ 'x/b.md': '3\n' });
    w.rebase();
    const before = await preview(true);
    for (const opts of [{ dryRun: true }, {}]) {
      await pull(opts);
      expect([kept(), lost()]).toEqual([{}, []]);
    }
    expect([here('x/a.md'), here('x/b.md'), here('x/c.md')]).toEqual(['2\n', '3\n', undefined]);
    expect(before).toEqual(await preview(false));
    expect(before).toMatchObject({ sent: [] });
    mine({ 'x/a.md': '1\n' });
    // Nobody else changed the file, so push has nothing to name.
    expect((await push()).replaced).toEqual([]);
    expect(w.inOrigin(`${SKILLS}/x`)).toMatchObject({ 'a.md': '1', 'b.md': '3' });
    await pull();
    expect(here('x/a.md')).toBe('1\n');
  });

  it.each([['2\n'], [null]])(
    'sends no edit that was undone after a pull kept it, next to their %j',
    async (other) => {
      mine({ 'x/a.md': 'mine\n', 'x/b.md': 'mine\n' });
      theirs({ 'x/a.md': other });
      await pull();
      expect(kept()).toEqual({ both: ['x/a.md'], here: ['x/b.md'] });
      mine({ 'x/a.md': '1\n' });
      const { unsent, replaced } = await push();
      expect([unsent, replaced]).toEqual([[`${SKILLS}/x/a.md`], []]);
      expect(w.inOrigin(`${SKILLS}/x`)['a.md']).toBe(other?.trim());
      expect(w.inOrigin(`${SKILLS}/x`)).toHaveProperty(['b.md'], 'mine');
      await pull();
      expect([kept(), here('x/a.md')]).toEqual([{}, other ?? undefined]);
      // What push says to do for a change that is meant.
      mine({ 'x/a.md': '1\n' });
      expect((await push()).unsent).toEqual([]);
      expect(w.inOrigin(`${SKILLS}/x`)).toHaveProperty(['a.md'], '1');
    },
  );

  it('sends no unedited file that the record of this machine does not know', async () => {
    theirs({ 'x/a.md': '2\n', 'x/new.md': '1\n' });
    // As a pull under another NOMAD_HOST brought them, before they were undone elsewhere.
    mine({ 'x/a.md': '2\n', 'x/new.md': '1\n' });
    theirs({ 'x/a.md': '1\n', 'x/new.md': null });
    await pull();
    expect([kept(), lost()]).toEqual([{}, []]);
    expect([here('x/a.md'), here('x/new.md')]).toEqual(['1\n', undefined]);
  });

  it('sends all it kept, also where a push alone would leave the whole skill to the others', async () => {
    mine({ 'x/a.md': 'mine\n', 'x/b.md': 'mine\n' });
    theirs({ 'x/SKILL.md': '2\n', 'x/b.md': null });
    await pull();
    expect(kept()).toEqual({ here: ['x/a.md'], both: ['x/b.md'] });
    expect((await push()).unsent).toEqual([]);
    expect(w.inOrigin(`${SKILLS}/x`)).toMatchObject({
      'SKILL.md': '2',
      'a.md': 'mine',
      'b.md': 'mine',
    });
  });

  it('takes a folder in place of an edited file, and the other way round, with all its files', async () => {
    theirs({ 'x/d/a.md': '1\n', 'x/d/b.md': '1\n', 'y/d/a.md': '1\n' });
    await pull();
    mine({ 'x/a.md': 'mine\n', 'x/d/a.md': 'mine\n', 'x/d/mine.md': 'mine\n', 'x/f': 'mine\n' });
    mine({ 'x/new.md': 'mine\n', 'y/a.md': 'mine\n' });
    theirs({ 'x/a.md': null, 'x/d': null, y: null });
    theirs({ 'x/a.md/deep.md': '2\n', 'x/d': 'file\n', 'x/f/k.md': '2\n', y: 'file\n' });
    await pull();
    expect(kept()).toEqual({ here: ['x/new.md'] });
    for (const rel of ['x/a.md', 'x/d/a.md', 'x/d/mine.md', 'x/f', 'y/a.md']) {
      expect(lost()[0]).toContain(join(skills, rel));
    }
    expect((await push()).replaced).toEqual([]);
    expect(w.inOrigin(SKILLS)).toEqual({
      'x/SKILL.md': '1',
      'x/a.md/deep.md': '2',
      'x/b.md': '1',
      'x/c.md': '1',
      'x/d': 'file',
      'x/f/k.md': '2',
      'x/new.md': 'mine',
      y: 'file',
    });
  });

  it('puts back a folder that was turned into a file here, and names the file', async () => {
    mine({ y: null });
    mine({ y: 'mine\n' });
    await pull();
    expect([kept(), here('y/a.md')]).toEqual([{}, '1\n']);
    expect(lost()).toEqual([expect.stringContaining(join(skills, 'y'))]);
  });

  onPosix('puts back a skill, a folder and a file that were replaced by links here', async () => {
    theirs({ 'x/d/k.md': '1\n' });
    await pull();
    for (const rel of ['y', 'x/d', 'x/a.md']) {
      renameSync(join(skills, rel), join(tmp, rel.replace('/', '-')));
      symlinkSync(join(tmp, rel.replace('/', '-')), join(skills, rel));
    }
    symlinkSync('a.md', join(skills, 'x', 'link.md'));
    w.rebase();
    const before = await preview(true);
    await pull();
    expect(kept()).toEqual({});
    for (const rel of ['y', 'x/d', 'x/a.md']) {
      expect(lstatSync(join(skills, rel)).isSymbolicLink()).toBe(false);
      expect(lost()[0]).toContain(join(skills, rel));
    }
    expect(before).toEqual(await preview(false));
    expect(before).toMatchObject({ sent: [], replaced: [] });
  });

  onPosix('names the other version when another machine only changed the exec bit', async () => {
    w.upstreamEdit((clone) => chmodSync(join(clone, SKILLS, 'x', 'a.md'), 0o755));
    mine({ 'x/a.md': 'mine\n' });
    for (const opts of [{ dryRun: true }, {}, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ both: ['x/a.md'] });
    }
    expect((await push()).replaced).toEqual([`${SKILLS}/x/a.md`]);
  });

  it('calls no file replaced where only the exec bit changed, or nothing was there', async () => {
    theirs({ 'x/b.md': null });
    await pull();
    chmodSync(join(skills, 'x', 'a.md'), 0o755);
    mine({ 'x/b.md': '1\n' });
    expect((await push()).replaced).toEqual([]);
    expect(w.inOrigin(`${SKILLS}/x`)).toHaveProperty(['b.md'], '1');
  });

  onPosix('takes the synced exec bit where nothing else was changed here', async () => {
    chmodSync(join(skills, 'x', 'a.md'), 0o755);
    await pull();
    expect(kept()).toEqual({});
    expect(statSync(join(skills, 'x', 'a.md')).mode & 0o100).toBe(0);
  });

  it('names a file both added that another machine deleted since', async () => {
    mine({ 'x/new.md': 'mine\n' });
    theirs({ 'x/new.md': '2\n' });
    await pull();
    theirs({ 'x/new.md': null });
    for (const opts of [{ dryRun: true }, {}, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ both: ['x/new.md'] });
    }
  });

  it('says nothing about a file that is the same on both sides', async () => {
    mine({ 'x/a.md': 'mine\n' });
    theirs({ 'x/a.md': '2\n' });
    await pull();
    mine({ 'x/a.md': '2\n' });
    await pull();
    expect(kept()).toEqual({});
  });

  it('takes the synced version of a file under a git filter', async () => {
    const rules = 'shared/skills/** filter=upper\nshared/skills/y/** -filter\n';
    w.upstream({ '.gitattributes': rules });
    mine({ 'x/a.md': 'mine\n', 'y/a.md': 'mine\n' });
    await pull();
    expect(kept()).toEqual({ here: ['y/a.md'] });
    expect(here('x/a.md')).toBe('1\n');
    expect(lost()).toEqual([expect.stringContaining(join(skills, 'x', 'a.md'))]);
    // Nor does such a file make the pull keep a deleted skill.
    mine({ 'x/a.md': 'mine\n' });
    theirs({ x: null });
    await pull();
    expect(isThere(join(skills, 'x'))).toBe(false);
  });

  it.each(['ident', 'working-tree-encoding=UTF-16LE'])(
    'takes the synced version of a file with the git attribute %s',
    async (attribute) => {
      w.upstream({ '.gitattributes': `shared/skills/x/a.md ${attribute}\n` });
      mine({ 'x/a.md': 'mine\n', 'x/b.md': 'mine\n' });
      await pull();
      expect(kept()).toEqual({ here: ['x/b.md'] });
    },
  );

  it.each([
    ['filter=upper', '1\n', '# none'],
    ['text eol=crlf', '1\r\n', '# none'],
    ['text eol=crlf', '1\r\n', '* -text'],
  ])(
    'calls no file edited as another machine changed %s, text %j, to %s',
    async (rule, text, next) => {
      w.upstream({ '.gitattributes': `shared/skills/x/a.md ${rule}\n` });
      // What git makes of the file when it checks it out.
      if (rule.startsWith('filter')) theirs({ 'x/a.md': 'STORED\n' });
      await pull();
      mine({ 'x/a.md': rule.startsWith('filter') ? 'stored\n' : text, 'x/b.md': 'mine\n' });
      w.upstream({ '.gitattributes': `${next}\n` });
      theirs({ 'x/a.md': '3\n' });
      await pull();
      expect(kept()).toEqual({ here: ['x/b.md'] });
      expect(here('x/a.md')).toBe('3\n');
      // Without the rule an edit of it counts again.
      mine({ 'x/a.md': 'mine\n' });
      await pull();
      expect(kept()).toEqual({ here: ['x/a.md', 'x/b.md'] });
    },
  );

  it('takes a Git repo out of a skill, as push would stop at it', async () => {
    mine({ 'y/.git/config': 'mine\n', 'y/.git/HEAD': 'mine\n', 'y/a.md': 'mine\n' });
    await pull();
    expect(kept()).toEqual({ here: ['y/a.md'] });
    expect(isThere(join(skills, 'y', '.git'))).toBe(false);
    expect(lost()[0]).toContain(join(skills, 'y', '.git', 'config'));
  });

  it('leaves a system file next to the skills alone that nobody synced', async () => {
    mine({ '.DS_Store': 'mine\n' });
    await pull();
    expect(here('.DS_Store')).toBe('mine\n');
    expect(said.join('\n')).not.toContain('.DS_Store');
  });

  it('counts system files as no change', async () => {
    const junk = { '.DS_Store': 'mine\n', 'Thumbs.db': 'mine\n', 'sub/desktop.ini': 'mine\n' };
    mine(Object.fromEntries(Object.entries(junk).map(([f, c]) => [`x/${f}`, c])));
    theirs({ x: null });
    await pull();
    expect(kept()).toEqual({});
    expect(isThere(join(skills, 'x'))).toBe(false);
    mine({ 'y/.DS_Store': 'mine\n' });
    await push();
    expect(Object.keys(w.inOrigin(SKILLS))).toEqual(['y/SKILL.md', 'y/a.md']);
  });

  it('leaves system files alone that were synced once, also next to the skills', async () => {
    theirs({ '.DS_Store': '1\n', 'y/.DS_Store': '1\n' });
    await pull();
    mine({ '.DS_Store': 'mine\n', 'y/.DS_Store': 'mine\n' });
    await push();
    expect(w.inOrigin(SKILLS)).toMatchObject({ '.DS_Store': '1', 'y/.DS_Store': '1' });
    mine({ y: null });
    await push();
    expect(Object.keys(w.inOrigin(SKILLS)).filter((f) => !f.startsWith('x/'))).toEqual([
      '.DS_Store',
    ]);
  });

  it("says that an edit is not sent when another machine's .gitignore hides it now", async () => {
    mine({ 'x/a.md': 'mine\n' });
    theirs({ 'x/a.md': null, 'x/.gitignore': 'a.md\n' });
    g(['pull', '-q', '--rebase'], w.repo);
    const before = await preview(true);
    for (const opts of [{ dryRun: true }, {}]) {
      await pull(opts);
      expect(kept()).toEqual({ hidden: ['x/a.md'] });
    }
    expect(before).toEqual(await preview(false));
    expect(before).toMatchObject({ sent: [], hidden: [] });
    await push();
    expect([here('x/a.md'), w.inOrigin(SKILLS)['x/a.md']]).toEqual(['mine\n', undefined]);
  });

  it('removes unedited files that the other machine left out when it made a skill again', async () => {
    theirs({ 'x/c.md': '2\n' });
    await pull();
    mine({ 'x/a.md': 'mine\n' });
    theirs({ x: null });
    await pull();
    // Put back to an older text, which is no edit for a pull. But it is not theirs either.
    mine({ 'x/c.md': '1\n' });
    theirs({ 'x/SKILL.md': '2\n' });
    await pull();
    expect(readdirSync(join(skills, 'x')).sort()).toEqual(['SKILL.md', 'a.md', 'c.md']);
    await push();
    expect(w.inOrigin(`${SKILLS}/x`)).toMatchObject({ 'SKILL.md': '2', 'a.md': 'mine' });
    expect(w.inOrigin(`${SKILLS}/x`)).not.toHaveProperty(['b.md']);
  });

  onPosix(
    'says nothing of edits behind a link, which the pull replaces with a real folder',
    async () => {
      const real = join(tmp, 'real');
      renameSync(skills, real);
      symlinkSync(real, skills);
      applyFiles(real, { 'x/a.md': 'mine\n' });
      for (const opts of [{ dryRun: true }, {}]) {
        await pull(opts);
        expect(kept()).toEqual({});
      }
      expect(here('x/a.md')).toBe('1\n');
      expect(readFileSync(join(real, 'x', 'a.md'), 'utf8')).toBe('mine\n');
    },
  );

  it('does not keep a file that is in place of the whole folder', async () => {
    rmSync(skills, { recursive: true });
    writeFileSync(skills, 'mine\n');
    await pull();
    expect(kept()).toEqual({});
    expect(here('x/a.md')).toBe('1\n');
  });

  onPosix('keeps an edit in a skill the sync repo now spells in another case', async () => {
    w.upstreamEdit((clone) => {
      // In two steps, as macOS takes X for the folder that is there.
      g(['mv', `${SKILLS}/x`, `${SKILLS}/between`], clone);
      g(['mv', `${SKILLS}/between`, `${SKILLS}/X`], clone);
    });
    vi.doMock('node:fs', asOneFolder(join(skills, 'X'), join(skills, 'x')));
    mine({ 'x/a.md': 'mine\n', 'x/new.md': 'mine\n' });
    await pull();
    expect([here('x/a.md'), here('x/new.md')]).toEqual(['mine\n', 'mine\n']);
    expect(lost()).toEqual([]);
  });

  it('brings back a file deleted here, and never keeps cache files', async () => {
    mine({ 'x/a.md': null, 'x/b.md': 'mine\n', 'x/__pycache__/a.pyc': 'cache\n' });
    await pull();
    expect(kept()).toEqual({ here: ['x/b.md'] });
    expect(here('x/a.md')).toBe('1\n');
    expect(isThere(join(skills, 'x', '__pycache__'))).toBe(false);
  });

  it('protects an edit from what a stopped push left in the sync repo folder', async () => {
    applyFiles(join(w.repo, SKILLS), { 'x/a.md': 'older\n', 'own/SKILL.md': 'older\n' });
    mine({ 'x/a.md': 'mine\n', 'own/SKILL.md': 'mine\n' });
    await pull();
    expect([here('x/a.md'), here('own/SKILL.md')]).toEqual(['mine\n', 'mine\n']);
  });

  it('keeps an edit when an earlier pull was stopped, though its skill lacks a file', async () => {
    theirs({ 'x/late.md': '1\n' });
    w.rebase();
    vi.resetModules();
    const { readForPull } = await import('./synced-state.ts');
    (await import('./synced-record.ts')).markAll(null, readForPull(w.repo));
    mine({ 'x/a.md': 'mine\n' });
    theirs({ 'x/late.md': null, 'x/a.md': null });
    await pull();
    expect(kept()).toEqual({ both: ['x/a.md'] });
    expect(here('x/a.md')).toBe('mine\n');
    await push();
    expect(w.inOrigin(`${SKILLS}/x`)).toHaveProperty(['a.md'], 'mine');
  });
});

describe('a pull that cannot tell an edit', () => {
  const recordFile = (): string =>
    join(w.home, '.cache', 'claude-nomad', 'synced-files-test-host.json');

  it.each([
    ['is no record', (): void => rmSync(recordFile())],
    ['is a damaged record', (): void => writeFileSync(recordFile(), '{')],
    [
      'is only a record of other folders',
      (): void => {
        const old = JSON.parse(readFileSync(recordFile(), 'utf8')) as { files: object };
        const others = Object.entries(old.files).filter(([key]) => !key.startsWith(`${SKILLS}/`));
        writeFileSync(recordFile(), JSON.stringify({ ...old, files: Object.fromEntries(others) }));
      },
    ],
    [
      'was never a finished pull',
      (): void => {
        const old = JSON.parse(readFileSync(recordFile(), 'utf8')) as object;
        const unfinished = { [`${SKILLS}/\0${skills}`]: { commits: [''], isFirst: true } };
        writeFileSync(recordFile(), JSON.stringify({ ...old, unfinished }));
      },
    ],
  ])('takes the synced version and names the file when there %s', async (_name, spoil) => {
    mine({ 'x/a.md': 'mine\n' });
    spoil();
    await pull();
    expect(here('x/a.md')).toBe('1\n');
    expect(kept()).toEqual({});
    expect(lost()).toEqual([expect.stringContaining(join(skills, 'x', 'a.md'))]);
  });
});

describe('a pull whose sync repo cannot answer', () => {
  /** Let each call of git with `arg` fail while `failing.on` is set. */
  const failAt = (arg: string): { on: boolean } => {
    const failing = { on: true };
    vi.doMock('../core/utils.ts', async (original) => {
      const real = await original<typeof utils>();
      return {
        ...real,
        gitCaptureRaw: (args: string[], ...rest: [string]) => {
          if (failing.on && args.includes(arg)) throw new Error('git died');
          return real.gitCaptureRaw(args, ...rest);
        },
      };
    });
    return failing;
  };

  it.each([['x'], ['y']])(
    'takes the synced version without a history, %s changed too',
    async (skill) => {
      mine({ 'x/a.md': 'mine\n' });
      theirs({ [`${skill}/new.md`]: '2\n' });
      failAt('--full-history');
      await pull();
      expect([kept(), here('x/a.md'), here(`${skill}/new.md`)]).toEqual([{}, '1\n', '2\n']);
    },
  );

  it('takes the synced version in a shallow clone, as an edit looks like an old copy there', async () => {
    writeFileSync(join(w.repo, '.git', 'shallow'), `${gitOut(['rev-parse', 'HEAD~1'], w.repo)}\n`);
    // A record of this clone: the one from before names another first commit.
    await pull();
    mine({ 'x/a.md': 'mine\n' });
    await pull();
    expect([kept(), here('x/a.md')]).toEqual([{}, '1\n']);
    expect(lost()).toEqual([expect.stringContaining(join(skills, 'x', 'a.md'))]);
  });

  it('calls no file edited when it could not tell which ones a filter changes', async () => {
    const failing = failAt('check-attr');
    await pull();
    failing.on = false;
    for (const isKept of [false, true]) {
      mine({ 'x/a.md': 'mine\n' });
      await pull();
      expect(kept()).toEqual(isKept ? { here: ['x/a.md'] } : {});
    }
  });

  it('stops before it changes anything when it cannot tell what to keep', async () => {
    mine({ 'x/a.md': 'mine\n' });
    writeFileSync(join(w.home, '.claude', 'settings.json'), '{"mine":1}\n');
    const failing = failAt('check-attr');
    await expect(pull()).rejects.toThrow(/could not tell which files in .* you changed/);
    expect(here('x/a.md')).toBe('mine\n');
    expect(readFileSync(join(w.home, '.claude', 'settings.json'), 'utf8')).toBe('{"mine":1}\n');
    await pull({ dryRun: true });
    expect(kept()).toEqual({});
    await expect(preview(true)).resolves.toBeDefined();
    failing.on = false;
    await pull();
    expect(kept()).toEqual({ here: ['x/a.md'] });
  });
});
