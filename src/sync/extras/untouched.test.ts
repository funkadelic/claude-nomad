// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  isThere,
  makeSyncedWorld,
  type SyncedWorld,
} from '../../test-support/synced.ts';
import { encodePath } from '../../core/utils.json.ts';
import type * as nodeFs from 'node:fs';
import type * as utilsFs from '../../core/utils.fs.ts';
import type { SyncedState } from '../synced-state.ts';

const isWin = process.platform === 'win32';
const EXTRAS = 'shared/extras/p';
const BOTH = ['.planning/x.md', 'CLAUDE.md'];
/** Name of a file a stopped pull leaves in `.planning`. */
const LEFTOVER = '.nomad-link.01234567-89ab-4cde-8f01-23456789abcd';

let tmp: string;
let w: SyncedWorld;
let runs = 0;
let said: string[];

const here = (files: Record<string, string | null>): void => applyFiles(w.proj, files);
const theirs = (files: Record<string, string | null>): void =>
  w.upstream(Object.fromEntries(Object.entries(files).map(([f, c]) => [`${EXTRAS}/${f}`, c])));
const both = (text: string): Record<string, string> =>
  Object.fromEntries(BOTH.map((f) => [f, text]));
const read = (file: string): string | undefined =>
  existsSync(join(w.proj, file)) ? readFileSync(join(w.proj, file), 'utf8') : undefined;
const readBoth = (): (string | undefined)[] => BOTH.map(read);
const inOrigin = (file: string): string | undefined => w.inOrigin(EXTRAS)[file];

/** A push from this machine, after a dry run that must say the same. */
async function push({ isRecorded = true } = {}): Promise<SyncedState> {
  w.rebase();
  const { readSynced } = await import('../synced-state.ts');
  const { remapExtrasPush } = await import('./extras.ts');
  const preview = readSynced(w.repo);
  remapExtrasPush('dry', { synced: preview, dryRun: true });
  const synced = readSynced(w.repo);
  remapExtrasPush(`push-${runs++}`, { synced });
  expect([preview.left, preview.replaced]).toEqual([synced.left, synced.replaced]);
  // Git then compares every file by content. By size and time it can miss an edit on native Windows.
  g(['read-tree', 'HEAD'], w.repo);
  g(['add', '-A'], w.repo);
  g(['commit', '-q', '--allow-empty', '-m', 'chore: sync from test-host'], w.repo);
  g(['push', '-q'], w.repo);
  if (isRecorded) (await import('../synced-record.ts')).recordSynced(null, { synced });
  return synced;
}

/** What a run says about files it changes here: verb, count and names, without the backup folder. */
const changes = (from: number): string[] =>
  said
    .slice(from)
    .filter((line) =>
      /(another machine changed|deleted from the sync repo) and you did not/.test(line),
    );

/** A pull of the extras, after a dry run that must name the same files. Returns its backup folder. */
async function pull(): Promise<string> {
  const head = (): string => gitOut(['rev-parse', 'HEAD'], w.repo);
  const pre = head();
  w.rebase();
  const prePostHeads = { pre, post: head() };
  const ts = `pull-${runs++}`;
  const { readForPull } = await import('../synced-state.ts');
  const { divergenceCheckExtras, remapExtrasPull } = await import('./extras.ts');
  const before = said.length;
  divergenceCheckExtras(ts, prePostHeads, true, readForPull(w.repo));
  const dry = changes(before);
  const synced = readForPull(w.repo);
  const middle = said.length;
  remapExtrasPull(ts, { synced, prePostHeads });
  const real = changes(middle).map((line) =>
    line
      .replace(/\. Copies are in .*/, '')
      .replace('updated', 'would update')
      .replace('removed', 'would remove'),
  );
  expect(real.sort()).toEqual(dry.sort());
  (await import('../synced-record.ts')).recordSynced(null, { ts, synced });
  return join(w.home, '.cache', 'claude-nomad', 'backup', ts, 'extras', encodePath(w.proj));
}

const recordPath = async (): Promise<string> =>
  (await import('../../core/config.ts')).syncedRecordPath();
/** Repo paths of the record's `.planning` and root files. */
const recorded = async (): Promise<string[]> => {
  const { files } = JSON.parse(readFileSync(await recordPath(), 'utf8')) as { files: object };
  const paths = Object.keys(files).map((key) => key.split('\0')[0]);
  return paths.filter((p) => p.startsWith(EXTRAS)).map((p) => p.slice(EXTRAS.length + 1));
};

/** Run `edit` when a pull saves the copy of the file `name`, as if the user saved it just then. */
function whileSaving(name: string, edit: () => void): void {
  vi.resetModules();
  vi.doMock('../../core/utils.fs.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof utilsFs>();
    const backupExtrasWrite = (...args: Parameters<typeof actual.backupExtrasWrite>): void => {
      actual.backupExtrasWrite(...args);
      if (args[0].endsWith(name)) edit();
    };
    return { ...actual, backupExtrasWrite };
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-untouched-'));
  w = makeSyncedWorld(tmp);
  const extras = { p: ['.planning', 'CLAUDE.md'] };
  const map = { projects: { p: { 'test-host': w.proj } }, extras };
  w.upstream({ 'path-map.json': JSON.stringify(map) });
  said = [];
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: string) => void said.push(line));
  }
});

