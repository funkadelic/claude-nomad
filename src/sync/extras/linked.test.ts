// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import type * as nodeFs from 'node:fs';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g } from '../../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  isThere,
  makeSyncedWorld,
  type SyncedWorld,
} from '../../test-support/synced.ts';
import type { SyncedState } from '../synced-state.ts';

const isWin = process.platform === 'win32';
const EXTRAS = 'shared/extras/p';

let tmp: string;
let w: SyncedWorld;
let runs = 0;

/** Path in the project, and in its synced folder. */
const mine = (rel = ''): string => join(w.proj, rel);
const own = (rel = ''): string => join(w.repo, EXTRAS, rel);
const inOrigin = (): Record<string, string> => w.inOrigin(EXTRAS);

/** `push` for the extras: take in other machines' commits, copy, send, record. */
const push = async (): Promise<string[]> => (await pushState()).pushed;

/** `push`, with what it noted for its messages. */
async function pushState(): Promise<SyncedState & { pushed: string[] }> {
  w.rebase();
  const { readSynced } = await import('../synced-state.ts');
  const synced = readSynced(w.repo);
  const { pushed } = (await import('./extras.ts')).remapExtrasPush(`push-${runs++}`, { synced });
  w.commit();
  g(['push', '-q'], w.repo);
  (await import('../synced-record.ts')).recordSynced(null, { synced });
  return { ...synced, pushed };
}

/** `pull` for the extras: take in other machines' commits, copy, record. */
async function pull(): Promise<string[]> {
  w.rebase();
  const ts = `pull-${runs++}`;
  const { readForPull } = await import('../synced-state.ts');
  const synced = readForPull(w.repo);
  const { pulled } = (await import('./extras.ts')).remapExtrasPull(ts, { synced });
  (await import('../synced-record.ts')).recordSynced(null, { ts, synced });
  return pulled;
}

/** Put a link to the synced copy in place of a folder of the project, or of the project itself. */
function linkTo(rel = ''): void {
  rmSync(mine(rel), { recursive: true, force: true });
  symlinkSync(own(rel), mine(rel), 'junction');
}

