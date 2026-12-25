// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';
import type * as syncedState from '../synced-state.ts';

const isWin = process.platform === 'win32';
const EXTRAS = 'shared/extras/p';
const PLAN = `${EXTRAS}/.planning/x.md`;
const DOC = `${EXTRAS}/CLAUDE.md`;

let tmp: string;
let w: SyncedWorld;
let runs = 0;

/** What a push from this machine names. `isRecorded` false: it stopped before it wrote the record. */
async function push(isRecorded = true, subject = 'chore: sync from test-host'): Promise<string[]> {
  w.rebase();
  const { readSynced } = await import('../synced-state.ts');
  const { remapExtrasPush } = await import('./extras.ts');
  const preview = readSynced(w.repo);
  remapExtrasPush('dry', { synced: preview, dryRun: true });
  const synced = readSynced(w.repo);
  remapExtrasPush(`push-${runs++}`, { synced });
  expect(preview.replaced).toEqual(synced.replaced);
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '--allow-empty', '-m', subject], w.repo);
  g(['push', '-q'], w.repo);
  if (isRecorded) (await import('../synced-record.ts')).recordSynced(null, { synced });
  return synced.replaced;
}

/** A pull of the extras. */
async function pull(): Promise<void> {
  w.rebase();
  const ts = `pull-${runs++}`;
  const synced = (await import('../synced-state.ts')).readForPull(w.repo);
  (await import('./extras.ts')).remapExtrasPull(ts, { synced });
  (await import('../synced-record.ts')).recordSynced(null, { ts, synced });
}

/** Path of this machine's record of synced files. */
const recordPath = async (): Promise<string> =>
  (await import('../../core/config.ts')).syncedRecordPath();