afterEach(() => {
  vi.doUnmock('../../core/utils.fs.ts');
  vi.doUnmock('node:fs');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('a pull of files nobody edited here', () => {
  it('takes the newer version, saves the old one and names the file', async () => {
    here(both('1\n'));
    await push();
    theirs(both('2\n'));
    const saved = await pull();
    expect(readBoth()).toEqual(['2\n', '2\n']);
    expect(BOTH.map((f) => readFileSync(join(saved, f), 'utf8'))).toEqual(['1\n', '1\n']);
    expect(said.join('\n')).toContain(
      `updated 1 file another machine changed and you did not edit: ${join(w.proj, 'CLAUDE.md')}. Copies are in `,
    );
    theirs(both('3\n'));
    await pull();
    expect(readBoth()).toEqual(['3\n', '3\n']);
  });

  it('keeps an edit, and an older version the user put back after a pull', async () => {
    here(both('1\n'));
    await push();
    theirs(both('2\n'));
    here(both('edit\n'));
    await pull();
    expect(readBoth()).toEqual(['edit\n', 'edit\n']);
    await push();
    theirs(both('3\n'));
    await pull();
    here(both('edit\n'));
    await pull();
    expect(readBoth()).toEqual(['edit\n', 'edit\n']);
    await push();
    expect(BOTH.map(inOrigin)).toEqual(['edit', 'edit']);
  });

  it('keeps a file without a record, and one that is new on both machines', async () => {
    here(both('1\n'));
    await push();
    rmSync(await recordPath());
    theirs({ ...both('2\n'), '.planning/new.md': 'theirs\n' });
    here({ '.planning/new.md': 'mine\n' });
    await pull();
    expect([...readBoth(), read('.planning/new.md')]).toEqual(['1\n', '1\n', 'mine\n']);
  });

  it('keeps what the user went back to after a push that was not recorded', async () => {
    here(both('1\n'));
    await push();
    here(both('2\n'));
    await push({ isRecorded: false });
    theirs({ 'CLAUDE.md': '3\n' });
    here(both('1\n'));
    await pull();
    expect(readBoth()).toEqual(['1\n', '1\n']);
    await push();
    expect(BOTH.map(inOrigin)).toEqual(['1', '1']);
  });

  it('keeps an edit that another machine dropped from the history', async () => {
    here(both('1\n'));
    await push();
    here({ ...both('mine\n'), '.planning/n.md': 'mine\n' });
    await push();
    g(['fetch', '-q'], w.other);
    g(['reset', '-q', '--hard', 'origin/main~1'], w.other);
    g(['push', '-q', '-f'], w.other);
    g(['fetch', '-q'], w.repo);
    g(['reset', '-q', '--hard', 'origin/main'], w.repo);
    await pull();
    expect([...readBoth(), read('.planning/n.md')]).toEqual(['mine\n', 'mine\n', 'mine\n']);
    await push();
    expect([...BOTH, '.planning/n.md'].map(inOrigin)).toEqual(['mine', 'mine', 'mine']);
  });

  it('never takes a .gitignore, as it could send files that are private here', async () => {
    here({ '.planning/.gitignore': 'secret.md\n', '.planning/x.md': '1\n' });
    here({ '.planning/d/.GITIGNORE': '1\n' });
    await push();
    theirs({ '.planning/.gitignore': '\n', '.planning/d/.GITIGNORE': '2\n' });
    await pull();
    expect(read('.planning/.gitignore')).toBe('secret.md\n');
    expect(read('.planning/d/.GITIGNORE')).toBe('1\n');
    expect(await push()).toMatchObject({ left: 0 });
    expect(inOrigin('.planning/.gitignore')).toBe('secret.md');
  });

  it('compares as git does where git converts line endings', async () => {
    g(['config', 'core.autocrlf', 'true'], w.repo);
    here(both('1\r\n'));
    await push();
    expect(inOrigin('CLAUDE.md')).toBe('1');
    theirs(both('2\n'));
    await pull();
    expect(readBoth()).toEqual(['2\r\n', '2\r\n']);
  });

  // No exec bit on native Windows.
  it.skipIf(isWin)('keeps the mode here, with the exec bit another machine changed', async () => {
    const modes = (): string[] =>
      ['x', 'y', 'z'].map((n) =>
        (lstatSync(join(w.proj, `.planning/${n}.md`)).mode & 0o777).toString(8),
      );
    here({ '.planning/x.md': '1\n', '.planning/y.md': '1\n', '.planning/z.md': '1\n' });
    chmodSync(join(w.proj, '.planning/y.md'), 0o755);
    await push();
    chmodSync(join(w.proj, '.planning/x.md'), 0o600);
    chmodSync(join(w.proj, '.planning/z.md'), 0o700);
    w.upstreamEdit((clone) => {
      const at = (n: string): string => join(clone, EXTRAS, `.planning/${n}.md`);
      for (const n of ['x', 'y', 'z']) writeFileSync(at(n), '2\n');
      chmodSync(at('x'), 0o755);
      chmodSync(at('y'), 0o644);
    });
    await pull();
    expect(read('.planning/z.md')).toBe('2\n');
    expect(modes()).toEqual(['700', '644', '700']);
  });

  it.skipIf(isWin)('leaves links alone, and what is behind a linked folder', async () => {
    here({ ...both('1\n'), '.planning/d/y.md': '1\n', '.planning/l.md': '1\n' });
    await push();
    theirs({ '.planning/d/y.md': '2\n', '.planning/l.md': '2\n', 'CLAUDE.md': '2\n' });
    here({ '.planning/d': null, '.planning/l.md': null, 'CLAUDE.md': null, 'own.md': '1\n' });
    applyFiles(tmp, { 'elsewhere/y.md': '1\n' });
    symlinkSync('../own.md', join(w.proj, '.planning/l.md'));
    symlinkSync('own.md', join(w.proj, 'CLAUDE.md'));
    symlinkSync(join(tmp, 'elsewhere'), join(w.proj, '.planning/d'));
    await push();
    expect(readFileSync(join(tmp, 'elsewhere/y.md'), 'utf8')).toBe('1\n');
    expect(read('own.md')).toBe('1\n');
  });

  it.skipIf(isWin)('finds nothing in a folder that is a link', async () => {
    here({ '.planning/x.md': '1\n', '.planning/gone.md': '1\n' });
    await push();
    theirs({ '.planning/x.md': '2\n', '.planning/gone.md': null });
    w.rebase();
    const { readSynced } = await import('../synced-state.ts');
    const { untouchedFiles } = await import('./untouched.ts');
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    const found = (): string[] => untouchedFiles(readSynced(w.repo), target).map((p) => p.rel);
    expect(found()).toEqual(['x.md', 'gone.md']);
    here({ '.planning': null });
    applyFiles(tmp, { 'plans/x.md': '1\n', 'plans/gone.md': '1\n' });
    symlinkSync(join(tmp, 'plans'), join(w.proj, '.planning'));
    expect(found()).toEqual([]);
  });

  it.skipIf(isWin)('keeps a root file where the synced version is a link', async () => {
    here(both('1\n'));
    await push();
    w.upstreamEdit((clone) => {
      rmSync(join(clone, EXTRAS, 'CLAUDE.md'));
      symlinkSync('.planning/x.md', join(clone, EXTRAS, 'CLAUDE.md'));
    });
    theirs({ '.planning/x.md': '2\n' });
    await pull();
    expect(readBoth()).toEqual(['2\n', '1\n']);
    const { readSynced } = await import('../synced-state.ts');
    const synced = { ...readSynced(w.repo), isPulledFirst: true };
    (await import('./extras.ts')).remapExtrasPush('dry', { synced, dryRun: true });
    expect(synced.left).toBe(1);
    expect(await push()).toMatchObject({ left: 1, replaced: [] });
  });

  it('keeps a file where git can only write the synced link as text', async () => {
    here(both('1\n'));
    await push();
    g(['config', 'core.symlinks', 'false'], w.repo);
    g(['config', 'core.filemode', 'false'], w.repo);
    // As git stores a link, so that it also runs on native Windows.
    w.upstreamEdit((clone) => {
      writeFileSync(join(clone, 'target'), 'AGENTS.md');
      const blob = gitOut(['hash-object', '-w', 'target'], clone);
      rmSync(join(clone, 'target'));
      g(['config', 'core.symlinks', 'false'], clone);
      for (const f of BOTH) {
        writeFileSync(join(clone, EXTRAS, f), 'AGENTS.md');
        g(['update-index', '--cacheinfo', `120000,${blob},${EXTRAS}/${f}`], clone);
      }
    });
    await pull();
    expect(readFileSync(join(w.repo, EXTRAS, 'CLAUDE.md'), 'utf8')).toBe('AGENTS.md');
    expect(readBoth()).toEqual(['1\n', '1\n']);
    expect(await push()).toMatchObject({ left: 2, replaced: [] });
    expect(gitOut(['ls-tree', '-r', 'HEAD', '--', EXTRAS], w.repo).match(/^120000/gm)).toHaveLength(
      2,
    );
  });

  it('writes a root file once, so that no edit saved after it is lost', async () => {
    here(both('1\n'));
    await push();
    theirs(both('2\n'));
    w.rebase();
    vi.resetModules();
    const copy = vi.fn();
    vi.doMock('./core.ts', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      copyExtrasFileSkipDiverged: copy,
    }));
    try {
      const { readForPull } = await import('../synced-state.ts');
      (await import('./extras.ts')).remapExtrasPull('once', { synced: readForPull(w.repo) });
    } finally {
      vi.doUnmock('./core.ts');
    }
    expect(read('CLAUDE.md')).toBe('2\n');
    expect(copy).not.toHaveBeenCalled();
  });

  it('keeps an edit saved while the pull runs, and says so', async () => {
    here({ ...both('1\n'), '.planning/gone.md': '1\n', '.planning/z.md': '1\n' });
    await push();
    theirs({ ...both('2\n'), '.planning/gone.md': null, '.planning/z.md': '2\n' });
    w.rebase();
    let isFirst = true;
    whileSaving('.md', () => {
      if (isFirst) here({ '.planning/x.md': 'saved\n', '.planning/gone.md': 'saved\n' });
      if (isFirst) here({ '.planning/z.md': null, 'CLAUDE.md': 'saved\n' });
      isFirst = false;
    });
    const { readForPull } = await import('../synced-state.ts');
    const synced = readForPull(w.repo);
    // As found just before the user saved.
    const { applyUntouched, untouchedFiles } = await import('./untouched.ts');
    for (const dirname of ['.planning', 'CLAUDE.md']) {
      const target = { logical: 'p', localRoot: w.proj, dirname };
      const files = untouchedFiles(synced, target);
      if (dirname === 'CLAUDE.md') expect(files).toEqual([]);
      else expect(files.map((p) => p.rel).sort()).toEqual(['gone.md', 'x.md', 'z.md']);
      applyUntouched(synced, target, files, 'late');
    }
    expect([...readBoth(), read('.planning/gone.md')]).toEqual(['saved\n', 'saved\n', 'saved\n']);
    expect(readdirSync(join(w.proj, '.planning')).sort()).toEqual(['gone.md', 'x.md']);
    const warning = said.find((line) => line.includes('kept 2 files that changed here'))!;
    for (const name of ['x.md', 'gone.md'])
      expect(warning).toContain(join(w.proj, '.planning', name));
  });
});