/** Put a real folder with only `files` in place of a link. */
function unlinkTo(rel: string, files: Record<string, string>): void {
  rmSync(mine(rel), { recursive: true });
  mkdirSync(mine(rel));
  applyFiles(mine(rel), files);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-linked-'));
  w = makeSyncedWorld(tmp);
  const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.claude', '.planning'] } };
  w.upstream({
    'path-map.json': JSON.stringify(map),
    [`${EXTRAS}/.claude/rules/a.md`]: 'a\n',
    [`${EXTRAS}/.claude/b.md`]: 'b\n',
    [`${EXTRAS}/.planning/plan/a.md`]: 'a\n',
    [`${EXTRAS}/.planning/b.md`]: 'b\n',
  });
  w.rebase();
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const SYNCED = {
  '.claude/rules/a.md': 'a',
  '.claude/b.md': 'b',
  '.planning/plan/a.md': 'a',
  '.planning/b.md': 'b',
};

describe('the project folder is a link to its synced folder', () => {
  beforeEach(() => linkTo());

  it('push sends edits, new files and deletions, and keeps them here', async () => {
    await push();
    applyFiles(w.proj, {
      '.claude/rules/a.md': 'edit\n',
      '.claude/new.md': 'new\n',
      '.claude/b.md': null,
      '.planning/plan/a.md': 'edit\n',
    });
    expect(await push()).toEqual(['p/.claude', 'p/.planning']);
    const sent = {
      '.claude/rules/a.md': 'edit',
      '.claude/new.md': 'new',
      '.planning/plan/a.md': 'edit',
      '.planning/b.md': 'b',
    };
    expect(inOrigin()).toEqual(sent);
    await push();
    expect(inOrigin()).toEqual(sent);
    expect(isThere(mine('.claude/new.md'))).toBe(true);
  });

  it('pull keeps an edit next to the change of another machine', async () => {
    applyFiles(w.proj, { '.claude/rules/a.md': 'edit\n', '.planning/plan/a.md': 'edit\n' });
    w.upstream({ [`${EXTRAS}/.claude/b.md`]: 'theirs\n', [`${EXTRAS}/.planning/b.md`]: null });
    expect(await pull()).toEqual(['p/.claude', 'p/.planning']);
    await push();
    expect(inOrigin()).toEqual({
      '.claude/rules/a.md': 'edit',
      '.claude/b.md': 'theirs',
      '.planning/plan/a.md': 'edit',
    });
  });

  it('push puts back a .claude that was deleted as a whole', async () => {
    rmSync(mine('.claude'), { recursive: true });
    await push();
    expect(inOrigin()).toEqual(SYNCED);
  });

  it.skipIf(isWin)('a .claude in it that is a link stays one', async () => {
    rmSync(mine('.claude'), { recursive: true });
    symlinkSync(tmp, mine('.claude'));
    await push();
    await pull();
    expect(readlinkSync(own('.claude'))).toBe(tmp);
    expect(inOrigin()).toMatchObject({ '.claude': tmp });
  });
});

it('a push after the project folder is a real one again deletes nothing', async () => {
  await pull();
  linkTo();
  await push();
  await pull();
  unlinkTo('', { '.claude/mine.md': 'mine\n' });
  await push();
  expect(inOrigin()).toEqual({ ...SYNCED, '.claude/mine.md': 'mine' });
});

it('a push after .claude is a real folder again deletes and reverts nothing', async () => {
  await pull();
  linkTo('.claude');
  w.upstream({ [`${EXTRAS}/.claude/rules/a.md`]: 'theirs\n' });
  await push();
  await push();
  // An older copy, put back without one of its files.
  unlinkTo('.claude', { 'rules/a.md': 'a\n' });
  await push();
  expect(inOrigin()).toEqual({ ...SYNCED, '.claude/rules/a.md': 'theirs' });
});

it.each(['another machine', 'this one'])(
  'an old copy put back late does not replace a newer version from %s',
  async (from) => {
    await pull();
    linkTo('.claude');
    if (from === 'this one') applyFiles(own('.claude'), { 'b.md': 'new\n' });
    else w.upstream({ [`${EXTRAS}/.claude/b.md`]: 'new\n' });
    await push();
    unlinkTo('.claude', { 'rules/a.md': 'a\n' });
    await push();
    applyFiles(w.proj, { '.claude/b.md': 'b\n' });
    await push();
    expect(inOrigin()).toEqual({ ...SYNCED, '.claude/b.md': 'new' });
  },
);

describe('the project folder is a real one again, as a full copy', () => {
  beforeEach(async () => {
    linkTo();
    await pull();
    const copy = join(tmp, 'copy');
    cpSync(own(), copy, { recursive: true });
    rmSync(w.proj, { recursive: true });
    cpSync(copy, w.proj, { recursive: true });
  });

  it.each([{ theirs: 'theirs\n' }, { theirs: null }])(
    'push keeps what another machine did to an untouched file ($theirs)',
    async ({ theirs }) => {
      w.upstream({ [`${EXTRAS}/.claude/b.md`]: theirs });
      await push();
      expect(inOrigin()['.claude/b.md']).toBe(theirs?.trim());
    },
  );

  it('push sends an edit without blaming another machine', async () => {
    applyFiles(w.proj, { '.claude/b.md': 'edit\n' });
    const { replaced } = await pushState();
    expect(inOrigin()).toEqual({ ...SYNCED, '.claude/b.md': 'edit' });
    expect(replaced).toEqual([]);
  });

  it('a file deleted before the next push comes back, one deleted after it does not', async () => {
    applyFiles(w.proj, { '.claude/b.md': null });
    await push();
    expect(inOrigin()).toEqual(SYNCED);
    await pull();
    applyFiles(w.proj, { '.claude/b.md': null });
    await push();
    expect(Object.keys(inOrigin())).not.toContain('.claude/b.md');
  });

  it('push says that it keeps the files when none is left here', async () => {
    rmSync(mine('.claude'), { recursive: true });
    mkdirSync(mine('.claude'));
    const { emptied } = await pushState();
    expect(emptied).toMatchObject([{ count: 2 }]);
    expect(inOrigin()).toEqual(SYNCED);
  });
});

it.each([false, true])(
  'push keeps a missing file of a skill it otherwise replaces (pushed before: %s)',
  async (isPushed) => {
    const skill = `${EXTRAS}/.claude/skills/s`;
    const files = { 'SKILL.md': 's\n', 'x.md': 'x\n', 'y.md': 'y\n' };
    w.upstream(Object.fromEntries(Object.entries(files).map(([rel, s]) => [`${skill}/${rel}`, s])));
    linkTo();
    await pull();
    unlinkTo('', { '.claude/skills/s/SKILL.md': 'edit\n', '.claude/skills/s/x.md': 'x\n' });
    if (isPushed) await push();
    w.upstream({ [`${skill}/x.md`]: null });
    applyFiles(w.proj, { '.claude/skills/s/SKILL.md': 'edit 2\n' });
    await push();
    expect(inOrigin()).toMatchObject({
      '.claude/skills/s/SKILL.md': 'edit 2',
      '.claude/skills/s/y.md': 'y',
    });
  },
);

/** Make the disk give one folder for `mine(rel)` and `own(rel)` with no link, as a bind mount does. */
function mount(rel: string): void {
  const alias = asOneFolder(mine(rel), own(rel));
  vi.doMock('node:fs', async (importOriginal: <T>() => Promise<T>) => {
    const { realpathSync } = await importOriginal<typeof nodeFs>();
    return { ...(await alias(importOriginal)), realpathSync };
  });
  vi.resetModules();
}

it.each(['', '.claude'])('a mounted synced folder is left alone (%j)', async (rel) => {
  await pull();
  mount(rel);
  applyFiles(own('.claude'), { 'b.md': 'edit\n' });
  await push();
  await pull();
  const sent = { ...SYNCED, '.claude/b.md': 'edit' };
  expect(inOrigin()).toEqual(sent);
  vi.doUnmock('node:fs');
  vi.resetModules();
  unlinkTo('', { '.claude/mine.md': 'mine\n' });
  await push();
  expect(inOrigin()).toEqual({ ...sent, '.claude/mine.md': 'mine' });
});

it.each(['link', 'path'])('stops when another project leads there too, by its %s', async (kind) => {
  linkTo();
  const alias = join(tmp, 'alias');
  symlinkSync(own(), alias, 'junction');
  const q = kind === 'link' ? alias : own();
  const map = {
    projects: { p: { 'test-host': w.proj }, q: { 'test-host': q } },
    extras: { p: ['.claude'], q: ['.claude'] },
  };
  w.upstream({
    'path-map.json': JSON.stringify(map),
    'shared/extras/q/.claude/b.md': 'other\n',
  });
  w.rebase();
  applyFiles(w.proj, { '.claude/b.md': 'edit\n' });
  const { divergenceCheckExtras, remapExtrasPush } = await import('./extras.ts');
  const text = `the projects p and q both lead to ${own()}`;
  // The first step of a pull that looks at project folders.
  expect(() => divergenceCheckExtras('ts')).toThrow(text);
  expect(() => remapExtrasPush('ts')).toThrow(text);
  expect(readFileSync(own('.claude/b.md'), 'utf8')).toBe('edit\n');
  expect(readFileSync(join(w.repo, 'shared/extras/q/.claude/b.md'), 'utf8')).toBe('other\n');
});

it('push stops when the synced folder is a link to the project', async () => {
  await pull();
  rmSync(own(), { recursive: true });
  symlinkSync(w.proj, own(), 'junction');
  const { remapExtrasPush } = await import('./extras.ts');
  expect(() => remapExtrasPush('ts')).toThrow(`${own()} is a link or a file, not a real folder`);
});

describe('.planning is a link to its synced copy', () => {
  beforeEach(() => linkTo('.planning'));

  it('push sends an edit and pull keeps the next one', async () => {
    applyFiles(own('.planning'), { 'plan/a.md': 'edit\n' });
    expect(await push()).toContain('p/.planning');
    expect(inOrigin()).toMatchObject({ '.planning/plan/a.md': 'edit', '.planning/b.md': 'b' });
    applyFiles(own('.planning'), { 'plan/a.md': 'more\n' });
    w.upstream({ [`${EXTRAS}/.planning/b.md`]: 'theirs\n' });
    expect(await pull()).toContain('p/.planning');
    await push();
    expect(inOrigin()).toMatchObject({ '.planning/plan/a.md': 'more', '.planning/b.md': 'theirs' });
    expect(lstatSync(mine('.planning')).isSymbolicLink()).toBe(true);
  });

  it.skipIf(isWin)('push and pull keep the links in it', async () => {
    symlinkSync('b.md', own('.planning/latest.md'));
    await push();
    await pull();
    expect(readlinkSync(own('.planning/latest.md'))).toBe('b.md');
  });
});

describe('a link in .planning to its own synced copy', () => {
  it('push leaves the copy as it is and sends the rest', async () => {
    await pull();
    linkTo('.planning/plan');
    applyFiles(own('.planning'), { 'plan/a.md': 'edit\n' });
    applyFiles(mine('.planning'), { 'b.md': 'mine\n' });
    await push();
    expect(inOrigin()).toMatchObject({ '.planning/plan/a.md': 'edit', '.planning/b.md': 'mine' });
    expect(lstatSync(own('.planning/plan')).isDirectory()).toBe(true);
  });

  it('push does not send the link after another machine deleted the copy', async () => {
    await pull();
    linkTo('.planning/plan');
    w.upstream({ [`${EXTRAS}/.planning/plan/a.md`]: null });
    await push();
    expect(Object.keys(inOrigin())).not.toContain('.planning/plan');
    expect(isThere(own('.planning/plan'))).toBe(false);
  });
});

it('a project without extras may lead to the synced folder of another', async () => {
  linkTo();
  const map = {
    projects: { p: { 'test-host': w.proj }, q: { 'test-host': own() } },
    extras: { p: ['.claude', '.planning'], q: [] },
  };
  w.upstream({ 'path-map.json': JSON.stringify(map) });
  applyFiles(w.proj, { '.claude/b.md': 'edit\n' });
  await push();
  expect(inOrigin()).toEqual({ ...SYNCED, '.claude/b.md': 'edit' });
});