const here = (files: Record<string, string | null>): void => applyFiles(w.proj, files);
/** The same content for both files, here and from the other machine. */
const edit = (text: string): void => here({ '.planning/x.md': text, 'CLAUDE.md': text });
const theirs = (text: string): void => w.upstream({ [PLAN]: text, [DOC]: text });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-replaced-'));
  w = makeSyncedWorld(tmp);
  const map = {
    projects: { p: { 'test-host': w.proj } },
    extras: { p: ['.planning', 'CLAUDE.md', '.claude'] },
  };
  w.upstream({ 'path-map.json': JSON.stringify(map) });
  w.rebase();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('what push names of .planning and root files', () => {
  it('names nothing while only this machine changes them', async () => {
    for (const text of ['1\n', '2\n', '3\n']) {
      edit(text);
      expect(await push()).toEqual([]);
    }
  });

  it('names a version from another machine once, also when nothing changed here', async () => {
    edit('1\n');
    await push();
    theirs('2\n');
    expect(await push()).toEqual([PLAN, DOC]);
    expect(w.inOrigin(EXTRAS)).toEqual({ '.planning/x.md': '1', 'CLAUDE.md': '1' });
    edit('3\n');
    expect(await push()).toEqual([]);
  });

  it('names a version that a pull left aside, and not one it brought', async () => {
    theirs('1\n');
    await pull();
    edit('2\n');
    expect(await push()).toEqual([]);
    theirs('3\n');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await pull();
    expect(await push()).toEqual([PLAN, DOC]);
  });

  it('names nothing where one side has no file or both are the same', async () => {
    edit('1\n');
    here({ '.planning/gone.md': '1\n' });
    await push();
    w.upstream({ [PLAN]: null, [DOC]: '2\n', [`${EXTRAS}/.planning/gone.md`]: '2\n' });
    here({ '.planning/x.md': '3\n', '.planning/gone.md': null, 'CLAUDE.md': '2\n' });
    expect(await push()).toEqual([]);
    here({ 'CLAUDE.md': null });
    w.upstream({ [DOC]: '4\n' });
    expect(await push()).toEqual([]);
    expect(w.inOrigin(EXTRAS)).toEqual({
      '.planning/x.md': '3',
      '.planning/gone.md': '2',
      'CLAUDE.md': '4',
    });
  });

  it('names names that never sync in no case', async () => {
    w.upstream({ [`${EXTRAS}/.planning/.credentials.json`]: '1\n' });
    here({ '.planning/.credentials.json': '2\n' });
    expect(await push()).toEqual([]);
  });

  it('names another version without a record, but none this machine sent itself', async () => {
    edit('1\n');
    await push(false);
    edit('2\n');
    expect(await push(false)).toEqual([]);
    theirs('3\n');
    expect(await push(false)).toEqual([PLAN, DOC]);
    edit('4\n');
    expect(await push(false)).toEqual([]);
  });

  it.each(['möbius.local', 'a[b*c'])('knows its own pushes as host %s', async (host) => {
    vi.stubEnv('NOMAD_HOST', host);
    vi.resetModules();
    const map = {
      projects: { p: { [host]: w.proj } },
      extras: { p: ['CLAUDE.md'] },
    };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    here({ 'CLAUDE.md': '1\n' });
    await push(false, `chore: sync from ${host}`);
    here({ 'CLAUDE.md': '2\n' });
    expect(await push(false, `chore: sync from ${host}`)).toEqual([]);
    here({ 'CLAUDE.md': '3\n' });
    await push(false, `chore: sync from ${host.replace('.', '2.')}-x`);
    here({ 'CLAUDE.md': '4\n' });
    expect(await push(false, `chore: sync from ${host}`)).toEqual([DOC]);
  });

  it('reads a damaged record like a missing entry', async () => {
    edit('1\n');
    theirs('2\n');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await pull();
    here({ 'CLAUDE.md': '2\n' });
    await pull();
    const path = await recordPath();
    const record = JSON.parse(readFileSync(path, 'utf8')) as { files: Record<string, unknown> };
    const key = Object.keys(record.files).find((k) => k.startsWith(`${DOC}\0`))!;
    record.files[key] = { hash: 5 };
    writeFileSync(path, JSON.stringify(record));
    here({ 'CLAUDE.md': '3\n' });
    expect(await push()).toEqual([PLAN, DOC]);
  });

  it('names every file of a CLAUDE.md folder that a file replaces, and the other way round', async () => {
    w.upstream({ [`${DOC}/a.md`]: '1\n', [`${DOC}/b.md`]: '1\n' });
    here({ 'CLAUDE.md': 'x\n' });
    expect(await push()).toEqual([`${DOC}/a.md`, `${DOC}/b.md`]);
    w.upstream({ [DOC]: 'y\n' });
    here({ 'CLAUDE.md': null });
    here({ 'CLAUDE.md/c.md': 'z\n' });
    expect(await push()).toEqual([DOC]);
  });

  it('names a file or link upstream that the .planning folder replaces', async () => {
    w.upstream({ [`${EXTRAS}/.planning`]: 'x\n' });
    here({ '.planning/x.md': '1\n' });
    expect(await push()).toEqual([`${EXTRAS}/.planning`]);
  });

  // Links need extra rights on native Windows.
  it.skipIf(isWin)('names what a link replaces, and not what push does not send', async () => {
    edit('1\n');
    here({ '.planning/d/y.md': '1\n', '.planning/l.md': null });
    symlinkSync('x.md', join(w.proj, '.planning/l.md'));
    await push();
    theirs('2\n');
    w.upstream({ [`${EXTRAS}/.planning/d/y.md`]: '2\n' });
    w.upstreamEdit((clone) => {
      rmSync(join(clone, EXTRAS, '.planning/l.md'));
      symlinkSync('d/y.md', join(clone, EXTRAS, '.planning/l.md'));
    });
    here({ '.planning/x.md': null, '.planning/d': null, 'CLAUDE.md': null });
    mkdirSync(join(tmp, 'elsewhere'));
    applyFiles(join(tmp, 'elsewhere'), { 'y.md': '3\n' });
    symlinkSync(join(tmp, 'elsewhere'), join(w.proj, '.planning/d'));
    symlinkSync('l.md', join(w.proj, '.planning/x.md'));
    here({ 'other.md': '3\n' });
    symlinkSync('other.md', join(w.proj, 'CLAUDE.md'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await push()).toEqual([`${EXTRAS}/.planning/l.md`, DOC]);
    expect(w.inOrigin(EXTRAS)).toMatchObject({ '.planning/x.md': '2', '.planning/d/y.md': '2' });
  });

  it('keeps the rest of the record when a file cannot be compared', async () => {
    edit('1\n');
    await push();
    const path = await recordPath();
    const before = JSON.parse(readFileSync(path, 'utf8')) as { files: object };
    vi.resetModules();
    vi.doMock('../synced-state.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof syncedState>();
      const idsOnDisk = (...args: Parameters<typeof actual.idsOnDisk>): string[][] => {
        if (args[1].some(({ repoPath }) => repoPath === DOC)) throw new Error('unreadable');
        return actual.idsOnDisk(...args);
      };
      return { ...actual, idsOnDisk };
    });
    try {
      (await import('../synced-record.ts')).recordSynced(null);
    } finally {
      vi.doUnmock('../synced-state.ts');
    }
    const after = JSON.parse(readFileSync(path, 'utf8')) as { files: object };
    expect(after.files).toEqual(before.files);
  });
});