describe('a push of files nobody edited here', () => {
  it('leaves the newer version alone, with no pull before it', async () => {
    here({ ...both('1\n'), '.planning/d/y.md': '1\n' });
    await push();
    theirs({ ...both('2\n'), '.planning/d/y.md': '2\n' });
    here({ '.planning/new.md': 'n\n' });
    expect(await push()).toMatchObject({ left: 3, replaced: [] });
    expect(w.inOrigin(EXTRAS)).toEqual({
      '.planning/x.md': '2',
      '.planning/d/y.md': '2',
      '.planning/new.md': 'n',
      'CLAUDE.md': '2',
    });
    expect(readBoth()).toEqual(['1\n', '1\n']);
    await pull();
    expect(readBoth()).toEqual(['2\n', '2\n']);
  });

  it('counts a file once when the map lists its extra twice', async () => {
    here(both('1\n'));
    await push();
    const extras = { p: ['.planning', 'CLAUDE.md', '.planning'] };
    const map = { projects: { p: { 'test-host': w.proj } }, extras };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    theirs(both('2\n'));
    expect(await push()).toMatchObject({ left: 2, replaced: [] });
  });

  it('undoes what a stopped push left in the sync repo', async () => {
    here({ ...both('1\n'), '.planning/gone.md': '1\n' });
    await push();
    theirs({ ...both('2\n'), '.planning/gone.md': null });
    w.rebase();
    applyFiles(join(w.repo, EXTRAS), { ...both('stopped\n'), '.planning/gone.md': 'stopped\n' });
    const { readSynced } = await import('../synced-state.ts');
    const synced = { ...readSynced(w.repo), isPulledFirst: true };
    const { remapExtrasPull, remapExtrasPush } = await import('./extras.ts');
    // Neither is what another machine synced, so a pull takes neither.
    remapExtrasPull('stopped', { synced });
    expect(readBoth()).toEqual(['1\n', '1\n']);
    remapExtrasPush('dry', { synced, dryRun: true });
    expect(synced.left).toBe(3);
    remapExtrasPush('wet', { synced: readSynced(w.repo) });
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  });

  it('undoes only the files it names, although git reads their names as patterns', async () => {
    here({ '.planning/[ab].md': '1\n', '.planning/a.md': '1\n' });
    await push();
    theirs({ '.planning/[ab].md': '2\n' });
    w.rebase();
    const stopped = { '.planning/[ab].md': 'stopped\n', '.planning/a.md': 'other\n' };
    applyFiles(join(w.repo, EXTRAS), stopped);
    const { readSynced } = await import('../synced-state.ts');
    const { restoreUntouched, untouchedFiles } = await import('./untouched.ts');
    const synced = readSynced(w.repo);
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    restoreUntouched(synced, untouchedFiles(synced, target));
    const now = Object.keys(stopped).map((f) => readFileSync(join(w.repo, EXTRAS, f), 'utf8'));
    expect(now).toEqual(['2\n', 'other\n']);
  });

  it('knows a version that only a merge brought, whatever git is set to show', async () => {
    g(['config', 'log.diffMerges', 'off'], w.repo);
    here({ 'CLAUDE.md': '1\n' });
    await push();
    w.upstreamEdit((clone) => {
      g(['checkout', '-q', '-b', 'side'], clone);
      applyFiles(join(clone, EXTRAS), { 'CLAUDE.md': '2\n' });
      g(['commit', '-qam', 'side'], clone);
      g(['checkout', '-q', '-'], clone);
      g(['merge', '-q', '--no-ff', '-m', 'merge', 'side'], clone);
    });
    await pull();
    expect(read('CLAUDE.md')).toBe('2\n');
    theirs({ 'CLAUDE.md': '3\n' });
    await pull();
    expect(read('CLAUDE.md')).toBe('3\n');
  });

  it.skipIf(isWin)('neither reads nor changes what a link in the sync repo leads to', async () => {
    here({ '.planning/x.md': '1\n', '.planning/gone.md': '1\n' });
    await push();
    theirs({ '.planning/x.md': '2\n', '.planning/gone.md': null });
    w.rebase();
    const outside = { 'x.md': 'other\n', 'gone.md': 'other\n' };
    applyFiles(join(tmp, 'outside'), outside);
    applyFiles(join(w.repo, EXTRAS), { '.planning': null });
    symlinkSync(join(tmp, 'outside'), join(w.repo, EXTRAS, '.planning'));
    const { readSynced } = await import('../synced-state.ts');
    const { coming, restoreUntouched, untouchedFiles } = await import('./untouched.ts');
    const synced = readSynced(w.repo);
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    const files = untouchedFiles(synced, target);
    expect(files.map((p) => p.rel)).toEqual(['x.md', 'gone.md']);
    expect(coming(synced, files).map((p) => p.rel)).toEqual(['gone.md']);
    restoreUntouched(synced, files);
    for (const [name, text] of Object.entries(outside)) {
      expect(readFileSync(join(tmp, 'outside', name), 'utf8')).toBe(text);
    }
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  });

  it('keeps every version when git cannot read the history', async () => {
    here(both('1\n'));
    await push();
    theirs(both('2\n'));
    w.rebase();
    const tree = gitOut(['rev-parse', `HEAD~1:${EXTRAS}`], w.repo);
    rmSync(join(w.repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    const { readSynced } = await import('../synced-state.ts');
    const { untouchedFiles } = await import('./untouched.ts');
    const target = { logical: 'p', localRoot: w.proj, dirname: 'CLAUDE.md' };
    expect(untouchedFiles(readSynced(w.repo), target)).toEqual([]);
  });

  it('scans only what it would send', async () => {
    here(both('1\n'));
    await push();
    theirs(both('2\n'));
    w.rebase();
    const scan = vi.fn((_tree: string) => []);
    vi.resetModules();
    vi.doMock('../../commands/push/gitleaks.ts', () => ({ scanStagedTree: scan }));
    try {
      const { previewPushLeaks } = await import('../../commands/push/preview.ts');
      const { readPathMap } = await import('../../core/utils.json.ts');
      const map = readPathMap(join(w.repo, 'path-map.json'));
      expect(previewPushLeaks(map).verdictRow).toContain('nothing to scan');
      const others = [`.planning/${LEFTOVER}`, '.planning/y.md.nomad-tmp'];
      here({ 'CLAUDE.md': 'edit\n', [others[0]]: 'half', [others[1]]: 'mine' });
      let seen: boolean[] = [];
      scan.mockImplementation((tree) => {
        seen = [...BOTH, ...others, ...hidden].map((f) => existsSync(join(tree, EXTRAS, f)));
        return [];
      });
      const hidden = ['.planning/mine.md', '.planning/own'];
      here({
        '.planning/.gitignore': 'mine.md\nown/\n',
        [hidden[0]]: 'x',
        [`${hidden[1]}/f`]: 'x',
      });
      previewPushLeaks(map);
      expect(seen).toEqual([false, true, false, true, false, false]);
    } finally {
      vi.doUnmock('../../commands/push/gitleaks.ts');
    }
  });
});

describe('a file another machine deleted from .planning', () => {
  it('is removed by a pull, also the last one, and not sent again', async () => {
    here({ '.planning/d/last.md': '1\n' });
    await push();
    here({ '.planning/private.md': 'mine\n' });
    writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'private.md\n');
    await push();
    theirs({ '.planning/d/last.md': null });
    expect(await push()).toMatchObject({ left: 1 });
    expect(w.inOrigin(EXTRAS)).toEqual({});
    const saved = await pull();
    expect(isThere(join(w.proj, '.planning/d'))).toBe(false);
    expect(read('.planning/private.md')).toBe('mine\n');
    expect(readFileSync(join(saved, '.planning/d/last.md'), 'utf8')).toBe('1\n');
    // One put back on purpose is a new file.
    here({ '.planning/d/last.md': '1\n' });
    await push();
    expect(w.inOrigin(EXTRAS)).toEqual({ '.planning/d/last.md': '1' });
  });

  it('is removed and named without a record too, when this pull brings the deletion', async () => {
    here({ '.planning/last.md': '1\n', '.planning/edited.md': '1\n' });
    await push();
    rmSync(await recordPath());
    theirs({ '.planning/last.md': null, '.planning/edited.md': null });
    here({ '.planning/edited.md': 'edit\n' });
    await pull();
    expect(['last', 'edited'].map((n) => read(`.planning/${n}.md`))).toEqual([undefined, 'edit\n']);
    expect(changes(0).at(-1)).toContain(
      `edit: ${join(w.proj, '.planning/last.md')}. Copies are in `,
    );
    expect(changes(0).at(-1)).toContain('removed 1 file that was deleted');
  });

  it('stays while the sync repo has a file in place of the folder', async () => {
    here({ '.planning/d/a.md': '1\n', '.planning/edited.md': '1\n' });
    await push();
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    theirs({ '.planning': null });
    theirs({ '.planning': 'a file\n' });
    here({ '.planning/edited.md': 'edit\n' });
    w.rebase();
    const prePostHeads = { pre, post: gitOut(['rev-parse', 'HEAD'], w.repo) };
    const { divergenceCheckExtras, remapExtrasPull } = await import('./extras.ts');
    divergenceCheckExtras('dry', prePostHeads, true);
    expect(changes(0)).toEqual([]);
    // It stops with an error that depends on the platform.
    const { attempt } = await import('./replaced.ts');
    attempt(() => remapExtrasPull('stops', { prePostHeads }), undefined);
    expect(['d/a', 'edited'].map((n) => read(`.planning/${n}.md`))).toEqual(['1\n', 'edit\n']);
  });

  it('leaves a folder that got a file while it was removed', async () => {
    here({ '.planning/d/last.md': '1\n' });
    await push();
    vi.doMock('node:fs', async (importOriginal) => {
      const fs = await importOriginal<typeof nodeFs>();
      const rmSyncThenSave = (...args: Parameters<typeof fs.rmSync>): void => {
        fs.rmSync(...args);
        if (String(args[0]).endsWith('last.md')) here({ '.planning/d/new.md': 'new\n' });
      };
      return { ...fs, rmSync: rmSyncThenSave };
    });
    vi.resetModules();
    try {
      theirs({ '.planning/d/last.md': null });
      await pull();
    } finally {
      vi.doUnmock('node:fs');
    }
    expect(['last', 'new'].map((n) => read(`.planning/d/${n}.md`))).toEqual([undefined, 'new\n']);
  });

  it.each([
    ['pull', true],
    ['pull', false],
    ['push', true],
    ['push', false],
  ])('stays when a rule here hides it: %s first, with a record: %s', async (first, hasRecord) => {
    here({ '.planning/x.md': 'first\n', '.planning/d/x.md': 'first\n' });
    await push();
    theirs({ '.planning/x.md': null, '.planning/d/x.md': null });
    here({ '.planning/.gitignore': 'x.md\n' });
    if (!hasRecord) rmSync(await recordPath());
    if (first === 'push') expect((await push()).left).toBe(0);
    const from = said.length;
    await pull();
    expect(said.slice(from)).toEqual([]);
    await push();
    expect([read('.planning/x.md'), read('.planning/d/x.md')]).toEqual(['first\n', 'first\n']);
    expect(Object.keys(w.inOrigin(EXTRAS))).toEqual(['.planning/.gitignore']);
    // Shared again, it is a new file and not one that another machine deleted.
    expect(await recorded()).toEqual(['.planning/.gitignore']);
    here({ '.planning/.gitignore': '# none\n' });
    await push();
    await pull();
    expect([read('.planning/x.md'), inOrigin('.planning/x.md')]).toEqual(['first\n', 'first']);
  });

  it('stays when it was edited, made private and set back to the synced text', async () => {
    here({ '.planning/x.md': 'first\n', '.planning/y.md': 'y\n' });
    await push();
    theirs({ '.planning/x.md': null });
    here({ '.planning/.gitignore': 'x.md\n', '.planning/x.md': 'mine\n' });
    await pull();
    here({ '.planning/x.md': 'first\n' });
    await push();
    await pull();
    expect([read('.planning/x.md'), inOrigin('.planning/x.md')]).toEqual(['first\n', undefined]);
  });

  it.each([[true], [false]])(
    'stays when a disk that ignores case has it in another spelling, record: %s',
    async (hasRecord) => {
      here({ '.planning/x.md': 'first\n', '.planning/y.md': 'y\n' });
      await push();
      theirs({ '.planning/x.md': null, '.planning/y.md': null });
      here({ '.planning/x.md': null });
      here({ '.planning/X.md': 'first\n', '.planning/.gitignore': '[Xx].md\n' });
      if (!hasRecord) rmSync(await recordPath());
      const [alias, real] = ['x.md', 'X.md'].map((name) => join(w.proj, '.planning', name));
      vi.doMock('node:fs', asOneFolder(alias, real));
      vi.resetModules();
      await pull();
      expect([read('.planning/X.md'), read('.planning/y.md')]).toEqual(['first\n', undefined]);
    },
  );

  // Names that differ only in case are two files only where the disk tells them apart.
  it.runIf(process.platform === 'linux').each([[true], [false]])(
    'goes when a private file differs from it only in case, record: %s',
    async (hasRecord) => {
      here({ '.planning/x.md': 'first\n', '.planning/d/x.md': 'first\n', '.planning/y.md': 'y\n' });
      await push();
      theirs({ '.planning/x.md': null, '.planning/d/x.md': null });
      here({ '.planning/d': 'a file\n', '.planning/D/x.md': 'mine\n', '.planning/X.md': 'mine\n' });
      here({ '.planning/.gitignore': 'X.md\nD/\n' });
      if (!hasRecord) rmSync(await recordPath());
      await pull();
      expect(['x.md', 'X.md', 'D/x.md'].map((name) => read(`.planning/${name}`))).toEqual([
        undefined,
        'mine\n',
        'mine\n',
      ]);
    },
  );

  // Names that differ only in case are two files only where the disk tells them apart.
  it.runIf(process.platform === 'linux')(
    'stays when a rule here hides it and another machine changed only its case',
    async () => {
      here({ '.planning/x.md': 'first\n' });
      await push();
      theirs({ '.planning/x.md': null, '.planning/X.md': 'first\n' });
      here({ '.planning/.gitignore': 'x.md\n' });
      await pull();
      expect([read('.planning/x.md'), read('.planning/X.md')]).toEqual(['first\n', 'first\n']);
    },
  );

  it.skipIf(isWin || process.getuid?.() === 0)(
    'is no error when nobody can look at a private file with nearly its name',
    async () => {
      here({ '.planning/d/X.md': 'first\n' });
      await push();
      theirs({ '.planning/d/X.md': null });
      here({ '.planning/d/X.md': null });
      here({ '.planning/d/x.md': 'mine\n', '.planning/.gitignore': 'x.md\n' });
      w.rebase();
      const { divergenceCheckExtras } = await import('./extras.ts');
      chmodSync(join(w.proj, '.planning', 'd'), 0o400);
      try {
        expect(divergenceCheckExtras('ts', undefined, true)).toEqual({ keptLocal: 0, replaced: 0 });
      } finally {
        chmodSync(join(w.proj, '.planning', 'd'), 0o700);
      }
    },
  );

  it('is no error when a file is in place of its folder, whose case another machine changed', async () => {
    here({ '.planning/d/x.md': 'first\n' });
    await push();
    theirs({ '.planning/d': null });
    theirs({ '.planning/D/x.md': 'first\n' });
    here({ '.planning/d': 'a file\n' });
    const { gonePairs } = await import('./replaced.ts');
    const { readSynced } = await import('../synced-state.ts');
    w.rebase();
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    expect(gonePairs(readSynced(w.repo), target)).toEqual([]);
  });

  it.skipIf(isWin || process.getuid?.() === 0)(
    'stays, without an error from a comparison, when a folder beside it cannot be read',
    async () => {
      here({ '.planning/x.md': 'first\n', '.planning/d/y.md': 'y\n' });
      await push();
      theirs({ '.planning/x.md': null });
      w.rebase();
      chmodSync(join(w.proj, '.planning', 'd'), 0);
      const { divergenceCheckExtras } = await import('./extras.ts');
      try {
        expect(divergenceCheckExtras('ts', undefined, true)).toEqual({ keptLocal: 0, replaced: 0 });
      } finally {
        chmodSync(join(w.proj, '.planning', 'd'), 0o700);
      }
      expect(divergenceCheckExtras('ts', undefined, true)).toEqual({ keptLocal: 0, replaced: 1 });
    },
  );

  it.each([[true], [false]])('goes when its rule only comes with it, record: %s', async (is) => {
    here({ '.planning/x.md': 'first\n', '.planning/y.md': 'y\n' });
    await push();
    theirs({ '.planning/x.md': null, '.planning/.gitignore': 'x.md\n' });
    if (!is) rmSync(await recordPath());
    await pull();
    expect([read('.planning/x.md'), read('.planning/.gitignore')]).toEqual([undefined, 'x.md\n']);
  });

  it('is taken when it was only changed, as a rule does not hide what is synced', async () => {
    here({ '.planning/x.md': 'first\n' });
    await push();
    theirs({ '.planning/x.md': 'newer\n' });
    here({ '.planning/.gitignore': 'x.md\n' });
    expect((await push()).left).toBe(1);
    const { divergenceCheckExtras } = await import('./extras.ts');
    expect(divergenceCheckExtras('ts')).toEqual({ keptLocal: 0, replaced: 1 });
    await pull();
    expect([read('.planning/x.md'), inOrigin('.planning/x.md')]).toEqual(['newer\n', 'newer']);
  });

  it('stays when it was deleted here too and then put back', async () => {
    here({ '.planning/x.md': '1\n', '.planning/y.md': '1\n' });
    await push();
    theirs({ '.planning/x.md': null });
    here({ '.planning/x.md': null });
    await pull();
    here({ '.planning/x.md': '1\n' });
    await pull();
    expect(read('.planning/x.md')).toBe('1\n');
  });

  it('is kept and sent again when it was edited here', async () => {
    here({ '.planning/last.md': '1\n' });
    await push();
    theirs({ '.planning/last.md': null });
    here({ '.planning/last.md': 'edit\n' });
    await pull();
    expect(read('.planning/last.md')).toBe('edit\n');
    await push();
    expect(w.inOrigin(EXTRAS)).toEqual({ '.planning/last.md': 'edit' });
  });

  it('is named once by a dry run after a push that left a newer version alone', async () => {
    here({ '.planning/x.md': '1\n' });
    await push();
    theirs({ '.planning/x.md': '2\n' });
    await push();
    theirs({ '.planning/x.md': null });
    await pull();
    expect(read('.planning/x.md')).toBeUndefined();
    expect(said.join('\n')).not.toContain('keeping locally-edited');
  });

  it('is counted in one message with others', async () => {
    here({ '.planning/a.md': '1\n', '.planning/b.md': '1\n' });
    await push();
    theirs({ '.planning/a.md': null, '.planning/b.md': null });
    await pull();
    expect(changes(0).at(-1)).toContain('removed 2 files that were deleted');
  });

  it('is still known when it is a root file that came back in another version', async () => {
    here(both('1\n'));
    await push();
    theirs({ 'CLAUDE.md': null });
    await pull();
    theirs({ 'CLAUDE.md': '2\n' });
    expect(await push()).toMatchObject({ left: 1, replaced: [] });
    await pull();
    expect(read('CLAUDE.md')).toBe('2\n');
  });

  it('comes back when it is a root file', async () => {
    here(both('1\n'));
    await push();
    theirs({ 'CLAUDE.md': null });
    await pull();
    await push();
    expect(readBoth()).toEqual(['1\n', '1\n']);
    expect(inOrigin('CLAUDE.md')).toBe('1');
  });

  it.each([
    ['a file that became a folder', 'a', 'a/b.md'],
    ['a folder that became a file', 'a/b.md', 'a'],
  ])('is %s', async (_, before, after) => {
    here({ [`.planning/${before}`]: '1\n' });
    await push();
    theirs({ [`.planning/${before}`]: null });
    theirs({ [`.planning/${after}`]: '2\n' });
    here({ 'CLAUDE.md': 'x\n' });
    expect(await push()).toMatchObject({ left: 1 });
    expect(w.inOrigin(EXTRAS)).toEqual({ [`.planning/${after}`]: '2', 'CLAUDE.md': 'x' });
    await pull();
    expect(read(`.planning/${after}`)).toBe('2\n');
  });

  it('is one that was renamed by case only where the disk keeps case apart', async () => {
    here({ '.planning/state.md': '1\n' });
    await push();
    theirs({ '.planning/state.md': null });
    theirs({ '.planning/STATE.md': '1\n' });
    w.rebase();
    const { readSynced } = await import('../synced-state.ts');
    const { gonePairs } = await import('./replaced.ts');
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    const gone = (): string[] => gonePairs(readSynced(w.repo), target).map((p) => p.rel);
    const [local, synced] = [w.proj, join(w.repo, EXTRAS)].map((d) => join(d, '.planning'));
    if (isThere(join(local, 'STATE.md'))) {
      expect(gone()).toEqual([]);
      return;
    }
    expect(gone()).toEqual(['state.md']);
    // Two names of one file, as on a disk that ignores case: the project's, then the sync repo's.
    linkSync(join(local, 'state.md'), join(local, 'STATE.md'));
    expect(gone()).toEqual([]);
    rmSync(join(local, 'STATE.md'));
    linkSync(join(synced, 'STATE.md'), join(synced, 'state.md'));
    expect(gone()).toEqual([]);
    rmSync(join(synced, 'state.md'));
    expect(await push()).toMatchObject({ left: 1 });
    await pull();
    await push();
    expect(w.inOrigin(EXTRAS)).toEqual({ '.planning/STATE.md': '1' });
  });

  it('is removed each time it is deleted, also when the text was synced again before', async () => {
    for (let i = 0; i < 2; i++) {
      here({ '.planning/x.md': '1\n' });
      await push();
      expect(inOrigin('.planning/x.md')).toBe('1');
      theirs({ '.planning/x.md': null });
      expect(await push()).toMatchObject({ left: 1 });
      await pull();
      expect(read('.planning/x.md')).toBeUndefined();
    }
  });

  it.skipIf(isWin)(
    'is named when it is a link that leads nowhere, and kept when edited',
    async () => {
      const links = ['same', 'own'].map((n) => join(w.proj, `.planning/${n}.md`));
      here({ '.planning/x.md': '1\n' });
      for (const link of links) symlinkSync('nowhere', link);
      await push();
      theirs({ '.planning/same.md': null, '.planning/own.md': null });
      rmSync(links[1]);
      symlinkSync('elsewhere', links[1]);
      await pull();
      expect(links.map(isThere)).toEqual([false, true]);
      expect(changes(0).at(-1)).toContain(`removed 1 file that was deleted`);
      expect(changes(0).at(-1)).toContain(links[0]);
      expect(said.join('\n')).toContain('keeping locally-edited .planning/own.md');
    },
  );

  it('is not one the record names in another form', async () => {
    here({ '.planning/x.md': '1\n', 'keep.md': 'k\n' });
    await push();
    const { readSynced } = await import('../synced-state.ts');
    const { gonePairs } = await import('./replaced.ts');
    const synced = readSynced(w.repo);
    const entry = { size: 0, mtime: 0, hash: '100644 abc' };
    synced.record![`${EXTRAS}/.planning/../keep.md\0${join(w.proj, 'keep.md')}`] = entry;
    synced.record![`${EXTRAS}/.planning/d/../k.md\0${join(w.proj, '.planning/k.md')}`] = entry;
    synced.record![`${EXTRAS}/.planning\0${join(w.proj, '.planning')}`] = entry;
    synced.record![
      `${EXTRAS}/.planning/.credentials.json\0${join(w.proj, '.planning', '.credentials.json')}`
    ] = entry;
    const target = { logical: 'p', localRoot: w.proj, dirname: '.planning' };
    expect(gonePairs(synced, target)).toEqual([]);
  });
});

describe('the record while a pull changes files', () => {
  const names = ['a', 'b', 'c'].map((n) => `.planning/${n}.md`);
  const all = (text: string): Record<string, string> =>
    Object.fromEntries(names.map((n) => [n, text]));

  /** The three files are outdated here, `same.md` is not. */
  async function outdated(): Promise<SyncedState> {
    here({ ...all('1\n'), '.planning/same.md': '1\n' });
    await push();
    theirs(all('2\n'));
    w.rebase();
    return (await import('../synced-state.ts')).readForPull(w.repo);
  }
  const remapPull = async (
    ts: string,
    opts: { synced: SyncedState; prePostHeads?: { pre: string; post: string } },
  ): Promise<void> => void (await import('./extras.ts')).remapExtrasPull(ts, opts);

  it('lacks only the file that is being replaced, and has the new versions after it', async () => {
    const synced = await outdated();
    const path = await recordPath();
    let raw = '';
    whileSaving('b.md', () => (raw = readFileSync(path, 'utf8')));
    await remapPull('stops', { synced });
    const { files } = JSON.parse(raw) as { files: Record<string, { hash: string }> };
    const known = Object.keys(files).filter((key) => key.includes('/.planning/'));
    expect(known.map((key) => key.split('\0')[0].slice(EXTRAS.length + 1)).sort()).toEqual(
      [names[0], names[2], '.planning/same.md'].sort(),
    );
    const hashOf = (name: string): string =>
      files[known.find((key) => key.startsWith(`${EXTRAS}/${name}`))!].hash;
    expect(hashOf(names[0])).not.toBe(hashOf(names[2]));
    expect((await recorded()).filter((name) => names.includes(name)).sort()).toEqual(names);
  });

  it('lacks a file the copy brings back, and one that is being removed', async () => {
    here({ '.planning/sub/a.md': '1\n', '.planning/b.md': '1\n', 'CLAUDE.md': '1\n' });
    await push();
    here({ '.planning/sub/a.md': null, 'CLAUDE.md': null });
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    theirs({ '.planning/sub/a.md': '2\n', '.planning/b.md': null, 'CLAUDE.md': '2\n' });
    w.rebase();
    const { readForPull } = await import('../synced-state.ts');
    const synced = readForPull(w.repo);
    const post = gitOut(['rev-parse', 'HEAD'], w.repo);
    const before = await recorded();
    await remapPull('copy', { synced, prePostHeads: { pre, post } });
    // As if nomad was stopped here, before it saved the record.
    expect(before.sort()).toEqual(['.planning/b.md', '.planning/sub/a.md', 'CLAUDE.md']);
    expect(await recorded()).toEqual([]);
    here({ '.planning/sub/a.md': '1\n', '.planning/b.md': '1\n', 'CLAUDE.md': '1\n' });
    await pull();
    expect(['.planning/sub/a.md', '.planning/b.md', 'CLAUDE.md'].map(read)).toEqual([
      '1\n',
      '1\n',
      '1\n',
    ]);
  });

  it('lacks a removed file also when the pull could not read the sync repo', async () => {
    here({ '.planning/x.md': '1\n', '.planning/y.md': '1\n' });
    await push();
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    theirs({ '.planning/x.md': null });
    w.rebase();
    const { readForPull } = await import('../synced-state.ts');
    const failed = { ...readForPull(join(tmp, 'no-repo')), repo: w.repo, isFailed: true };
    const post = gitOut(['rev-parse', 'HEAD'], w.repo);
    await remapPull('unread', { synced: failed, prePostHeads: { pre, post } });
    expect(read('.planning/x.md')).toBeUndefined();
    expect(await recorded()).toEqual(['.planning/y.md']);
    here({ '.planning/x.md': '1\n' });
    await pull();
    expect(read('.planning/x.md')).toBe('1\n');
  });

  it('keeps every file here when it cannot be written, and says so', async () => {
    const synced = await outdated();
    // In place of the file that is written first.
    mkdirSync(`${await recordPath()}.tmp.${process.pid}`);
    await remapPull('blocked', { synced });
    expect(names.map(read)).toEqual(['1\n', '1\n', '1\n']);
    expect(said.join('\n')).toContain('could not update 3 files: ');
  });

  /** Let every write of the record fail, by a folder in place of the file that is written first. */
  const block = async (): Promise<string> => {
    const at = `${await recordPath()}.tmp.${process.pid}`;
    mkdirSync(at);
    return at;
  };
  /** Upstream deletes `file`; returns the commits before and after. */
  function deleted(file: string): { pre: string; post: string } {
    const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
    theirs({ [file]: null });
    w.rebase();
    return { pre, post: gitOut(['rev-parse', 'HEAD'], w.repo) };
  }

  it('keeps a deleted file when it cannot be written, and names it once', async () => {
    here({ '.planning/x.md': '1\n', '.planning/y.md': '1\n' });
    await push();
    const prePostHeads = deleted('.planning/x.md');
    const { readForPull } = await import('../synced-state.ts');
    const synced = readForPull(w.repo);
    const blocked = await block();
    const x = join(w.proj, '.planning/x.md');
    const named = (): number => said.filter((line) => line.includes(x)).length;
    await remapPull('known', { synced, prePostHeads });
    expect([read('.planning/x.md'), named()]).toEqual(['1\n', 1]);
    // The step that goes by the commits alone.
    const failed = { ...readForPull(join(tmp, 'no-repo')), repo: w.repo, isFailed: true };
    await remapPull('unread', { synced: failed, prePostHeads });
    expect([read('.planning/x.md'), named()]).toEqual(['1\n', 2]);
    expect(changes(0)).toEqual([]);
    rmSync(blocked, { recursive: true });
    await pull();
    expect(read('.planning/x.md')).toBeUndefined();
  });

  it('does not matter for a deleted file that it does not have', async () => {
    here({ '.planning/x.md': '1\n', '.planning/y.md': '1\n' });
    await push();
    const { patchRecord } = await import('../synced-record.ts');
    const { files } = JSON.parse(readFileSync(await recordPath(), 'utf8')) as { files: object };
    const key = Object.keys(files).find((k) => k.startsWith(`${EXTRAS}/.planning/x.md`))!;
    expect(patchRecord({ [key]: undefined })).toBe(true);
    const prePostHeads = deleted('.planning/x.md');
    const { readForPull } = await import('../synced-state.ts');
    await block();
    await remapPull('no-entry', { synced: readForPull(w.repo), prePostHeads });
    expect(read('.planning/x.md')).toBeUndefined();
  });

  it('stops the copy of files deleted here when it cannot be written', async () => {
    here(both('1\n'));
    await push();
    here({ '.planning/x.md': null, 'CLAUDE.md': null });
    theirs(both('2\n'));
    w.rebase();
    const { readForPull } = await import('../synced-state.ts');
    const synced = readForPull(w.repo);
    const blocked = await block();
    await remapPull('blocked', { synced });
    expect(readBoth()).toEqual([undefined, undefined]);
    for (const name of ['.planning', 'CLAUDE.md']) {
      expect(said.join('\n')).toContain(
        `did not copy synced changes into ${join(w.proj, name)}: nomad cannot write its record`,
      );
    }
    rmSync(blocked, { recursive: true });
    await pull();
    expect(readBoth()).toEqual(['2\n', '2\n']);
  });

  it('keeps a file here when it was damaged in the meantime', async () => {
    here({ 'CLAUDE.md': '1\n' });
    await push();
    theirs({ 'CLAUDE.md': '2\n' });
    w.rebase();
    const { readForPull } = await import('../synced-state.ts');
    const synced = readForPull(w.repo);
    writeFileSync(await recordPath(), '{');
    await remapPull('damaged', { synced });
    expect(read('CLAUDE.md')).toBe('1\n');
    expect(said.join('\n')).toContain('could not update 1 file: ');
  });

  it('follows each file, and a file that fails stays while the pull goes on', async () => {
    const synced = await outdated();
    whileSaving('b.md', () => {
      here({ [names[0]]: 'quick edit\n' });
      throw new Error('disk full');
    });
    await remapPull('fails', { synced });
    expect(names.map(read)).toEqual(['quick edit\n', '1\n', '2\n']);
    expect(said.join('\n')).toContain(
      `could not update 1 file: ${join(w.proj, names[1])} (disk full). What you have there stays`,
    );
    vi.doUnmock('../../core/utils.fs.ts');
    vi.resetModules();
    here({ [names[0]]: '1\n' });
    await pull();
    expect(names.map(read)).toEqual(['1\n', '2\n', '2\n']);
  });

  it('is written a few times only, however many files there are', async () => {
    const many = (text: string): Record<string, string> =>
      Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`.planning/${i}.md`, text]));
    here(many('1\n'));
    await push();
    theirs(many('2\n'));
    w.rebase();
    const { readForPull } = await import('../synced-state.ts');
    const synced = readForPull(w.repo);
    const path = await recordPath();
    const versions = new Set<string>();
    whileSaving('.md', () => versions.add(readFileSync(path, 'utf8')));
    await remapPull('many', { synced });
    expect(Object.keys(many('')).map(read)).toEqual(Array.from({ length: 45 }, () => '2\n'));
    expect(versions.size).toBe(15);
  });
});

