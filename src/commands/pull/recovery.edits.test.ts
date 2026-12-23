import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { g, gitInit, gitOut, makeCommit } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';
import { recoverForceRemote } from './recovery.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DIR = 'shared/my-tool';
const TS = '20260101-000000';
const LINES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
/** Nine lines, some with another text. */
const lines = (own: Record<number, string>): string =>
  LINES.map((line, i) => `${own[i + 1] ?? line}\n`).join('');

describe('uncommitted changes when a forced pull recovers the sync repo', () => {
  let tmp: string;
  let w: SyncedWorld;
  let warned: MockInstance;
  let logged: MockInstance;

  const backups = (): string => join(w.home, '.cache', 'claude-nomad', 'backup');
  const filesIn = (dir: string, prefix = ''): string[] =>
    readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? filesIn(dir, `${prefix}${e.name}/`) : `${prefix}${e.name}`,
    );
  /** Every backup folder of the sync repo, oldest first, as the files in it. */
  const saved = (): Record<string, string>[] =>
    (existsSync(backups()) ? readdirSync(backups()).sort() : []).map((ts) => {
      const root = join(backups(), ts, 'repo');
      return Object.fromEntries(
        filesIn(root).map((path) => {
          const file = join(root, path);
          const isLink = lstatSync(file).isSymbolicLink();
          return [path, isLink ? `-> ${readlinkSync(file)}` : readFileSync(file, 'utf8')];
        }),
      );
    });
  const said = (): string => warned.mock.calls.join('\n');
  const mine = (files: Record<string, string | null>): void => applyFiles(join(w.repo, DIR), files);
  const theirs = (files: Record<string, string | null>): void =>
    w.upstream(Object.fromEntries(Object.entries(files).map(([k, v]) => [`${DIR}/${k}`, v])));
  const inDir = (files: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(files).map(([k, v]) => [`${DIR}/${k}`, v]));
  const read = (name: string): string => readFileSync(join(w.repo, DIR, name), 'utf8');

  /** Stop a rebase or merge at a conflict in `c`. Git merges `merged` by itself. */
  const getStuck = (args = ['pull', '-q', '--rebase', '--autostash']): void => {
    g(['commit', '-q', '-m', 'mine', '--', `${DIR}/c`, `${DIR}/merged`], w.repo);
    expect(() => g(args, w.repo)).toThrow();
    expect(gitOut(['status', '--porcelain'], w.repo)).toContain(`UU ${DIR}/c`);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-edits-'));
    w = makeSyncedWorld(tmp);
    warned = vi.spyOn(console, 'error').mockReturnValue(undefined);
    logged = vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const old = ['a', 'staged', 'gone', 'same', 'to-folder', 'folder/x', 'linked/x', 'stashed'];
    theirs({
      ...Object.fromEntries(old.map((name) => [name, 'old\n'])),
      c: lines({}),
      merged: lines({}),
    });
    w.rebase();
    theirs({ c: lines({ 1: 'theirs' }), merged: lines({ 1: 'theirs' }) });
    mine({ c: lines({ 1: 'mine' }), merged: lines({ 9: 'mine' }) });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each(['merge', 'apply'])('are saved and named, and what git wrote is not (%s)', (backend) => {
    g(['config', 'rebase.backend', backend], w.repo);
    getStuck();
    const edits = {
      a: 'mine\n',
      staged: 'mine\n',
      new: 'mine\n',
      "ü [b] 'c'": 'mine\n',
      'to-folder/x': 'mine\n',
      folder: 'mine\n',
      c: read('c').replace('mine', 'half resolved'),
    };
    mine({ 'to-folder': null, ...edits, gone: null });
    // `a` and `c` stay unstaged: staging everything would also mark the conflict as resolved.
    const staged = ['staged', 'new', "ü [b] 'c'", 'to-folder', 'folder'];
    g(['--literal-pathspecs', 'add', '-A', ...staged.map((name) => `${DIR}/${name}`)], w.repo);
    applyFiles(w.repo, {
      'shared/extras/p/.claude/n': 'mine\n',
      'shared/projects/p/s.jsonl': 'mine\n',
      'shared/CLAUDE.md': 'mine\n',
    });
    g(['add', 'shared/extras', 'shared/projects', 'shared/CLAUDE.md'], w.repo);

    recoverForceRemote('rebase', w.repo, TS);

    const all = {
      ...inDir(edits),
      'shared/extras/p/.claude/n': 'mine\n',
      'shared/projects/p/s.jsonl': 'mine\n',
      'shared/CLAUDE.md': 'mine\n',
    };
    expect(saved()).toEqual([all]);
    expect(said()).toContain('undid uncommitted changes to 10 files');
    for (const name of Object.keys(all)) expect(said()).toContain(name);
    expect(said()).toContain(`Your version is in ${join(backups(), TS, 'repo')}.`);
    expect(read('a')).toBe('old\n');
    expect(read('gone')).toBe('old\n');
  });

  it('are saved in both versions when git first set one aside', () => {
    mine({ stashed: 'before\n' });
    getStuck();
    mine({ stashed: 'during\n' });
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()).toEqual([inDir({ stashed: 'during\n' }), inDir({ stashed: 'before\n' })]);
    const folders = readdirSync(backups());
    for (const ts of folders) expect(said()).toContain(join(backups(), ts, 'repo'));
  });

  it('are found when git kept an old note of what it wrote', () => {
    getStuck();
    // The user resolves the conflict, and the note then has the text of an uncommitted change.
    mine({ c: 'resolved\n', a: 'mine\n' });
    g(['add', DIR], w.repo);
    const tree = gitOut(['write-tree'], w.repo);
    writeFileSync(join(w.repo, '.git', 'AUTO_MERGE'), `${tree}\n`);
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()[0]).toMatchObject(inDir({ c: 'resolved\n', a: 'mine\n' }));
  });

  it('are saved once when a merge was stuck', () => {
    mine({ stashed: 'before\n' });
    getStuck(['pull', '-q', '--no-rebase']);
    // An abort throws away the staged change, and leaves the other two to the reset.
    mine({ staged: 'mine\n', a: 'mine\n' });
    g(['add', `${DIR}/staged`], w.repo);
    recoverForceRemote('merge', w.repo, TS);
    expect(saved()).toEqual([
      inDir({ staged: 'mine\n' }),
      inDir({ a: 'mine\n', stashed: 'before\n' }),
    ]);
  });

  it('are not named when the repo gets the same content', () => {
    getStuck();
    // Resolved as before the rebase, which is what the abort brings back.
    mine({ c: lines({ 1: 'mine' }) });
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()).toEqual([]);
    expect(said()).toBe('');

    // The abort leaves this one, and the reset brings the same text.
    mine({ c: lines({ 1: 'mine' }), merged: lines({ 9: 'mine' }), same: 'newer\n' });
    g(['commit', '-q', '-m', 'mine', '--', `${DIR}/c`, `${DIR}/merged`], w.repo);
    theirs({ c: lines({ 1: 'more' }), same: 'newer\n' });
    expect(() => g(['pull', '-q', '--rebase', '--autostash'], w.repo)).toThrow();
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()).toEqual([]);
    expect(said()).toBe('');
  });

  it.skipIf(process.platform === 'win32')('are saved as links and as programs', () => {
    getStuck();
    mkdirSync(join(tmp, 'out'));
    writeFileSync(join(tmp, 'out', 'x'), 'not in the repo\n');
    mine({ a: null, linked: null, new: 'mine\n' });
    symlinkSync('nowhere', join(w.repo, DIR, 'a'));
    symlinkSync(join(tmp, 'out'), join(w.repo, DIR, 'linked'));
    chmodSync(join(w.repo, DIR, 'new'), 0o755);
    g(['add', `${DIR}/new`], w.repo);
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()).toEqual([
      inDir({ a: '-> nowhere', linked: `-> ${join(tmp, 'out')}`, new: 'mine\n' }),
    ]);
    expect(statSync(join(backups(), TS, 'repo', DIR, 'new')).mode & 0o111).toBe(0o111);
  });

  it('do not include a git repo inside the sync repo, which git leaves alone', () => {
    const nested = join(w.repo, DIR, 'nested');
    mkdirSync(nested);
    gitInit(nested);
    makeCommit(nested, 'n', 'x', 'init');
    g(['add', `${DIR}/nested`], w.repo);
    g(['commit', '-q', '-m', 'nested', '--', `${DIR}/nested`], w.repo);
    getStuck();
    writeFileSync(join(nested, 'n'), 'mine\n');
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()).toEqual([]);
    expect(read('nested/n')).toBe('mine\n');
  });

  it('stop the recovery before anything changes when they cannot be saved', () => {
    getStuck();
    mine({ a: 'mine\n' });
    applyFiles(backups(), { [TS]: 'not a folder\n' });
    expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/Nothing was replaced/);
    expect(read('a')).toBe('mine\n');
    expect(existsSync(join(w.repo, '.git', 'rebase-merge'))).toBe(true);
  });

  // Other systems refuse such a name.
  it.skipIf(process.platform !== 'linux')('stop the recovery when a name is not UTF-8', () => {
    getStuck();
    const dir = Buffer.from(`${join(w.repo, DIR)}/`);
    const path = Buffer.concat([dir, Buffer.from([0xff])]);
    writeFileSync(path, 'mine\n');
    g(['add', DIR], w.repo);
    expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/is not valid UTF-8/);
    expect(readFileSync(path, 'utf8')).toBe('mine\n');
  });

  it.skipIf(process.platform === 'win32')('are named without control characters', () => {
    getStuck();
    mine({ 'x\n\u001b[2Jy': 'mine\n' });
    g(['add', DIR], w.repo);
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()[0]).toMatchObject(inDir({ 'x\n\u001b[2Jy': 'mine\n' }));
    expect(said()).not.toContain('\u001b[2J');
  });

  it('are pointed at when git could not put them back', () => {
    mine({ new: 'before\n', stashed: 'before\n' });
    g(['add', `${DIR}/new`], w.repo);
    getStuck();
    mine({ new: 'during\n' });
    recoverForceRemote('rebase', w.repo, TS);
    expect(logged.mock.calls.join('\n')).toContain('git stash pop');
    expect(gitOut(['show', `stash@{0}:${DIR}/stashed`], w.repo)).toBe('before');
    expect(read('new')).toBe('during\n');
  });

  it('are saved before a refusal has the user reset by hand', () => {
    mine({ '.gitignore': '*.key\n', 'a.key': 'mine\n', 'b.key': 'mine\n', stashed: 'before\n' });
    getStuck();
    w.upstreamEdit((clone) => {
      applyFiles(clone, { 'shared/CLAUDE.md': 'theirs\n', [`${DIR}/a.key`]: 'theirs\n' });
      g(['add', '-A', '-f'], clone);
    });
    const root = join(backups(), TS, 'repo');
    let text = '';
    try {
      recoverForceRemote('rebase', w.repo, TS);
    } catch (err) {
      text = (err as Error).message;
    }
    expect(text).toContain('force-remote refused');
    expect(text).toContain('Step 2 can replace or remove 2 files');
    expect(text).toContain(`${DIR}/a.key, ${DIR}/stashed`);
    expect(text).toContain(root);
    expect(saved()).toEqual([inDir({ 'a.key': 'mine\n', stashed: 'before\n' })]);
    // Nothing is replaced yet.
    expect(read('a.key')).toBe('mine\n');
    expect(read('stashed')).toBe('before\n');
    expect(said()).toBe('');
  });

  it('are not mentioned by a refusal when there are none', () => {
    getStuck();
    w.upstream({ 'shared/CLAUDE.md': 'theirs\n' });
    expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(
      /3\. nomad pull\n\nCopying or moving/,
    );
    expect(saved()).toEqual([]);
  });
});
