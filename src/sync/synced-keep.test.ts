// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  isThere,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';
import type * as utils from '../core/utils.ts';
import type { SyncedState } from './synced-state.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Files = Record<string, string | null>;

const SKILLS = 'shared/skills';
/** Links and the exec bit. */
const onPosix = it.skipIf(process.platform === 'win32');

let tmp: string;
let w: SyncedWorld;
let said: string[];
let skills: string;

const pull = async (opts: { dryRun?: boolean } = {}): Promise<void> => {
  vi.resetModules();
  said = [];
  (await import('../commands/pull/pull.ts')).runPullCore(opts);
};

/** What a push of the skills says and would send, `isPulledFirst` as in a sync dry run. */
const preview = async (isPulledFirst: boolean): Promise<object> => {
  vi.resetModules();
  const { readSynced } = await import('./synced-state.ts');
  const { skillsRoot, syncSkillsPush } = await import('./skills-sync.ts');
  const state = { ...readSynced(w.repo), isPulledFirst };
  syncSkillsPush('preview', { synced: state, dryRun: true });
  const tree = mkdtempSync(join(tmp, 'tree-'));
  (await import('./synced-apply.ts')).stageFiles(skillsRoot(), state, tree);
  const files = readdirSync(tree, { recursive: true }).map(String);
  const sent = files.filter((f) => !statSync(join(tree, f)).isDirectory()).sort();
  const { replaced, unsent, resent, spared, hidden, left } = state;
  return { sent, replaced: [...replaced].sort(), unsent, resent, spared, hidden, left };
};

/** Push the skills to origin, then update the record, as `nomad push` does. */
const push = async (): Promise<SyncedState> => {
  vi.resetModules();
  w.rebase();
  const { readSynced } = await import('./synced-state.ts');
  const synced = readSynced(w.repo);
  (await import('./skills-sync.ts')).syncSkillsPush('push', { synced });
  w.commit();
  g(['push', '-q'], w.repo);
  (await import('./synced-record.ts')).recordSynced(null, { synced });
  return synced;
};

const mine = (files: Files): void => applyFiles(skills, files);
const theirs = (files: Files): void =>
  w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${SKILLS}/${f}`, c])));
const here = (rel: string): string | undefined =>
  isThere(join(skills, rel)) ? readFileSync(join(skills, rel), 'utf8') : undefined;

/** The files each message about a kept change names, relative to the skills folder. */
const kept = (): Record<string, string[]> => {
  const about = {
    here: /\d+ files? you changed here/,
    both: /your version of \d+ files? that another machine/,
    hidden: /\d+ files? here that another machine's/,
    skills: /\d+ skills? that another machine deleted/,
  };
  return Object.fromEntries(
    Object.entries(about).flatMap(([name, re]) => {
      const line = said.find((text) => re.test(text) && /kept|would keep/.test(text));
      if (line === undefined) return [];
      const list = /: (.*?)\. (The next push|Push does)/.exec(line)![1].split(', ');
      return [[name, list.map((f) => f.slice(skills.length + 1).replaceAll('\\', '/')).sort()]];
    }),
  );
};
const lost = (): string[] => said.filter((line) => line.includes('never sent: '));

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-keep-'));
  w = makeSyncedWorld(tmp);
  skills = join(w.home, '.claude', 'skills');
  mkdirSync(join(w.home, '.claude'));
  said = [];
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void said.push(args.join(' ')));
  }
  theirs({ 'x/SKILL.md': '1\n', 'x/a.md': '1\n', 'x/b.md': '1\n', 'x/c.md': '1\n' });
  theirs({ 'y/SKILL.md': '1\n', 'y/a.md': '1\n' });
  await pull();
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.doUnmock('../core/utils.ts');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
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

  it('keeps a skill made only here, also with a text that was synced once', async () => {
    mine({ 'own/SKILL.md': 'mine\n', 'z/SKILL.md': '1\n' });
    theirs({ 'z/SKILL.md': '1\n' });
    theirs({ z: null });
    await pull();
    await pull();
    expect([kept(), readdirSync(skills)]).toEqual([{}, ['own', 'x', 'y', 'z']]);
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