describe('an older version that is in the sync repo again', () => {
  /** This machine and the other have version 2, and one without a record sends version 1. */
  async function olderAgain(): Promise<void> {
    here(both('1\n'));
    await push();
    here(both('2\n'));
    await push();
    theirs(both('1\n'));
  }

  it('does not replace the newer one here, and push sends that again', async () => {
    await olderAgain();
    await pull();
    expect(readBoth()).toEqual(['2\n', '2\n']);
    const paths = BOTH.map((f) => join(w.proj, f)).join(', ');
    expect(said.join('\n')).toContain(
      `went back from the version here to an earlier one for 2 files: ${paths}. Two machines`,
    );
    expect(said.join('\n')).toContain('What you have here stays, and your next push sends it. ');
    const synced = await push();
    expect([...synced.replaced].sort()).toEqual(BOTH.map((f) => `${EXTRAS}/${f}`));
    expect(synced).toMatchObject({ left: 0 });
    expect(BOTH.map(inOrigin)).toEqual(['2', '2']);
    const { reportPush } = await import('../synced-report.ts');
    reportPush(synced);
    expect(said.join('\n')).toContain('Push sent the version here. ');
    reportPush(synced, true);
    expect(said.join('\n')).toContain('Push would send the version here. ');
  });

  it('is named the same way on the machine that has the older one', async () => {
    here(both('1\n'));
    await push();
    theirs(both('2\n'));
    // As a machine without a record, which cannot tell that its copy is old.
    rmSync(await recordPath());
    await push();
    theirs(both('2\n'));
    await pull();
    expect(readBoth()).toEqual(['1\n', '1\n']);
    expect(said.join('\n')).toContain('went back from the version here to an earlier one for 2');
    expect(said.join('\n')).not.toContain('older version');
    // The small change that the message asks for ends it.
    theirs(both('2 \n'));
    await pull();
    expect(readBoth()).toEqual(['2 \n', '2 \n']);
  });

  it('gives way to a version that is new', async () => {
    await olderAgain();
    theirs(both('3\n'));
    await pull();
    expect(readBoth()).toEqual(['3\n', '3\n']);
  });
});

