import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitInit, gitOut, makeCommit } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import { section } from '../render/output-tree.ts';
import { reportRebaseClean } from './doctor/checks/git-state.ts';
import { readPushStatus, reportHeld, stageAll, wouldHold } from './held-files.ts';
import { rebaseHolding } from './held-rebase.ts';
import { recoverForceRemote } from './pull/recovery.ts';
import { repoExecOpts, stageForScan } from './push/gitleaks.stage.ts';
import type { PreviewOpts } from './push/preview.ts';
import type { PushState } from './push/sections.ts';
import { runDryRunPreview } from './push/steps.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DIR = 'shared/commands';

describe('held files', () => {
  let tmp: string;
  let w: SyncedWorld;

  /** Hide `rules` in the shared folder, with `files` there on this machine only. */
  const hide = (rules: string, files: string[]): void => {
    w.upstream({ [`${DIR}/.gitignore`]: rules });
    w.rebase();
    applyFiles(join(w.repo, DIR), Object.fromEntries(files.map((file) => [file, 'x\n'])));
  };
  const expose = (rules: string | null = null): void =>
    w.upstream({ [`${DIR}/.gitignore`]: rules });
  const rebase = (shared: string[] = []): void => rebaseHolding(w.repo, shared, w.rebase);
  const staged = (): string[] => {
    const out = gitOut(['diff', '--cached', '--name-only', '-z', '--no-renames'], w.repo);
    return out.split('\0').filter(Boolean);
  };
  const list = (): string => join(w.repo, '.git', 'info', 'nomad-private');
  const held = (): string[] => readPushStatus(w.repo).entries;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-held-'));
    w = makeSyncedWorld(tmp);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  const plain = ['a b.md', '#x', '!x', '[a].md', 'ü.md', '\ufffd.md'];
  const posixOnly = [
    ':(top)x',
    '*',
    '?',
    '"q"',
    ' lead',
    'tail ',
    'two\nlines',
    'tab\t',
    'cr\r',
    '\\n',
  ];
  const odd = process.platform === 'win32' ? plain : [...plain, ...posixOnly];

  it('holds files with odd names, also on later runs, and sends the rest', () => {
    hide('*\n!.gitignore\n', odd);
    expose();
    rebase();
    rebase();
    applyFiles(join(w.repo, DIR), { 'open.md': 'x\n' });

    stageAll(w.repo);

    expect(staged()).toEqual([`${DIR}/open.md`]);
    expect(held().sort()).toEqual(odd.map((name) => `${DIR}/${name}`).sort());
  });

  it('sends a file once its line is gone', () => {
    hide('*.key\n', ['a.key', 'b.key']);
    expose();
    rebase();
    // As an editor on Windows saves it.
    writeFileSync(list(), `\ufeff${DIR}/b.key\r\n`);
    rebase();
    stageAll(w.repo);
    expect(staged()).toEqual([`${DIR}/a.key`]);
  });

  it('works in a linked work tree', () => {
    const tree = join(tmp, 'tree');
    g(['worktree', 'add', '-q', '-b', 'side', tree], w.repo);
    applyFiles(tree, { [`${DIR}/.gitignore`]: '*.key\n', [`${DIR}/a.key`]: 'x\n' });
    rebaseHolding(tree, [], () => applyFiles(tree, { [`${DIR}/.gitignore`]: null }));
    expect(readPushStatus(tree).entries).toEqual([`${DIR}/a.key`]);
  });

  it('holds a whole folder, with files added later and a git repo in it', () => {
    hide('priv/\n', ['priv/a']);
    mkdirSync(join(w.repo, DIR, 'priv', 'nested'));
    gitInit(join(w.repo, DIR, 'priv', 'nested'));
    makeCommit(join(w.repo, DIR, 'priv', 'nested'), 'f', 'x', 'init');
    expose('priv/*\n!priv/a\n');
    rebase();
    expose();
    rebase();
    applyFiles(join(w.repo, DIR), { 'priv/later': 'x\n' });

    stageAll(w.repo);

    expect(staged()).toEqual([]);
    expect(held()).toEqual([`${DIR}/priv/`]);
    // A file of that folder in git still goes out.
    g(['add', '-f', `${DIR}/priv/a`], w.repo);
    g(['commit', '-q', '-m', 'share'], w.repo);
    applyFiles(join(w.repo, DIR), { 'priv/a': 'new\n' });
    stageAll(w.repo);
    expect(staged()).toEqual([`${DIR}/priv/a`]);
    const asked = ['priv/a', 'priv/b', 'open'].map((name) => `${DIR}/${name}`);
    expect(wouldHold(w.repo, asked)).toEqual([`${DIR}/priv/b`]);
  });

  it('shares a folder with one deleted line, also after its files were listed first', () => {
    hide('priv/\n', ['priv/a', 'priv/b']);
    expose('priv/*\n!priv/a\n');
    rebase();
    expose();
    rebase();
    expect(readFileSync(list(), 'utf8')).toBe(`${DIR}/priv/\n`);
    writeFileSync(list(), '');
    stageAll(w.repo);
    expect(staged()).toEqual([`${DIR}/priv/a`, `${DIR}/priv/b`]);
  });

  it.each([null, '*.key\n!a.key\n'])('does not hold what the user exposes here (%j)', (rules) => {
    hide('*.key\n', ['a.key']);
    applyFiles(join(w.repo, DIR), { '.gitignore': rules });
    rebase();
    stageAll(w.repo);
    expect(staged()).toContain(`${DIR}/a.key`);
  });

  it('leaves out copies whose rule the user removed at their source', () => {
    hide('priv/\n*.key\n', ['priv/mine', 'priv/open', 'open.key']);
    expose();
    rebase([`${DIR}/priv/open`, `${DIR}/open.key`]);
    expect(held()).toEqual([`${DIR}/priv/mine`]);
  });

  it('forgets nothing when the rebase stops halfway', () => {
    hide('*.key\n', ['a.key']);
    const marker = join(w.repo, '.git', 'rebase-merge');
    const stop = (): void => {
      mkdirSync(marker);
      throw new Error('stopped');
    };
    expect(() => rebaseHolding(w.repo, [], stop)).toThrow('stopped');
    rmSync(marker, { recursive: true });
    // The user finishes it by hand, which brings the change.
    expose();
    w.rebase();
    rebase();
    expect(held()).toEqual([`${DIR}/a.key`]);
  });

  it('holds nothing after a rebase that changed nothing', () => {
    hide('*.key\n', ['a.key']);
    const offline = (): void => {
      throw new Error('offline');
    };
    expect(() => rebaseHolding(w.repo, [], offline)).toThrow('offline');
    applyFiles(join(w.repo, DIR), { '.gitignore': null });
    expect(held()).toEqual([]);
  });

  it('unstages a held file, also for the scan, and lets one in a commit go', () => {
    hide('*.key\n', ['a.key', 'b.key']);
    expose();
    rebase();
    g(['add', `${DIR}/a.key`], w.repo);
    g(['add', '-N', `${DIR}/b.key`], w.repo);
    stageForScan({ cwd: w.repo });
    expect(staged()).toEqual([]);

    g(['add', `${DIR}/a.key`], w.repo);
    g(['commit', '-q', '-m', 'share'], w.repo);
    rebase();
    applyFiles(join(w.repo, DIR), { 'a.key': 'new\n' });
    stageAll(w.repo);
    expect(staged()).toEqual([`${DIR}/a.key`]);
    expect(held()).toEqual([`${DIR}/b.key`]);
  });

  it('holds what the reset of a forced pull exposes', () => {
    const extra = 'shared/extras/p/.claude';
    w.upstream({ [`${extra}/.gitignore`]: '*.key\n', [`${extra}/f`]: '1\n' });
    w.rebase();
    applyFiles(join(w.repo, extra), { 'a.key': 'x\n', f: 'mine\n' });
    w.commit();
    w.upstream({ [`${extra}/.gitignore`]: null, [`${extra}/f`]: 'theirs\n' });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    expect(() => w.rebase()).toThrow();

    recoverForceRemote('rebase', w.repo);

    expect(held()).toEqual([`${extra}/a.key`]);
  });

  it('notes private files also when a forced pull refuses, as the user then resets by hand', () => {
    hide('*.key\n', ['a.key']);
    applyFiles(join(w.repo, DIR), { f: 'mine\n' });
    w.commit();
    w.upstream({ [`${DIR}/f`]: 'theirs\n', [`${DIR}/.gitignore`]: null });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(() => w.rebase()).toThrow();
    expect(() => recoverForceRemote('rebase', w.repo)).toThrow(
      /force-remote refused[^]*so they are not saved yet/,
    );
    g(['reset', '-q', '--hard', 'origin/main'], w.repo);
    expect(held()).toEqual([`${DIR}/a.key`]);
  });

  it('leaves held files out of the index the scan uses, whatever a hook sets for git', () => {
    hide('*.key\n', ['a.key']);
    expose();
    rebase();
    g(['add', '-A'], w.repo);
    vi.stubEnv('GIT_INDEX_FILE', join(tmp, 'other-index'));
    stageForScan(repoExecOpts(w.repo));
    vi.stubEnv('GIT_INDEX_FILE', undefined);
    expect(staged()).toEqual([]);
  });

  it('leaves held files out of the scan of a dry run', async () => {
    const extra = 'shared/extras/p/.planning';
    const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.planning'] } };
    w.upstream({ [`${extra}/.gitignore`]: '*.key\n' });
    w.rebase();
    applyFiles(join(w.repo, extra), { 'a.key': 'x\n' });
    w.upstream({ [`${extra}/.gitignore`]: null });
    rebase();
    applyFiles(join(w.proj, '.planning'), { 'a.key': 'x\n' });
    // Loaded now, as it reads the host name once.
    const { previewPushLeaks } = await import('./push/preview.ts');
    expect(previewPushLeaks(map).verdictRow).toContain('nothing to scan');
  });

  it('keeps doctor from calling a held file an uncommitted change', () => {
    hide('*.key\n', ['a.key']);
    expose();
    rebase();
    vi.stubEnv('NOMAD_REPO', w.repo);
    const s = section('Repo');
    reportRebaseClean(s);
    expect(s.items).toEqual([]);
  });

  it('re-stages without held files after leak recovery', async () => {
    hide('*.key\n', ['a.key']);
    expose();
    rebase();
    const { resolveLeakFindings } = await import('./push/recovery/recovery.ts');
    const verdict = { leak: true, verdictRow: '', recovery: null, findings: [] };
    const scanVerdict = (): typeof verdict => {
      expect(staged()).toEqual([]);
      return { ...verdict, leak: false };
    };
    const map = { projects: {} };
    await resolveLeakFindings(verdict, 'ts', map, { redactAll: true, scanVerdict });
    expect.assertions(1);
  });

  it('names held files and escapes them', () => {
    const said = vi.spyOn(console, 'error').mockReturnValue(undefined);
    const entries = ['a\u001b.key', 'priv/'];
    reportHeld(w.repo, { status: '', paths: [], taken: [], entries }, false);
    const text = String(said.mock.calls[0]?.[0]);
    expect(text).toContain('did not send 2 private files or folders');
    expect(text).not.toContain('a\u001b');

    reportHeld(w.repo, { status: '', paths: [], taken: [], entries: ['a.key'] }, true);
    expect(String(said.mock.calls[1]?.[0])).toContain('would not send 1 private file or folder');
    reportHeld(w.repo, { status: '', paths: [], taken: [], entries: [] }, true);
    expect(said).toHaveBeenCalledTimes(2);
  });

  it('leaves a held file the user staged out of the dry run', () => {
    hide('*.key\n', ['a.key']);
    expose();
    rebase();
    applyFiles(join(w.repo, DIR), { 'open.md': 'x\n' });
    g(['add', '-A'], w.repo);
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    const st = {
      dryRun: true,
      remap: { unmapped: 0, collisions: 0, wouldPush: [] },
      extras: { unmapped: 0, skipped: 0, wouldPush: [] },
      globalConfig: [],
    } as unknown as PushState;
    runDryRunPreview(st, null, w.repo, {} as PreviewOpts);
    expect(st.globalConfig.map(({ path }) => path)).toEqual([`${DIR}/open.md`]);
  });

  it('stops when the list or git cannot be read', () => {
    writeFileSync(list(), '"broken\n');
    expect(() => stageAll(w.repo)).toThrow(/list of files nomad keeps private/);
    expect(readFileSync(list(), 'utf8')).toBe('"broken\n');
    vi.stubEnv('NOMAD_REPO', w.repo);
    const s = section('Repo');
    reportRebaseClean(s);
    expect(s.items.join()).toContain('list of files nomad keeps private');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    for (const [name, encoding] of [
      ['shared/a', 'utf16le'],
      ['shared/\u00fc', 'latin1'],
    ] as const) {
      writeFileSync(list(), Buffer.from(`${name}\n`, encoding));
      expect(() => stageAll(w.repo)).toThrow(/list of files nomad keeps private/);
    }
    rmSync(list());
    writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
    const rebaseStep = vi.fn();
    expect(() => rebaseHolding(w.repo, [], rebaseStep)).toThrow(/Nothing was sent/);
    expect(rebaseStep).not.toHaveBeenCalled();
  });

  // Other systems refuse such a name.
  it.skipIf(process.platform !== 'linux')('stops at a name it cannot pass to git', () => {
    hide('*.key\n', []);
    const dir = Buffer.from(join(w.repo, DIR) + '/');
    writeFileSync(Buffer.concat([dir, Buffer.from([0xff]), Buffer.from('.key')]), 'x\n');
    expose();
    rebase();
    expect(() => stageAll(w.repo)).toThrow(/not valid UTF-8/);
    expect(staged()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('stops when the list is a link to nothing', () => {
    symlinkSync(join(tmp, 'gone'), list());
    expect(() => stageAll(w.repo)).toThrow(/list of files nomad keeps private/);
  });

  it('says in doctor why git cannot find the list', () => {
    const repo = join(tmp, 'moved');
    applyFiles(repo, { '.git': 'gitdir: /gone\n' });
    vi.stubEnv('NOMAD_REPO', repo);
    const s = section('Repo');
    reportRebaseClean(s);
    process.exitCode = undefined;
    expect(s.items.join()).toContain('are private (fatal: ');
    expect(s.items.join()).not.toContain('Command failed');
  });

  it('only rebases where there is no git repo', () => {
    const rebaseStep = vi.fn();
    rebaseHolding(tmp, [], rebaseStep);
    expect(rebaseStep).toHaveBeenCalledOnce();
  });
});
