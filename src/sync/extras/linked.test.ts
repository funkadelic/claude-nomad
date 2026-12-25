// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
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
async function push(): Promise<string[]> {
  w.rebase();
  const { readSynced } = await import('../synced-state.ts');
  const synced = readSynced(w.repo);
  const { pushed } = (await import('./extras.ts')).remapExtrasPush(`push-${runs++}`, { synced });
  w.commit();
  g(['push', '-q'], w.repo);
  (await import('../synced-record.ts')).recordSynced(null, { synced });
  return pushed;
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

it('push and pull leave a .claude alone that the disk says is the synced folder', async () => {
  await pull();
  rmSync(mine('.claude'), { recursive: true });
  // As with a bind mount, no link is involved.
  vi.doMock('node:fs', asOneFolder(mine('.claude'), own('.claude')));
  vi.resetModules();
  applyFiles(own('.claude'), { 'b.md': 'edit\n' });
  await push();
  await pull();
  expect(inOrigin()).toEqual({ ...SYNCED, '.claude/b.md': 'edit' });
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