describe('a push that was refused and then undone', () => {
  it('does not make the version here look like an edit', async () => {
    const text = (first: string, last: string): string => `${first}\n2\n3\n4\n5\n${last}\n`;
    here({ 'CLAUDE.md': text('1', '6') });
    await push();
    here({ 'CLAUDE.md': text('try', '6') });
    const { readSynced } = await import('../synced-state.ts');
    (await import('./extras.ts')).remapExtrasPush('refused', { synced: readSynced(w.repo) });
    g(['add', '-A'], w.repo);
    g(['commit', '-q', '-m', 'chore: sync from test-host'], w.repo);
    here({ 'CLAUDE.md': text('1', '6') });
    theirs({ 'CLAUDE.md': text('1', 'new') });
    expect(await push()).toMatchObject({ left: 1, replaced: [] });
    expect(await push()).toMatchObject({ left: 1, replaced: [] });
    await pull();
    expect(read('CLAUDE.md')).toBe(text('1', 'new'));
    expect(inOrigin('CLAUDE.md')).toBe(text('1', 'new').trim());
  });
});

describe('after a pull that was stopped', () => {
  /** Leave the mark such a pull leaves in `.planning`. */
  async function stopped(): Promise<void> {
    const { readForPull } = await import('../synced-state.ts');
    const { startPlanning } = await import('../synced-unfinished.ts');
    const { planningRoot } = await import('./core.ts');
    startPlanning(planningRoot('p', w.proj), readForPull(w.repo));
  }

  it('takes files it did not reach, also when they are the start of the newer version', async () => {
    here({ '.planning/log.md': 'one\n', '.planning/x.md': '1\n', '.planning/cut.md': 'a\n' });
    await push();
    theirs({ '.planning/log.md': 'one\ntwo\n', '.planning/x.md': '2\n' });
    theirs({ '.planning/cut.md': 'long text\n' });
    w.rebase();
    await stopped();
    here({ '.planning/cut.md': 'long' });
    const synced = await push();
    expect(synced).toMatchObject({ left: 2, replaced: [] });
    expect(synced.undecided).toEqual([`${EXTRAS}/.planning/cut.md`]);
    const before = said.length;
    await pull();
    expect(['log', 'x', 'cut'].map((n) => read(`.planning/${n}.md`))).toEqual([
      'one\ntwo\n',
      '2\n',
      'long text\n',
    ]);
    expect(said.slice(before).join('\n')).not.toContain('changed here during the pull');
    expect(changes(before).at(-1)).toContain('updated 2 files');
  });

  it('removes the temporary file next to a root file, and no other name', async () => {
    const others = ['.planning.nomad-tmp', 'CLAUDE.md.nomad-tmp2'];
    const leftover = 'CLAUDE.md.nomad-tmp';
    for (const synced of ['1\n', null]) {
      here({ ...both('1\n'), [leftover]: null });
      theirs({ 'CLAUDE.md': synced });
      here({ [leftover]: 'half', [others[0]]: 'mine', [others[1]]: 'mine' });
      w.rebase();
      const { divergenceCheckExtras, remapExtrasPull } = await import('./extras.ts');
      divergenceCheckExtras('dry', undefined, true);
      remapExtrasPull('dry', { dryRun: true });
      expect(read(leftover)).toBe('half');
      await pull();
      expect(isThere(join(w.proj, leftover))).toBe(false);
      expect(others.map(read)).toEqual(['mine', 'mine']);
      expect(read('CLAUDE.md')).toBe('1\n');
    }
  });

  it('does not send or keep a temporary file it left', async () => {
    here({ '.planning/x.md': '1\n', '.planning/d/y.md': '1\n' });
    await push();
    here({ [`.planning/d/${LEFTOVER}`]: 'half', [`.planning/${LEFTOVER}`]: 'half' });
    await push();
    expect(Object.keys(w.inOrigin(EXTRAS)).sort()).toEqual(['.planning/d/y.md', '.planning/x.md']);
    theirs({ '.planning/d/y.md': null });
    theirs({ '.planning/d': '2\n' });
    expect(await push()).toMatchObject({ left: 1 });
    expect(w.inOrigin(EXTRAS)).toEqual({ '.planning/x.md': '1', '.planning/d': '2' });
    here({ [`.planning/${LEFTOVER}`]: 'half' });
    await pull();
    expect(readdirSync(join(w.proj, '.planning')).sort()).toEqual(['d', 'x.md']);
  });

  it('syncs your own files with a similar name', async () => {
    const own = {
      '.planning/notes.nomad-tmp': 'mine\n',
      '.planning/.nomad-link.notes': 'mine\n',
      [`.planning/${LEFTOVER}.md`]: 'mine\n',
    };
    here(own);
    await push();
    expect(Object.keys(w.inOrigin(EXTRAS)).sort()).toEqual(Object.keys(own).sort());
    await pull();
    expect(Object.keys(own).map(read)).toEqual(Object.values(own));
  });

  it.skipIf(isWin)('writes nothing through a synced link with a temporary name', async () => {
    here(both('1\n'));
    await push();
    applyFiles(tmp, { 'outside.md': 'other\n' });
    w.upstreamEdit((clone) => {
      applyFiles(join(clone, EXTRAS), both('2\n'));
      symlinkSync(join(tmp, 'outside.md'), join(clone, EXTRAS, '.planning/x.md.nomad-tmp'));
    });
    symlinkSync(join(tmp, 'outside.md'), join(w.proj, 'CLAUDE.md.nomad-tmp'));
    await pull();
    expect(readFileSync(join(tmp, 'outside.md'), 'utf8')).toBe('other\n');
    expect(BOTH.map((f) => lstatSync(join(w.proj, f)).isFile())).toEqual([true, true]);
    expect(readBoth()).toEqual(['2\n', '2\n']);
  });
});
