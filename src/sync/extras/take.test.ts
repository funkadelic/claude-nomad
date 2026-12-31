// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../../core/utils.json.ts';
import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';
import type * as utilsFs from '../../core/utils.fs.ts';
import type { SyncedState } from '../synced-state.ts';

const isWin = process.platform === 'win32';
const EXTRAS = 'shared/extras/p';
const X = '.planning/x.md';
const BOTH = [X, 'CLAUDE.md'];
const RULES = '.planning/.gitignore';

let tmp: string;
let w: SyncedWorld;
let runs = 0;
let said: string[];

const here = (files: Record<string, string | null>): void => applyFiles(w.proj, files);
const theirs = (files: Record<string, string | null>): void =>
  w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${EXTRAS}/${f}`, c])));
const both = (text: string | null): Record<string, string | null> =>
  Object.fromEntries(BOTH.map((f) => [f, text]));
const at = (file: string): string => join(w.proj, file);
const read = (file: string): string | undefined =>
  existsSync(at(file)) ? readFileSync(at(file), 'utf8') : undefined;
const text = (from = 0): string => said.slice(from).join('\n');

/** Whether a pull has the flag, or is the one of a sync. */
type Flag = boolean | 'sync';

/** The state a pull works with. */
async function stateFor(flag: Flag): Promise<SyncedState> {
  const { readForPull } = await import('../synced-state.ts');
  return { ...readForPull(w.repo), takeSynced: flag === 'sync' ? undefined : flag };
}

/** Another machine puts a link in place of a file. */
const linkUpstream = (file: string, to: string): void =>
  w.upstreamEdit((clone) => {
    const path = join(clone, EXTRAS, file);
    rmSync(path, { force: true });
    symlinkSync(to, path);
  });

type Heads = { pre: string; post: string };

/** Fetch what is upstream, and return the commits before and after. */
function rebase(): Heads {
  const head = (): string => gitOut(['rev-parse', 'HEAD'], w.repo);
  const pre = head();
  w.rebase();
  return { pre, post: head() };
}

/** The dry run of a pull; returns what it says. */
async function preview(flag: Flag, heads: Heads): Promise<string> {
  const { divergenceCheckExtras } = await import('./extras.ts');
  const from = said.length;
  divergenceCheckExtras('dry', heads, true, await stateFor(flag));
  return text(from);
}

/** The local paths a run says it replaces, from its line and those below it. */
const named = (lines: string): string[] =>
  lines
    .split('\n')
    .filter((line) => /^\S+ {3}/.test(line))
    .map((line) => line.replace(/^\S+\s+/, ''))
    .sort((p, q) => p.localeCompare(q));

/** A pull of the extras; returns its backup folder and what it said. */
async function pull(flag: Flag = true, heads = rebase()): Promise<{ saved: string; out: string }> {
  const { divergenceCheckExtras, remapExtrasPull } = await import('./extras.ts');
  const { undoStoppedPush } = await import('./take.ts');
  const ts = `pull-${runs++}`;
  const from = said.length;
  const synced = await stateFor(flag);
  if (flag === true) undoStoppedPush(synced, ts);
  divergenceCheckExtras(ts, undefined, false, synced);
  remapExtrasPull(ts, { synced, prePostHeads: heads });
  (await import('../synced-record.ts')).recordSynced(null, { ts, synced });
  const backup = join(w.home, '.cache', 'claude-nomad', 'backup', ts);
  return { saved: join(backup, 'extras', encodePath(w.proj)), out: text(from) };
}

/** What a push from here would change in the sync repo, by git's status. */
async function wouldPush(): Promise<string> {
  const { readSynced } = await import('../synced-state.ts');
  const { remapExtrasPush } = await import('./extras.ts');
  remapExtrasPush(`push-${runs++}`, { synced: readSynced(w.repo) });
  g(['read-tree', 'HEAD'], w.repo);
  return gitOut(['status', '--porcelain', '-uall', '--', 'shared'], w.repo);
}

const forget = async (): Promise<void> =>
  rmSync((await import('../../core/config.ts')).syncedRecordPath(), { force: true });

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-take-'));
  w = makeSyncedWorld(tmp);
  const extras = { p: ['.planning', 'CLAUDE.md', '.claude'] };
  const map = { projects: { p: { 'test-host': w.proj } }, extras };
  w.upstream({ 'path-map.json': JSON.stringify(map) });
  said = [];
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: string) => void said.push(line));
  }
  theirs(both('1\n'));
  await pull();
});

afterEach(() => {
  vi.doUnmock('../../core/utils.fs.ts');
  vi.doUnmock('../synced-private.ts');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('a pull with --take-synced', () => {
  it.each([true, false])('takes edited and old files, with a record: %s', async (isRecorded) => {
    here({ ...both('mine\n'), '.planning/only-here.md': 'own\n' });
    theirs({ ...both('2\n'), '.planning/new.md': 'new\n' });
    if (!isRecorded) await forget();
    const heads = rebase();
    const dry = await preview(true, heads);
    expect(dry).toContain('would replace 1 file with the synced version, after saving a copy');
    expect(BOTH.map(read)).toEqual(['mine\n', 'mine\n']);
    const { saved, out } = await pull(true, heads);
    expect(named(out)).toEqual(BOTH.map(at).sort((p, q) => p.localeCompare(q)));
    expect(named(dry)).toEqual(named(out));
    expect(out).toContain(`replaced 1 file with the synced version. Copies of yours are in `);
    expect(out).not.toContain('nomad push');
    expect(dry + out).not.toContain('will keep your local copy');
    expect([...BOTH, '.planning/new.md', '.planning/only-here.md'].map(read)).toEqual([
      '2\n',
      '2\n',
      'new\n',
      'own\n',
    ]);
    expect(BOTH.map((f) => readFileSync(join(saved, f), 'utf8'))).toEqual(['mine\n', 'mine\n']);
    expect(await wouldPush()).toBe(`?? ${EXTRAS}/.planning/only-here.md`);
    expect((await pull(false)).out).toBe('');
    // The record is right, so the next version comes without the flag.
    theirs(both('3\n'));
    await pull(false);
    expect(BOTH.map(read)).toEqual(['3\n', '3\n']);
  });

  it('tells files nobody edited here from the others', async () => {
    here({ 'CLAUDE.md': 'mine\n' });
    theirs(both('2\n'));
    const heads = rebase();
    const dry = await preview(true, heads);
    const { out } = await pull(true, heads);
    expect(dry).toContain('would update 1 file another machine changed and you did not edit');
    expect(out).toContain('updated 1 file another machine changed and you did not edit');
    expect(out).not.toContain('changed here during the pull');
    expect([dry, out].map(named)).toEqual([[at('CLAUDE.md')], [at('CLAUDE.md')]]);
  });

  it('counts what it replaces', async () => {
    here(both('mine\n'));
    theirs(both('2\n'));
    rebase();
    const { divergenceCheckExtras } = await import('./extras.ts');
    const counts = divergenceCheckExtras('dry', undefined, true, await stateFor(true));
    expect(counts).toEqual({ keptLocal: 0, replaced: 2 });
  });

  it('takes an earlier version that is in the sync repo again', async () => {
    theirs(both('2\n'));
    await pull();
    theirs(both('1\n'));
    const { out } = await pull();
    expect(out).not.toContain('went back');
    expect(BOTH.map(read)).toEqual(['1\n', '1\n']);
  });

  it.skipIf(isWin)('takes a changed exec bit', async () => {
    chmodSync(at(X), 0o755);
    await forget();
    await pull();
    expect(statSync(at(X)).mode & 0o111).toBe(0);
    expect(await wouldPush()).toBe('');
  });

  it('takes the upstream version although a stopped push left its own in the sync repo', async () => {
    theirs(both('2\n'));
    here(both('mine\n'));
    await forget();
    const heads = rebase();
    for (const f of BOTH) writeFileSync(join(w.repo, EXTRAS, f), 'left\n');
    const { saved, out } = await pull(true, heads);
    expect(out).toContain(
      `back in the sync repo folder, where a stopped push or an edit left another: ${EXTRAS}/${X}`,
    );
    expect(BOTH.map(read)).toEqual(['2\n', '2\n']);
    const copies = join(saved, '..', '..', 'repo', EXTRAS);
    expect(BOTH.map((f) => readFileSync(join(copies, f), 'utf8'))).toEqual(['left\n', 'left\n']);
    expect(await wouldPush()).toBe('');
  });

  it('brings the synced version of files that are missing here after a stopped push', async () => {
    theirs(both('2\n'));
    here(both(null));
    await forget();
    const heads = rebase();
    for (const f of BOTH) writeFileSync(join(w.repo, EXTRAS, f), 'left\n');
    await pull(true, heads);
    expect(BOTH.map(read)).toEqual(['2\n', '2\n']);
  });

  it('leaves .claude as a stopped push left it in the sync repo', async () => {
    theirs({ '.claude/a.md': '1\n' });
    await pull();
    const copy = join(w.repo, EXTRAS, '.claude', 'a.md');
    writeFileSync(copy, 'left\n');
    const { undoStoppedPush } = await import('./take.ts');
    undoStoppedPush(await stateFor(true), 'none');
    expect(readFileSync(copy, 'utf8')).toBe('left\n');
  });

  it.skipIf(isWin)('keeps edits in a project folder that is its own synced copy', async () => {
    rmSync(w.proj, { recursive: true });
    symlinkSync(join(w.repo, EXTRAS), w.proj);
    here(both('mine\n'));
    await pull();
    expect(BOTH.map(read)).toEqual(['mine\n', 'mine\n']);
  });

  it('puts a synced folder back where the sync repo folder has a file in its place', async () => {
    here({ '.planning/d': 'mine\n' });
    theirs({ '.planning/d/x.md': 'x\n' });
    const heads = rebase();
    const own = join(w.repo, EXTRAS, '.planning', 'd');
    rmSync(own, { recursive: true });
    writeFileSync(own, 'by hand\n');
    const { saved } = await pull(true, heads);
    expect(read('.planning/d/x.md')).toBe('x\n');
    const copy = join(saved, '..', '..', 'repo', EXTRAS, '.planning', 'd');
    expect(readFileSync(copy, 'utf8')).toBe('by hand\n');
  });

  it('replaces nothing when the copy cannot be saved', async () => {
    here(both('mine\n'));
    theirs(both('2\n'));
    vi.resetModules();
    vi.doMock('../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFs>();
      const backupExtrasWrite = (path: string, ts: string, root: string): void => {
        if (path === at(X)) throw new Error('disk full');
        actual.backupExtrasWrite(path, ts, root);
      };
      return { ...actual, backupExtrasWrite };
    });
    const { out } = await pull();
    expect(out).toContain('could not update 1 file');
    expect(out).toContain('then run `nomad pull --take-synced` again');
    expect(BOTH.map(read)).toEqual(['mine\n', '2\n']);
  });

  it('keeps an edit made while it works', async () => {
    here(both('mine\n'));
    theirs(both('2\n'));
    vi.resetModules();
    vi.doMock('../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFs>();
      const backupExtrasWrite = (path: string, ts: string, root: string): void => {
        actual.backupExtrasWrite(path, ts, root);
        if (path === at(X)) here({ [X]: 'just now\n' });
      };
      return { ...actual, backupExtrasWrite };
    });
    expect((await pull()).out).toContain('kept 1 file that changed here during the pull');
    expect(read(X)).toBe('just now\n');
  });

  it('takes a file that a stopped pull left cut off', async () => {
    theirs({ [X]: 'long text\n' });
    const heads = rebase();
    const { startPlanning } = await import('../synced-unfinished.ts');
    const { planningRoot } = await import('./core.ts');
    startPlanning(planningRoot('p', w.proj), await stateFor(true));
    here({ [X]: 'long' });
    const { out } = await pull(true, heads);
    expect(named(out)).toEqual([at(X)]);
    expect(out).not.toContain('changed here during the pull');
    expect(read(X)).toBe('long text\n');
  });

  it('does not bring back a root file that is deleted while it works', async () => {
    here(both('mine\n'));
    theirs(both('2\n'));
    vi.resetModules();
    vi.doMock('../../core/utils.fs.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof utilsFs>();
      let saves = 0;
      const backupExtrasWrite = (path: string, ts: string, root: string): void => {
        actual.backupExtrasWrite(path, ts, root);
        // The first is before the step, the second just before the file is replaced.
        if (path === at('CLAUDE.md') && ++saves === 2) here({ 'CLAUDE.md': null });
      };
      return { ...actual, backupExtrasWrite };
    });
    await pull();
    expect(BOTH.map(read)).toEqual(['2\n', undefined]);
  });

  it('names files another machine deleted, which stay', async () => {
    here({ '.planning/y.md': 'y\n', 'CLAUDE.md': 'mine\n' });
    theirs({ '.planning/z.md': 'z\n' });
    await pull();
    await forget();
    here({ '.planning/z.md': 'mine\n', [RULES]: 'hidden.md\n', '.planning/hidden.md': 'h\n' });
    theirs({ '.planning/hidden.md': 'h\n' });
    theirs({ '.planning/hidden.md': null, '.planning/z.md': null, 'CLAUDE.md': null });
    const heads = rebase();
    // As in a pull after the one that brought the deletion.
    const now = { pre: heads.post, post: heads.post };
    const dry = await preview(true, now);
    const { out } = await pull(true, now);
    for (const line of [dry, out]) {
      expect(line.split('no longer in the sync repo')).toHaveLength(2);
      expect(line).toContain('2 files here are no longer in the sync repo');
      expect(line).toContain(at('.planning/z.md'));
      expect(line).toContain(at('CLAUDE.md'));
      expect(line).not.toContain(at('.planning/y.md'));
      expect(line).not.toContain(at('.planning/hidden.md'));
    }
    expect(read('.planning/z.md')).toBe('mine\n');
    expect((await pull(false)).out).not.toContain('no longer in the sync repo');
    here({ 'CLAUDE.md': null });
    expect((await pull()).out).toContain('1 file here is no longer in the sync repo');
  });

  it('says in a dry run that a file stays, as the pull after it no longer sees the deletion', async () => {
    theirs({ [X]: null });
    await forget();
    const heads = rebase();
    const dry = await preview(true, heads);
    const { out } = await pull(true, { pre: heads.post, post: heads.post });
    for (const line of [dry, out]) {
      expect(line).toContain('1 file here is no longer in the sync repo');
      expect(line).not.toContain('did not edit');
    }
    expect(read(X)).toBe('1\n');
  });

  it('leaves .claude to the pull', async () => {
    theirs({ '.claude/a.md': '1\n' });
    await pull();
    here({ '.claude/a.md': 'mine\n' });
    const { out } = await pull();
    expect(out).toContain('will replace your local copy with the synced one');
    expect(named(out)).toEqual(['a.md']);
    // The pull removes it, so it is not one that stays.
    theirs({ '.claude/a.md': null, '.claude/b.md': 'b\n' });
    expect(await preview(true, rebase())).not.toContain('no longer in the sync repo');
  });

  it('leaves alone what is in place of .claude', async () => {
    here({ '.claude': 'mine\n' });
    theirs({ '.claude': 'a file\n' });
    rebase();
    const { takeable } = await import('./take.ts');
    const target = { logical: 'p', localRoot: w.proj, dirname: '.claude' };
    expect(takeable(await stateFor(true), target, []).files).toEqual([]);
  });

  it('does nothing without a path map', async () => {
    const synced = await stateFor(true);
    rmSync(join(w.repo, 'path-map.json'));
    const { undoStoppedPush } = await import('./take.ts');
    undoStoppedPush(synced, 'none');
    expect(said.join('\n')).not.toContain('replaced');
  });
});

describe('private files with --take-synced', () => {
  it('stay when an incoming file has the same name', async () => {
    here({ [RULES]: 'secret*\n', '.planning/secret.md': 'private\n', [X]: 'mine\n' });
    theirs({ '.planning/secret.md': 'shared\n', [X]: '2\n' });
    await forget();
    const heads = rebase();
    expect(await preview(true, heads)).toContain('would not change 1 file in .planning');
    const { out } = await pull(true, heads);
    expect(out).toContain(`did not change 1 file in .planning: ${at('.planning/secret.md')}`);
    expect(out).not.toContain('will keep your local copy');
    expect(['.planning/secret.md', X].map(read)).toEqual(['private\n', '2\n']);
  });

  it('keep the .gitignore that hides them', async () => {
    here({ [RULES]: 'secret*\n', '.planning/secret.md': 'private\n' });
    theirs({ [RULES]: 'other\n' });
    const { out } = await pull();
    expect(out).toContain(`did not change 1 file in .planning: ${at(RULES)}`);
    expect(read(RULES)).toBe('secret*\n');
    expect(await wouldPush()).not.toContain('secret.md');
  });

  it('do not keep a .gitignore whose new version hides them too', async () => {
    here({ [RULES]: 'secret*\n', '.planning/secret.md': 'private\n' });
    theirs({ [RULES]: 'secret*\nother\n' });
    await pull();
    expect(read(RULES)).toBe('secret*\nother\n');
    expect(await wouldPush()).toBe('');
  });

  it('keep every .gitignore while more than one changes', async () => {
    const inner = '.planning/d/.gitignore';
    here({ [RULES]: 'secret*\n', [inner]: 'a\n', '.planning/d/secret.md': 'private\n' });
    theirs({ [RULES]: 'other\n', [inner]: 'secret*\n' });
    const { out } = await pull();
    expect(out).toContain('did not change 2 files in .planning');
    expect([RULES, inner].map(read)).toEqual(['secret*\n', 'a\n']);
  });

  it('do not matter when there are none, and every .gitignore is taken', async () => {
    const inner = '.planning/d/.gitignore';
    here({ [RULES]: 'secret*\n', [inner]: 'a\n' });
    theirs({ [RULES]: 'other\n', [inner]: 'secret*\n' });
    await pull();
    expect([RULES, inner].map(read)).toEqual(['other\n', 'secret*\n']);
  });

  it.each(['synced', 'edited here'])(
    'keep both rules when one is deleted and one %s',
    async (how) => {
      const inner = '.planning/d/.gitignore';
      theirs({ [RULES]: how === 'synced' ? 'secret*\n' : 'old\n', [inner]: 'secret*\n' });
      await pull();
      here({ [RULES]: 'secret*\n', '.planning/d/secret.md': 'private\n' });
      theirs({ [RULES]: 'other\n', [inner]: null });
      const heads = rebase();
      const dry = await preview(true, heads);
      const { out } = await pull(true, heads);
      expect([dry, out].map((line) => line.includes('not change 2 files in .planning'))).toEqual([
        true,
        true,
      ]);
      expect(dry + out).not.toContain('no longer in the sync repo');
      expect([RULES, inner].map(read)).toEqual(['secret*\n', 'secret*\n']);
    },
  );

  it('keep the only rule, also when another machine deletes all of .planning', async () => {
    theirs({ [RULES]: 'secret*\n' });
    await pull();
    here({ '.planning/secret.md': 'private\n' });
    theirs({ [X]: null, [RULES]: null });
    const { out } = await pull();
    expect(out).toContain(`did not change 1 file in .planning: ${at(RULES)}`);
    expect([RULES, '.planning/secret.md', X].map(read)).toEqual([
      'secret*\n',
      'private\n',
      undefined,
    ]);
  });

  it('do not keep a deleted rule that hides nothing here', async () => {
    theirs({ [RULES]: 'secret*\n' });
    await pull();
    theirs({ [RULES]: null });
    expect((await pull()).out).toContain('removed 1 file');
    expect(read(RULES)).toBeUndefined();
  });

  it('are named as updated when every pull updates them', async () => {
    here({ [RULES]: 'x.md\n' });
    theirs({ [X]: '2\n' });
    const heads = rebase();
    const dry = await preview(true, heads);
    const { out } = await pull(true, heads);
    expect([dry, out].map((line) => line.includes('d not change'))).toEqual([false, false]);
    expect(out).toContain('updated 1 file another machine changed');
    expect(read(X)).toBe('2\n');
  });

  it('stay without a record, although their text was synced once', async () => {
    here({ [RULES]: 'x.md\n' });
    theirs({ [X]: '2\n' });
    await forget();
    const { out } = await pull();
    expect(out).toContain(`did not change 1 file in .planning: ${at(X)}`);
    expect(read(X)).toBe('1\n');
  });

  it('are named as replaced, with a copy, when they were synced and are a folder now', async () => {
    here({ [RULES]: 'x.md\n' });
    theirs({ [X]: null });
    theirs({ [`${X}/y.md`]: 'y\n' });
    await forget();
    const heads = rebase();
    const now = { pre: heads.post, post: heads.post };
    const dry = await preview(true, now);
    const { saved, out } = await pull(true, now);
    expect([dry, out].map(named)).toEqual([[at(X)], [at(X)]]);
    expect(out).not.toContain('did not change');
    expect(read(`${X}/y.md`)).toBe('y\n');
    expect(readFileSync(join(saved, X), 'utf8')).toBe('1\n');
  });

  it('stay, with one message, when they were never synced and are a folder there', async () => {
    here({ [RULES]: 'x.md\n', [X]: 'private\n' });
    theirs({ [X]: null });
    theirs({ [`${X}/y.md`]: 'y\n' });
    const { out } = await pull();
    expect(out).toContain(`did not change 1 file in .planning: ${at(X)}`);
    expect(out).not.toContain('kept ');
    expect(read(X)).toBe('private\n');
  });

  it('are named as replaced when an earlier pull left them cut off', async () => {
    here({ [RULES]: 'x.md\n' });
    theirs({ [X]: 'long text\n' });
    const heads = rebase();
    const { startPlanning } = await import('../synced-unfinished.ts');
    const { planningRoot } = await import('./core.ts');
    startPlanning(planningRoot('p', w.proj), await stateFor(true));
    here({ [X]: 'long' });
    const { out } = await pull(true, heads);
    expect(named(out)).toEqual([at(X)]);
    expect(out).not.toContain('did not change');
    expect(read(X)).toBe('long text\n');
  });

  it('are named as replaced when the disk has the name in another case', async () => {
    here({ [X]: null, '.planning/X.md': 'private\n', [RULES]: 'X.md\n' });
    // Two files on a disk that tells the names apart.
    const isOne = existsSync(at(X));
    const { saved, out } = await pull();
    expect(named(out)).toEqual(isOne ? [at(X)] : []);
    expect(out).not.toContain('did not change');
    expect(read(X)).toBe('1\n');
    if (isOne) expect(readFileSync(join(saved, '.planning/X.md'), 'utf8')).toBe('private\n');
  });

  it('keep a rules file whose name has another case', async () => {
    here({ '.planning/.GITIGNORE': 'own.md\n', '.planning/own.md': 'private\n' });
    const isOne = existsSync(at(RULES));
    theirs({ [RULES]: 'other\n' });
    const { out } = await pull();
    expect(read(RULES)).toBe(isOne ? 'own.md\n' : 'other\n');
    expect(out.includes('did not change')).toBe(isOne);
  });

  it('stop the pull before it replaces anything when git cannot tell which they are', async () => {
    here(both('mine\n'));
    theirs(both('2\n'));
    vi.resetModules();
    vi.doMock('../synced-private.ts', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      planKept: () => ({ files: new Set(), ignores: new Map(), isSure: false }),
    }));
    await expect(pull()).rejects.toThrow('nothing in it was replaced');
    expect(BOTH.map(read)).toEqual(['mine\n', 'mine\n']);
  });
});

describe('links and folders with --take-synced', () => {
  it('put a folder in place of a file, after a copy', async () => {
    here({ '.planning/d': 'mine\n' });
    theirs({ '.planning/d/x.md': 'x\n' });
    const heads = rebase();
    const dry = await preview(true, heads);
    expect(dry).not.toContain('no longer in the sync repo');
    const { saved, out } = await pull(true, heads);
    expect(named(out)).toEqual([at('.planning/d')]);
    expect(named(dry)).toEqual(named(out));
    expect(read('.planning/d/x.md')).toBe('x\n');
    expect(readFileSync(join(saved, '.planning', 'd'), 'utf8')).toBe('mine\n');
  });

  it.skipIf(isWin)('put a synced link in place of a file in .planning', async () => {
    here({ [X]: 'mine\n' });
    linkUpstream(X, 'y.md');
    const { saved, out } = await pull();
    expect(named(out)).toEqual([at(X)]);
    expect(readlinkSync(at(X))).toBe('y.md');
    expect(readFileSync(join(saved, X), 'utf8')).toBe('mine\n');
    expect(await wouldPush()).toBe('');
  });

  it.skipIf(isWin)('name and replace a link in .planning, private or not', async () => {
    here({ [X]: null, [RULES]: 'x.md\n' });
    symlinkSync('mine.md', at(X));
    linkUpstream('.planning/l.md', 'theirs.md');
    symlinkSync('mine.md', at('.planning/l.md'));
    const heads = rebase();
    const dry = await preview(true, heads);
    const { saved, out } = await pull(true, heads);
    expect(named(out)).toEqual([at('.planning/l.md'), at(X)]);
    expect(named(dry)).toEqual(named(out));
    expect(readlinkSync(at('.planning/l.md'))).toBe('theirs.md');
    expect(read(X)).toBe('1\n');
    expect(readlinkSync(join(saved, X))).toBe('mine.md');
  });

  it('do not stop a dry run when .planning is a file', async () => {
    here({ '.planning': null, 'CLAUDE.md': 'mine\n' });
    here({ '.planning': 'a file\n' });
    expect(named(await preview(true, rebase()))).toEqual([at('CLAUDE.md')]);
  });

  it('name a folder that is in place of a root file', async () => {
    here({ 'CLAUDE.md': null });
    here({ 'CLAUDE.md/x.md': 'mine\n' });
    const { out } = await pull();
    expect(out).toContain(`did not change 1 file: ${at('CLAUDE.md')}. `);
    expect(read('CLAUDE.md/x.md')).toBe('mine\n');
    theirs({ 'CLAUDE.md': null });
    expect((await pull()).out).not.toContain('did not change');
  });

  it.skipIf(isWin)('keep a root file that is a link in the sync repo', async () => {
    here({ 'CLAUDE.md': 'mine\n' });
    linkUpstream('CLAUDE.md', 'AGENTS.md');
    const { out } = await pull();
    expect(out).toContain(
      `did not change 1 file: ${at('CLAUDE.md')}. The synced version is a link`,
    );
    expect(read('CLAUDE.md')).toBe('mine\n');
  });

  it.skipIf(isWin)('keep a file when the sync repo has the link only as a text file', async () => {
    here({ [X]: 'mine\n' });
    linkUpstream(X, 'y.md');
    g(['config', 'core.symlinks', 'false'], w.repo);
    const { out } = await pull();
    expect(out).toContain(`did not change 1 file: ${at(X)}. The synced version is a link`);
    expect(out).not.toContain('will keep your local copy');
    expect(read(X)).toBe('mine\n');
  });

  it.skipIf(isWin)('do not name a root file that is a link to its own synced copy', async () => {
    here({ 'CLAUDE.md': null });
    symlinkSync(join(w.repo, EXTRAS, 'CLAUDE.md'), at('CLAUDE.md'));
    expect((await pull()).out).not.toContain('replaced');
    expect(lstatSync(at('CLAUDE.md')).isFile()).toBe(true);
  });

  it.skipIf(isWin)('leave a root file that is a broken link to the pull', async () => {
    here({ 'CLAUDE.md': null });
    symlinkSync('nowhere', at('CLAUDE.md'));
    const { out } = await pull();
    expect(out).not.toContain('replaced');
    expect(read('CLAUDE.md')).toBe('1\n');
  });

  it.skipIf(isWin)('replace a root file that is a link, and not the file it leads to', async () => {
    here({ 'CLAUDE.md': null, 'AGENTS.md': 'mine\n' });
    symlinkSync('AGENTS.md', at('CLAUDE.md'));
    theirs({ 'CLAUDE.md': '2\n' });
    const { saved } = await pull();
    expect(lstatSync(at('CLAUDE.md')).isFile()).toBe(true);
    expect(statSync(at('CLAUDE.md')).mode & 0o111).toBe(0);
    expect(['CLAUDE.md', 'AGENTS.md'].map(read)).toEqual(['2\n', 'mine\n']);
    expect(readlinkSync(join(saved, 'CLAUDE.md'))).toBe('AGENTS.md');
  });

  it.skipIf(isWin)('write nothing through a link to a folder', async () => {
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'x.md'), 'outside\n');
    symlinkSync(outside, at('.planning/d'));
    theirs({ '.planning/d/x.md': 'x\n' });
    await pull();
    expect(readFileSync(join(outside, 'x.md'), 'utf8')).toBe('outside\n');
    expect(read('.planning/d/x.md')).toBe('x\n');
  });
});

describe('a pull without --take-synced', () => {
  const HINT = 'run `nomad pull --take-synced`';

  it('names the flag before a push for files without a record', async () => {
    here(both('old\n'));
    theirs(both('2\n'));
    await forget();
    const heads = rebase();
    const dry = await preview(false, heads);
    const { saved, out } = await pull(false, heads);
    for (const said of [dry, out]) {
      expect(said).toContain('1 file of project p differs from the synced version');
      expect(said).toContain('What you have here may simply be old');
      expect(said.indexOf(HINT)).toBeGreaterThan(0);
      expect(said.indexOf(HINT)).toBeLessThan(said.indexOf('run `nomad push`'));
      expect(said).not.toContain('push to reconcile');
    }
    expect(out).toContain(`a copy is in ${saved}/`);
    expect(dry).not.toContain('a copy is in');
    expect(BOTH.map(read)).toEqual(['old\n', 'old\n']);
    // The record now exists, but still has nothing about these files.
    expect((await pull(false)).out).toContain(HINT);
  });

  it('keeps its words for files with a record, and counts the two kinds apart', async () => {
    here({ ...both('mine\n'), '.planning/a.md': 'old\n', '.planning/b.md': 'old\n' });
    theirs({ ...both('2\n'), '.planning/a.md': 'a\n', '.planning/b.md': 'b\n' });
    const { out } = await pull(false);
    expect(out).toContain('2 files of project p differ from the synced version');
    expect(out).toContain('.planning/ in repo p differs from the synced copy in 1 file;');
    expect(out).toContain('will keep your local copy (push to reconcile;');
    expect(out).toContain('local file CLAUDE.md in repo p differs from the synced copy in 1 file;');
  });

  it('does not name the flag for a file that the flag would leave alone', async () => {
    here({ [RULES]: 'x.md\n', [X]: 'private\n', 'CLAUDE.md': 'old\n' });
    theirs(both('2\n'));
    await forget();
    const { out } = await pull(false);
    expect(out).toContain('1 file of project p differs from the synced version');
    expect(out).toContain('.planning/ in repo p differs from the synced copy in 1 file;');
  });

  it('names the flag for all files when git cannot tell which are private', async () => {
    here(both('old\n'));
    theirs(both('2\n'));
    await forget();
    vi.resetModules();
    vi.doMock('../synced-private.ts', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      planKept: () => ({ files: new Set(), ignores: new Map(), isSure: false }),
    }));
    expect((await pull(false)).out.split(HINT)).toHaveLength(3);
  });

  it('says nothing about the flag for .claude, or when the sync repo cannot be read', async () => {
    theirs({ '.claude/a.md': '1\n' });
    await pull(false);
    await forget();
    here({ '.claude/a.md': 'mine\n' });
    const { out } = await pull(false);
    expect(out).toContain('will replace your local copy with the synced one');
    expect(out).not.toContain(HINT);
    const { warnUnrecorded } = await import('./take-report.ts');
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    const synced = { ...(await stateFor(false)), commit: '' };
    expect(warnUnrecorded(target, ['new.md'], synced)).toEqual(['new.md']);
  });

  it('says nothing about the flag in a sync', async () => {
    here(both('old\n'));
    theirs(both('2\n'));
    await forget();
    const { out } = await pull('sync');
    expect(out).toContain('will keep your local copy (push to reconcile;');
    expect(out).not.toContain('--take-synced');
  });
});
