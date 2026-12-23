import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { g, gitInit, gitOut, makeCommit } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import { recoverForceRemote } from './pull/recovery.ts';
import { rebaseBeforePush } from './push/checks.ts';
import { pullSaving, savingReplaced } from './save-replaced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DIR = 'shared/commands';
const TS = '20260101-000000';
const PULL = ['pull', '--rebase', '--autostash'];

describe('files that git replaces and that are not in git', () => {
  let tmp: string;
  let w: SyncedWorld;
  let warned: MockInstance;

  const backups = (): string => join(w.home, '.cache', 'claude-nomad', 'backup');
  const copy = (name: string): string => join(backups(), TS, 'repo', DIR, name);
  /** Every saved file, relative to the shared folder. */
  const copies = (dir = ''): string[] => {
    if (!existsSync(copy(dir))) return [];
    return readdirSync(copy(dir), { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? copies(`${dir}${e.name}/`) : `${dir}${e.name}`))
      .sort();
  };
  const said = (): string => warned.mock.calls.join('\n');
  const mine = (files: Record<string, string | null>): void => applyFiles(join(w.repo, DIR), files);
  const theirs = (files: Record<string, string | null>): void =>
    w.upstreamEdit((clone) => {
      applyFiles(join(clone, DIR), files);
      g(['add', '-A', '-f'], clone);
    });
  const pull = (): void => pullSaving(w.repo, TS, PULL, (args) => g(args, w.repo));

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-replaced-'));
    w = makeSyncedWorld(tmp);
    warned = vi.spyOn(console, 'error').mockReturnValue(undefined);
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    theirs({ '.gitignore': '*.local*\npriv/\n', 'x.local.d/a': 'old\n', f: 'old\n' });
    w.rebase();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('are saved and named, and no others', () => {
    mine({
      'a.local': 'mine\n',
      'ü [b].local': 'mine\n',
      'same.local': 'same\n',
      'other.local': 'mine\n',
      'to-folder.local': 'mine\n',
      'to-file.local/deep/x': 'mine\n',
      'priv/in': 'mine\n',
      'priv/deep/in': 'mine\n',
      'priv/other': 'mine\n',
    });
    theirs({
      'a.local': 'theirs\n',
      'ü [b].local': 'theirs\n',
      'same.local': 'same\n',
      'to-folder.local/x': 'theirs\n',
      'to-file.local': 'theirs\n',
      'priv/in': 'theirs\n',
      'priv/deep/in': 'theirs\n',
    });

    let atRebase: string[] = [];
    pullSaving(w.repo, TS, PULL, (args) => {
      atRebase = copies();
      g(args, w.repo);
    });

    const replaced = [
      'a.local',
      'priv/deep/in',
      'priv/in',
      'to-file.local/deep/x',
      'to-folder.local',
      'ü [b].local',
    ];
    // Not the rest of the hidden folder, which can be large.
    expect(atRebase).toEqual([...replaced, 'same.local'].sort());
    expect(copies()).toEqual(replaced);
    for (const name of replaced) {
      expect(readFileSync(copy(name), 'utf8')).toBe('mine\n');
      expect(said()).toContain(`${DIR}/${name}`);
    }
    expect(said()).toContain('replaced or removed 6 files');
    expect(said()).toContain(`Your version is in ${join(backups(), TS, 'repo')}.`);
    expect(readFileSync(join(w.repo, DIR, 'a.local'), 'utf8')).toBe('theirs\n');
    expect(readFileSync(join(w.repo, DIR, 'priv/other'), 'utf8')).toBe('mine\n');
  });

  it.skipIf(process.platform === 'win32')('are saved as links when they are links', () => {
    mkdirSync(join(tmp, 'out'));
    symlinkSync('gone', join(w.repo, DIR, 'a.local'));
    symlinkSync(join(tmp, 'out'), join(w.repo, DIR, 'b.local'));
    theirs({ 'a.local': 'theirs\n', 'b.local/x': 'theirs\n' });
    pull();
    expect(readlinkSync(copy('a.local'))).toBe('gone');
    expect(readlinkSync(copy('b.local'))).toBe(join(tmp, 'out'));
  });

  it('are saved when git sets uncommitted changes aside, hidden or not', () => {
    // A folder and a file from the last sync, each replaced here by the other kind.
    mine({ 'x.local.d': 'mine\n', f: null, 'f/new': 'mine\n', '.gitignore': '*.local*\n' });
    theirs({ 'open.md': 'theirs\n', 'x.local.d': null });
    pull();
    expect(copies()).toEqual(['f/new', 'x.local.d']);
    expect(said()).toContain('replaced or removed 2 files');
  });

  it('do not include a changed file in git, which an ordinary pull keeps', () => {
    theirs({ f: '1\n2\n3\n4\n5\n' });
    w.rebase();
    mine({ f: '1\n2\n3\n4\nmine\n' });
    theirs({ f: 'theirs\n2\n3\n4\n5\n' });
    pull();
    expect(readFileSync(join(w.repo, DIR, 'f'), 'utf8')).toBe('theirs\n2\n3\n4\nmine\n');
    expect(copies()).toEqual([]);
    expect(said()).toBe('');
  });

  it('are saved when a local commit is applied again that has one with its name', () => {
    mine({ 'a.local': 'once shared\n' });
    g(['add', '-f', '-A'], w.repo);
    w.commit();
    g(['rm', '-q', '--cached', `${DIR}/a.local`], w.repo);
    g(['commit', '-q', '-m', 'private'], w.repo);
    mine({ 'a.local': 'mine\n' });
    theirs({ 'open.md': 'theirs\n' });
    pull();
    expect(copies()).toEqual(['a.local']);
    expect(existsSync(join(w.repo, DIR, 'open.md'))).toBe(true);
  });

  it('are named also when the rebase stops halfway', () => {
    mine({ f: 'mine\n' });
    w.commit();
    mine({ 'a.local': 'mine\n' });
    theirs({ f: 'theirs\n', 'a.local': 'theirs\n' });
    expect(() => rebaseBeforePush(w.repo, false, TS)).toThrow(/rebase failed/);
    expect(existsSync(join(w.repo, '.git', 'rebase-merge'))).toBe(true);
    expect(copies()).toEqual(['a.local']);
    expect(said()).toContain(`${DIR}/a.local`);
  });

  it('stop the command when they cannot be saved', () => {
    mine({ 'a.local': 'mine\n' });
    theirs({ 'a.local': 'theirs\n' });
    applyFiles(backups(), { [TS]: 'not a folder\n' });
    expect(() => rebaseBeforePush(w.repo, false, TS)).toThrow(/git changed none of them/);
    expect(readFileSync(join(w.repo, DIR, 'a.local'), 'utf8')).toBe('mine\n');
    expect(said()).toBe('');
  });

  it('leave no copy or message when git refuses to replace them', () => {
    mine({ 'open.md': 'mine\n' });
    theirs({ 'open.md': 'theirs\n' });
    expect(pull).toThrow();
    expect(existsSync(join(backups(), TS))).toBe(false);
    expect(said()).toBe('');
  });

  it('are found under another case, for disks that ignore it', () => {
    mine({ 'A.local': 'mine\n' });
    theirs({ 'a.LOCAL': 'theirs\n' });
    g(['fetch', '-q'], w.repo);
    // What git does on such a disk.
    savingReplaced(w.repo, TS, ['@{u}'], () => mine({ 'A.local': 'theirs\n' }));
    expect(copies()).toEqual(['A.local']);
  });

  it('include a whole git repo in a hidden folder', () => {
    const nested = join(w.repo, DIR, 'priv', 'nested');
    mkdirSync(nested, { recursive: true });
    gitInit(nested);
    makeCommit(nested, 'n', 'x', 'init');
    theirs({ priv: 'theirs\n' });
    pull();
    expect(copies()).toEqual(expect.arrayContaining(['priv/nested/n', 'priv/nested/.git/HEAD']));
  });

  it('are saved also when only the fetch knows what comes in', () => {
    mine({ 'a.local': 'mine\n', 'b.local': 'mine\n' });
    theirs({ 'b.local': 'other branch\n' });
    g(['branch', 'x', 'main'], w.origin);
    theirs({ 'a.local': 'theirs\n', 'b.local': null });
    // This clone tracks no branch of the remote, as `@{u}` would need.
    g(['config', 'remote.origin.fetch', '+refs/heads/x*:refs/remotes/origin/x*'], w.repo);
    g(['update-ref', '-d', 'refs/remotes/origin/main'], w.repo);
    let atPull: string[] = [];
    pullSaving(w.repo, TS, PULL, (args) => {
      atPull = copies();
      g(args, w.repo);
    });
    expect(atPull).toEqual(['a.local']);
    expect(copies()).toEqual(['a.local']);
  });

  it('does not send again what another machine took out of the history', () => {
    theirs({ secret: 'x\n' });
    w.rebase();
    mine({ new: 'mine\n' });
    w.commit();
    g(['reset', '-q', '--hard', 'HEAD~1'], w.other);
    makeCommit(w.other, 'open', 'x', 'other');
    g(['push', '-q', '-f', 'origin', 'main'], w.other);
    // Without a reflog, only the first fetch still sees where the remote branch was.
    g(['config', 'core.logAllRefUpdates', 'false'], w.repo);
    rmSync(join(w.repo, '.git', 'logs'), { recursive: true });
    pull();
    expect(gitOut(['ls-tree', '-r', '--name-only', 'HEAD', `${DIR}/`], w.repo)).not.toContain(
      'secret',
    );
    expect(existsSync(join(w.repo, DIR, 'new'))).toBe(true);
  });

  it.each(['merge', 'apply'])(
    'are saved before a forced pull aborts and resets (%s)',
    (backend) => {
      g(['config', 'rebase.backend', backend], w.repo);
      const extra = 'shared/extras/p/.claude';
      const inRepo = (files: Record<string, string | null>): void =>
        applyFiles(join(w.repo, extra), files);
      w.upstream({ [`${extra}/.gitignore`]: '*.key\n', [`${extra}/f`]: '1\n' });
      w.rebase();
      inRepo({ f: 'mine\n', 'before.key': 'committed\n' });
      g(['add', '-f', '-A'], w.repo);
      w.commit();
      w.upstream({ [`${extra}/f`]: 'theirs\n' });
      expect(() => w.rebase()).toThrow();
      // Private files made while the rebase waits.
      inRepo({ 'before.key': 'mine\n', 'after.key': 'mine\n' });
      g(['rm', '-q', '--cached', '-f', '--ignore-unmatch', `${extra}/before.key`], w.repo);
      // This makes ORIG_HEAD another commit than the one the rebase started from.
      g(['reset', '-q'], w.repo);
      w.upstreamEdit((clone) => {
        applyFiles(join(clone, extra), { 'after.key': 'theirs\n' });
        g(['add', '-A', '-f'], clone);
      });

      recoverForceRemote('rebase', w.repo, TS);

      for (const name of ['before.key', 'after.key']) {
        // The abort and the reset each have a backup folder of their own.
        const places = readdirSync(backups()).map((ts) => join(backups(), ts, 'repo', extra, name));
        const [saved, ...more] = places.filter((path) => existsSync(path));
        expect(more).toEqual([]);
        expect(lstatSync(saved).isFile()).toBe(true);
        expect(readFileSync(saved, 'utf8')).toBe('mine\n');
        expect(said()).toContain(`${extra}/${name}`);
      }
    },
  );

  // Other systems refuse such a name.
  it.skipIf(process.platform !== 'linux')('stop the command only at the same name in bytes', () => {
    const put = (root: string, byte: number, text: string): void => {
      const dir = Buffer.from(`${join(root, DIR)}/`);
      writeFileSync(Buffer.concat([dir, Buffer.from([byte]), Buffer.from('.local')]), text);
    };
    const send = (byte: number): void =>
      w.upstreamEdit((clone) => {
        put(clone, byte, 'theirs\n');
        g(['add', '-A', '-f'], clone);
      });
    put(w.repo, 0xff, 'mine\n');
    send(0xfe);
    pull();
    expect(said()).toBe('');
    // What the bad byte reads back as. This other file must not be saved in its place.
    mine({ '\ufffd.local': 'mine\n' });
    send(0xff);
    expect(pull).toThrow(/is not valid UTF-8\)\. nomad stopped before that/);
  });

  it('are compared to the end when large', () => {
    const large = 'x'.repeat(3 << 20);
    mine({ 'a.local': large, 'b.local': large });
    savingReplaced(w.repo, TS, ['HEAD'], () => undefined);
    theirs({ 'a.local': `${large.slice(1)}y`, 'b.local': large });
    pull();
    expect(copies()).toEqual(['a.local']);
  });

  it.skipIf(process.platform === 'win32')('count as replaced when they cannot be read', () => {
    mine({ 'priv/in': 'mine\n' });
    theirs({ 'priv/in': 'theirs\n' });
    g(['fetch', '-q'], w.repo);
    savingReplaced(w.repo, TS, ['@{u}'], () => {
      mine({ priv: null });
      symlinkSync('priv', join(w.repo, DIR, 'priv'));
    });
    expect(said()).toContain('replaced or removed 1 file');
  });

  it('do not fail the command when a copy nobody needs is already gone', () => {
    mine({ 'a.local': 'mine\n', 'b.local': 'mine\n' });
    theirs({ 'a.local': 'theirs\n', 'b.local': 'theirs\n' });
    g(['fetch', '-q'], w.repo);
    const step = (): void => {
      mine({ 'a.local': 'theirs\n' });
      rmSync(copy('b.local'));
      mkdirSync(copy('b.local'));
    };
    savingReplaced(w.repo, TS, ['@{u}'], step);
    expect(copies()).toEqual(['a.local']);
  });

  it('stop the command when git does not say what comes in', () => {
    mine({ 'a.local': 'mine\n' });
    rmSync(join(w.repo, '.git', 'FETCH_HEAD'), { force: true });
    mkdirSync(join(w.repo, '.git', 'FETCH_HEAD'));
    const step = vi.fn();
    expect(() => savingReplaced(w.repo, TS, ['FETCH_HEAD'], step)).toThrow(
      /git changed none of them/,
    );
    expect(step).not.toHaveBeenCalled();
  });

  it('are not looked for in a commit that does not exist', () => {
    writeFileSync(join(w.repo, 'top'), 'x\n');
    const step = vi.fn();
    rmSync(join(w.repo, '.git', 'FETCH_HEAD'), { force: true });
    savingReplaced(w.repo, TS, ['gone', 'FETCH_HEAD'], step);
    expect(step).toHaveBeenCalledOnce();
    expect(existsSync(backups())).toBe(false);
  });
});
