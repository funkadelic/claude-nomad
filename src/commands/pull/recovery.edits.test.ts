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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { g, gitInit, gitOut, makeCommit } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';
import { stageAll } from '../held-files.ts';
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
  const saved = (folder = 'repo'): Record<string, string>[] =>
    (existsSync(backups()) ? readdirSync(backups()).sort() : [])
      .map((ts) => join(backups(), ts, folder))
      .filter((root) => existsSync(root))
      .map((root) =>
        Object.fromEntries(
          filesIn(root).map((path) => {
            const file = join(root, path);
            const isLink = lstatSync(file).isSymbolicLink();
            return [path, isLink ? `-> ${readlinkSync(file)}` : readFileSync(file, 'utf8')];
          }),
        ),
      );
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
    // The older backend does not leave a way to tell that git's own note is of this stop.
    if (backend === 'apply') expect(saved()).toEqual([expect.objectContaining(all)]);
    else {
      expect(saved()).toEqual([all]);
      expect(said()).toContain('undid uncommitted changes to 10 files');
      for (const name of Object.keys(all)) expect(said()).toContain(name);
    }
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

  it.each(['stash pop', 'cherry-pick -n side', 'revert -n side'])(
    'are found when a later command replaced the note of what git wrote (%s)',
    (command) => {
      const commitC = (text: string): void => {
        mine({ c: text });
        g(['commit', '-q', '-m', 'c', '--', `${DIR}/c`], w.repo);
      };
      // The stash and `side` have the version of `c` that the stopped rebase applies.
      g(['stash', 'push', '-q'], w.repo);
      g(['checkout', '-q', '-b', 'side'], w.repo);
      commitC(lines({ 1: 'mine' }));
      g(['checkout', '-q', 'main'], w.repo);
      mine({ c: lines({ 1: 'mine' }), merged: lines({ 9: 'mine' }) });
      getStuck();
      mine({ c: 'resolved\n', a: 'mine\n' });
      g(['add', DIR], w.repo);
      expect(() => g(command.split(' '), w.repo)).toThrow();
      expect(gitOut(['status', '--porcelain'], w.repo)).toContain(`UU ${DIR}/c`);
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved()[0]).toMatchObject(inDir({ a: 'mine\n' }));
      expect(said()).toContain(`${DIR}/a`);
    },
  );

  it('include the conflict when git left no note of what it wrote', () => {
    getStuck();
    rmSync(join(w.repo, '.git', 'AUTO_MERGE'));
    recoverForceRemote('rebase', w.repo, TS);
    expect(Object.keys(saved()[0]).sort()).toEqual([`${DIR}/c`, `${DIR}/merged`]);
  });

  it('do not include what the other machine sent when the conflict is resolved', () => {
    theirs({ incoming: 'theirs\n', b: 'theirs\n' });
    getStuck(['pull', '-q', '--no-rebase']);
    mine({ c: 'resolved\n' });
    g(['add', DIR], w.repo);
    recoverForceRemote('merge', w.repo, TS);
    const merged = lines({ 1: 'theirs', 9: 'mine' });
    expect(saved()).toEqual([inDir({ c: 'resolved\n', merged })]);
  });

  it.each(['rebase', 'merge'] as const)(
    'include an ignored file at the place of one that git set aside (%s)',
    (mode) => {
      mine({ '.gitignore': '*.key\n', 'n.key': 'old\n' });
      g(['add', '-f', `${DIR}/n.key`], w.repo);
      getStuck(['pull', '-q', mode === 'rebase' ? '--rebase' : '--no-rebase', '--autostash']);
      mine({ '.gitignore': '*.key\n', 'n.key': 'newer\n' });
      recoverForceRemote(mode, w.repo, TS);
      expect(saved()[0]).toMatchObject(inDir({ 'n.key': 'newer\n' }));
      expect(saved()[1]).toMatchObject(inDir({ 'n.key': 'old\n' }));
      expect(said()).toContain('that only this machine had');
    },
  );

  it.skipIf(process.platform === 'win32')('include a change that only makes a program', () => {
    getStuck();
    chmodSync(join(w.repo, DIR, 'a'), 0o755);
    recoverForceRemote('rebase', w.repo, TS);
    expect(saved()).toEqual([inDir({ a: 'old\n' })]);
    expect(statSync(join(backups(), TS, 'repo', DIR, 'a')).mode & 0o100).toBe(0o100);
    expect(said()).toContain(`${DIR}/a`);
  });

  it('leave a true message when only the second save fails', () => {
    mine({ stashed: 'before\n' });
    getStuck();
    applyFiles(backups(), { [TS]: 'not a folder\n' });
    expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/git changed none of them/);
    expect(logged.mock.calls.join('\n')).toContain('aborted the unfinished rebase');
    expect(read('stashed')).toBe('before\n');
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
    expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/git changed none of them/);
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
    expect(logged.mock.calls.join('\n')).toContain('git stash pop "stash@{0}"');
    expect(read('new')).toBe('during\n');
    // What the message says to do.
    expect(() => g(['stash', 'pop', 'stash@{0}'], w.repo)).toThrow();
    mine({ new: null });
    g(['stash', 'pop', 'stash@{0}'], w.repo);
    expect(read('new')).toBe('before\n');
    expect(read('stashed')).toBe('before\n');
  });

  describe('that git set aside before a merge', () => {
    const MERGE = ['pull', '-q', '--no-rebase', '--autostash'];
    const stashes = (): string => gitOut(['stash', 'list', '--format=%gs'], w.repo);
    /** Stop a merge that set changes to `stashed` and `new` aside, with an older stash entry. */
    const getStuckInMerge = (): void => {
      mine({ same: 'older\n' });
      g(['stash', 'push', '-q', '-m', 'older', '--', `${DIR}/same`], w.repo);
      mine({ stashed: 'before\n', new: 'before\n' });
      g(['add', `${DIR}/new`], w.repo);
      getStuck(MERGE);
      expect(read('stashed')).toBe('old\n');
    };
    const before = { stashed: 'before\n', new: 'before\n' };

    it('stay set aside when git refuses to abort, until it can', () => {
      getStuckInMerge();
      const aside = gitOut(['rev-parse', 'MERGE_AUTOSTASH'], w.repo);
      mine({ a: 'v1\n' });
      g(['add', `${DIR}/a`], w.repo);
      mine({ a: 'version 2\n' });
      expect(() => recoverForceRemote('merge', w.repo, TS)).toThrow(/--\w+ failed/);
      expect(gitOut(['rev-parse', 'MERGE_AUTOSTASH'], w.repo)).toBe(aside);
      g(['add', `${DIR}/a`], w.repo);
      recoverForceRemote('merge', w.repo, TS);
      expect(saved()).toEqual([inDir({ a: 'version 2\n' }), inDir(before)]);
      expect(stashes()).toBe('On main: older');
    });

    it('are saved without an entry left in the stash', () => {
      getStuckInMerge();
      recoverForceRemote('merge', w.repo, TS);
      expect(saved()).toEqual([inDir(before)]);
      expect(said()).toContain(`${DIR}/new, ${DIR}/stashed`);
      expect(stashes()).toBe('On main: older');
      expect(logged.mock.calls.join('\n')).not.toContain('git stash pop');
    });

    it('are left in the stash once when git cannot put them back', () => {
      getStuckInMerge();
      mine({ new: 'during\n' });
      recoverForceRemote('merge', w.repo, TS);
      expect(logged.mock.calls.join('\n')).toContain('git stash pop "stash@{0}"');
      expect(stashes()).toBe('autostash\nOn main: older');
      mine({ new: null });
      g(['stash', 'pop', '-q', 'stash@{0}'], w.repo);
      expect([read('new'), read('stashed')]).toEqual(['before\n', 'before\n']);
    });

    it('are saved when git cannot write to the stash', () => {
      getStuckInMerge();
      writeFileSync(join(w.repo, '.git', 'refs', 'stash.lock'), '');
      recoverForceRemote('merge', w.repo, TS);
      expect(saved()).toEqual([inDir(before)]);
      expect(stashes()).toBe('On main: older');
    });

    it.each([false, true])(
      'are put back when git fails after it aborted (cannot write to the stash: %s)',
      (isLocked) => {
        getStuckInMerge();
        const locks = [['HEAD.lock'], ...(isLocked ? [['refs', 'stash.lock']] : [])].map((path) =>
          join(w.repo, '.git', ...path),
        );
        for (const lock of locks) writeFileSync(lock, '');
        expect(() => recoverForceRemote('merge', w.repo, TS)).toThrow(/reset --merge failed/);
        expect([read('new'), read('stashed')]).toEqual(['before\n', 'before\n']);
        expect(logged.mock.calls.join('\n')).toContain('You do not need `git stash pop`');
        for (const lock of locks) rmSync(lock);
        expect(stashes()).toBe('On main: older');
      },
    );

    it('stay in the stash when git fails after it aborted and cannot put them back', () => {
      getStuckInMerge();
      mine({ new: 'during\n' });
      writeFileSync(join(w.repo, '.git', 'HEAD.lock'), '');
      expect(() => recoverForceRemote('merge', w.repo, TS)).toThrow(/reset --merge failed/);
      expect(logged.mock.calls.join('\n')).not.toContain('back in place');
      expect(stashes()).toBe('autostash\nOn main: older');
    });

    it('stay in a stash entry that the user made for them', () => {
      getStuckInMerge();
      const aside = gitOut(['rev-parse', 'MERGE_AUTOSTASH'], w.repo);
      g(['stash', 'store', '-m', 'by hand', aside], w.repo);
      recoverForceRemote('merge', w.repo, TS);
      expect(saved()).toEqual([inDir(before)]);
      expect(stashes()).toBe('by hand\nOn main: older');
    });

    it('are named by ID when git can neither put them back nor write to the stash', () => {
      getStuckInMerge();
      const aside = gitOut(['rev-parse', 'MERGE_AUTOSTASH'], w.repo);
      mine({ new: 'during\n' });
      writeFileSync(join(w.repo, '.git', 'refs', 'stash.lock'), '');
      const advice = `run \`git stash apply ${aside}\` in ${w.repo}`;
      expect(() => recoverForceRemote('merge', w.repo, TS)).toThrow(advice);
      expect(read('new')).toBe('during\n');
    });
  });

  it('are not said to be in the stash when only an older entry is there', () => {
    mine({ stashed: 'older\n' });
    g(['stash', 'push', '-q', '-m', 'autostash', '--', `${DIR}/stashed`], w.repo);
    getStuck();
    recoverForceRemote('rebase', w.repo, TS);
    expect(logged.mock.calls.join('\n')).not.toContain('git stash pop');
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

  describe('with another version staged', () => {
    const NOW = 'repo-staged';
    const BEFORE = 'repo-staged-before-pull';
    /** Stage `files`, then put `after` on disk. */
    const stage = (files: Record<string, string>, after: Record<string, string | null>): void => {
      mine(files);
      const names = Object.keys(files).map((name) => `${DIR}/${name}`);
      g(['--literal-pathspecs', 'add', '--', ...names], w.repo);
      mine(after);
    };
    const old = { a: 'old\n', staged: 'old\n' };

    it('save both versions', () => {
      getStuck();
      const names = { '-n': 'new\n', 'ü [b] c': 'new\n' };
      const files = { a: 'v1\n', staged: 'v1\n', 'to-folder': 'v1\n', ...names };
      const gone = Object.fromEntries(Object.keys(names).map((name) => [name, null]));
      stage(files, { ...old, a: 'v2\n', 'to-folder': null, 'to-folder/x': 'v2\n', ...gone });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved()[0]).toMatchObject(inDir({ a: 'v2\n' }));
      expect(saved(NOW)).toEqual([inDir(files)]);
      expect(said()).toContain('git dropped what was staged for 5 files');
      expect(said()).toContain(`The staged version is in ${join(backups(), TS, NOW)}.`);
      for (const name of Object.keys(files)) expect(said()).toContain(`${DIR}/${name}`);
    });

    it.each(['rebase', 'merge'] as const)('save what git set aside before a %s', (mode) => {
      stage({ a: 'v1\n', staged: 'v1\n', same: 'v1\n' }, { ...old, a: 'v2\n' });
      getStuck(['pull', '-q', mode === 'rebase' ? '--rebase' : '--no-rebase', '--autostash']);
      recoverForceRemote(mode, w.repo, TS);
      expect(saved(BEFORE)).toEqual([inDir({ a: 'v1\n', staged: 'v1\n' })]);
      expect(saved(NOW)).toEqual([]);
      expect(saved()).toEqual([inDir({ a: 'v2\n', same: 'v1\n' })]);
      expect(said()).toContain(join(backups(), TS, BEFORE));
    });

    it('save all of one file when it was staged before and during the stop', () => {
      stage({ a: 'v1\n' }, { a: 'v2\n' });
      getStuck();
      stage({ a: 'v3\n' }, { a: 'v4\n' });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(BEFORE)).toEqual([inDir({ a: 'v1\n' })]);
      expect(saved(NOW)).toEqual([inDir({ a: 'v3\n' })]);
      expect(saved()).toEqual([inDir({ a: 'v4\n' }), inDir({ a: 'v2\n' })]);
    });

    it('save and name what git set aside when it can only move that to the stash', () => {
      stage({ a: 'v1\n', new: 'before\n' }, { a: 'v2\n' });
      getStuck();
      mine({ new: 'in the way\n' });
      recoverForceRemote('rebase', w.repo, TS);
      expect(gitOut(['stash', 'list'], w.repo)).toContain('autostash');
      expect(saved(BEFORE)).toEqual([expect.objectContaining(inDir({ a: 'v1\n' }))]);
      expect(said()).toContain(join(backups(), TS, BEFORE));
      expect(said()).toContain(`${DIR}/a`);
      mine({ new: null });
      g(['stash', 'pop', '-q', 'stash@{0}'], w.repo);
      expect(gitOut(['show', `:${DIR}/a`], w.repo)).toBe('old');
    });

    it('save it also when a refused push staged the same content before', () => {
      mine({ a: 'v1\n' });
      stageAll(w.repo);
      g(['reset', '-q'], w.repo);
      mine({ a: 'old\n', c: lines({ 1: 'mine' }), merged: lines({ 9: 'mine' }) });
      getStuck();
      stage({ a: 'v1\n' }, { a: 'v2\n' });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\n' })]);
    });

    it('save it with core.ignoreStat set', () => {
      getStuck();
      stage({ a: 'v1\n' }, { a: 'v2\n' });
      g(['config', 'core.ignoreStat', 'true'], w.repo);
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\n' })]);
    });

    it('save it when a merge was stuck and the file is gone from disk', () => {
      getStuck(['pull', '-q', '--no-rebase']);
      stage({ a: 'v1\n' }, { a: null });
      recoverForceRemote('merge', w.repo, TS);
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\n' })]);
    });

    it('do not save a deletion, or content that is on disk or in a commit', () => {
      getStuck();
      g(['rm', '-q', `${DIR}/gone`], w.repo);
      stage({ c: lines({ 1: 'theirs' }), same: 'v1\n' }, { c: 'half resolved\n' });
      stage({ merged: lines({ 9: 'mine' }) }, { merged: 'v2\n' });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([]);
      expect(saved(BEFORE)).toEqual([]);
      expect(said()).not.toContain('staged for');
    });

    it('keep no second copy of what the abort puts back on disk', () => {
      mine({ stashed: 'v1\n' });
      getStuck();
      stage({ stashed: 'v1\n' }, { stashed: 'old\n' });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([]);
      expect(saved()).toEqual([inDir({ stashed: 'v1\n' })]);
      expect(said()).not.toContain('staged for');
    });

    it('save it with the line endings that git gives the file on disk', () => {
      theirs({ '.gitattributes': 'a text eol=crlf\n' });
      getStuck();
      stage({ a: 'v1\r\n' }, { a: 'v2\r\n' });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\r\n' })]);
    });

    it.skipIf(process.platform === 'win32')('save links and programs, for this user only', () => {
      getStuck();
      mkdirSync(join(tmp, 'out'));
      mine({ a: null, new: 'v1\n', 'x\n\u001b[2Jy': 'v1\n' });
      symlinkSync(join(tmp, 'out'), join(w.repo, DIR, 'a'));
      chmodSync(join(w.repo, DIR, 'new'), 0o755);
      g(['add', `${DIR}/a`, `${DIR}/new`, `${DIR}/x\n\u001b[2Jy`], w.repo);
      mine({ a: 'old\n', new: null, 'x\n\u001b[2Jy': null });
      recoverForceRemote('rebase', w.repo, TS);
      const link = `-> ${join(tmp, 'out')}`;
      expect(saved(NOW)).toEqual([inDir({ a: link, new: 'v1\n', 'x\n\u001b[2Jy': 'v1\n' })]);
      expect(readdirSync(join(tmp, 'out'))).toEqual([]);
      expect(said()).not.toContain('\u001b[2J');
      const root = join(backups(), TS, NOW);
      expect(statSync(join(root, DIR, 'new')).mode & 0o100).toBe(0o100);
      expect(statSync(root).mode & 0o777).toBe(0o700);
    });

    it('stop the recovery before anything changes when it cannot be saved', () => {
      getStuck();
      stage({ a: 'v1\n' }, { a: 'old\n' });
      applyFiles(backups(), { [TS]: 'not a folder\n' });
      expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/git changed none of them/);
      expect(gitOut(['show', `:${DIR}/a`], w.repo)).toBe('v1');
      expect(existsSync(join(w.repo, '.git', 'rebase-merge'))).toBe(true);
    });

    it('stop the recovery when git cannot write it', () => {
      getStuck();
      stage({ a: 'v1\n' }, { a: 'old\n' });
      const id = gitOut(['rev-parse', `:${DIR}/a`], w.repo);
      rmSync(join(w.repo, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true });
      expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/git changed none of them/);
      expect(existsSync(join(w.repo, '.git', 'rebase-merge'))).toBe(true);
    });

    it.each(['merge', 'apply'])('stop when the note of what git set aside is bad (%s)', (kind) => {
      g(['config', 'rebase.backend', kind], w.repo);
      stage({ a: 'v1\n' }, { a: 'v2\n' });
      getStuck();
      const note = join(w.repo, '.git', `rebase-${kind}`, 'autostash');
      writeFileSync(note, `${'1'.repeat(40)}\n`);
      expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(
        /autostash names\)\. nomad.*recover by hand \(see FAQ/,
      );
      expect(existsSync(note)).toBe(true);
    });

    it('stop when git cannot read that note', () => {
      getStuck();
      mkdirSync(join(w.repo, '.git', 'rebase-merge', 'autostash'));
      expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(/git changed none of them/);
      expect(existsSync(join(w.repo, '.git', 'rebase-merge'))).toBe(true);
    });

    it.each(['merge', 'apply'])('save it in a repo that keeps refs in a table (%s)', (kind) => {
      try {
        g(['refs', 'migrate', '--ref-format=reftable'], w.repo);
      } catch {
        return; // This git is too old for such a repo.
      }
      g(['config', 'rebase.backend', kind], w.repo);
      stage({ a: 'v1\n' }, { a: 'v2\n' });
      getStuck();
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(BEFORE)).toEqual([inDir({ a: 'v1\n' })]);
    });

    it('say that it may still be there when a merge refuses to abort', () => {
      getStuck(['pull', '-q', '--no-rebase']);
      stage({ a: 'v1\n' }, { a: 'version 2\n' });
      expect(() => recoverForceRemote('merge', w.repo, TS)).toThrow(/reset --merge failed/);
      expect(gitOut(['show', `:${DIR}/a`], w.repo)).toBe('v1');
      expect(said()).toContain(`may still have what was staged for 1 file: ${DIR}/a`);
      expect(said()).toContain(join(backups(), TS, NOW));
      expect(said()).not.toContain('When this command is done');
      // What the docs say to do.
      g(['add', `${DIR}/a`], w.repo);
      recoverForceRemote('merge', w.repo, TS);
      expect(read('a')).toBe('old\n');
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\n' })]);
      expect(saved()).toEqual([inDir({ a: 'version 2\n' })]);
    });

    it.each(['--skip-worktree', '--assume-unchanged'])('save it with %s set', (mark) => {
      getStuck();
      stage({ a: 'v1\n' }, {});
      g(['update-index', mark, `${DIR}/a`], w.repo);
      mine({ a: null });
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\n' })]);
    });

    it('save it when the file on disk has the same size and time', () => {
      for (const [key, value] of ['trustctime=false', 'checkStat=minimal'].map((x) => x.split('=')))
        g(['config', `core.${key}`, value], w.repo);
      getStuck();
      const file = join(w.repo, DIR, 'a');
      mine({ a: 'v1\n' });
      utimesSync(file, 1e9, 1e9);
      g(['add', `${DIR}/a`], w.repo);
      g(['update-index', '--assume-unchanged', `${DIR}/a`], w.repo);
      mine({ a: 'v2\n' });
      utimesSync(file, 1e9, 1e9);
      // Git compares the content of a file that is as new as the index.
      utimesSync(join(w.repo, '.git', 'index'), 1e9, 1e9);
      recoverForceRemote('rebase', w.repo, TS);
      expect(saved(NOW)).toEqual([inDir({ a: 'v1\n' })]);
      expect(saved()).toEqual([inDir({ a: 'v2\n' })]);
    });

    // Other systems refuse such a name.
    it.skipIf(process.platform !== 'linux')('stop at a name that is not UTF-8', () => {
      getStuck();
      const dir = Buffer.from(`${join(w.repo, DIR)}/`);
      const paths = [Buffer.from([0x78, 0x0a, 0xff]), Buffer.from('x\n\ufffd')].map((n) =>
        Buffer.concat([dir, n]),
      );
      for (const path of paths) writeFileSync(path, 'v1\n');
      g(['add', '-A', DIR], w.repo);
      for (const path of paths) rmSync(path);
      expect(() => recoverForceRemote('rebase', w.repo, TS)).toThrow(
        /the name of \S+x\\u000a\ufffd is not valid UTF-8/,
      );
      expect(existsSync(join(w.repo, '.git', 'rebase-merge'))).toBe(true);
    });
  });
});
