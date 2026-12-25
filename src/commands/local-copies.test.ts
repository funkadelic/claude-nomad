import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { g, gitInit, gitOut } from '../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const EXTRAS = 'shared/extras/p';
const RULES = '*.private\nmemory/\nCLAUDE.md\n';

let tmp: string;
let w: SyncedWorld;
let sessions: string;
let said: string[];

/** The list of private files after a rebase that brings `files` from another machine. */
const holdWhile = async (files: Record<string, string | null>): Promise<string[]> => {
  w.upstream(files);
  const { rebaseHolding } = await import('./held-rebase.ts');
  rebaseHolding(w.repo, [], w.rebase);
  return held();
};
const held = async (): Promise<string[]> => (await import('./held-files.ts')).readList(w.repo);
/** Write the map with the extras of project `p`, and `rules` in the root of the sync repo. */
const setUp = (rules: string, more: Record<string, string | null> = {}): void => {
  const projects = {
    p: { 'test-host': w.proj },
    later: { 'test-host': 'TBD' },
    empty: { 'test-host': join(tmp, 'empty') },
  };
  const map = { projects, extras: { p: ['.claude', '.planning', 'CLAUDE.md'] } };
  w.upstream({ 'path-map.json': JSON.stringify(map), '.gitignore': rules, ...more });
  w.rebase();
};

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-local-'));
  w = makeSyncedWorld(tmp);
  const { encodePath } = await import('../core/utils.json.ts');
  sessions = join(w.home, '.claude', 'projects', encodePath(w.proj));
  said = [];
  vi.spyOn(console, 'error').mockImplementation((text: unknown) => void said.push(String(text)));
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.doUnmock('../sync/remap.size.ts');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

/** Put a private and an open file in each folder push copies. */
const fill = (): void => {
  applyFiles(join(w.home, '.claude', 'skills', 'x'), { 'n.private': 'x\n', 'open.md': 'x\n' });
  applyFiles(w.proj, {
    '.claude/a/n.private': 'x\n',
    '.planning/n.private': 'x\n',
    '.planning/open.md': 'x\n',
    'CLAUDE.md': 'x\n',
  });
  applyFiles(sessions, { 'open.jsonl': '{}\n', 'memory/MEMORY.md': 'x\n', 'other.private': 'x\n' });
};
const PRIVATE = [
  `${EXTRAS}/.claude/a/n.private`,
  `${EXTRAS}/.planning/n.private`,
  `${EXTRAS}/CLAUDE.md`,
  'shared/projects/p/memory/',
  'shared/skills/x/n.private',
];

it.each([null, '*.other\n'])('holds new files of every kind when a rule goes (%j)', async (now) => {
  setUp(RULES);
  fill();
  expect((await holdWhile({ '.gitignore': now })).sort()).toEqual(PRIVATE);

  const { reportHeld, readPushStatus, stageAll } = await import('./held-files.ts');
  reportHeld(w.repo, readPushStatus(w.repo), true);
  expect(said.join()).toContain('would not send 5 private files or folders');
  for (const path of PRIVATE) expect(said.join()).toContain(path);

  // As push copies them later, with a file added to the hidden folder since.
  const files = [...PRIVATE.map((path) => path.replace(/\/$/, '/new.md')), 'shared/skills/x/o.md'];
  applyFiles(w.repo, Object.fromEntries(files.map((path) => [path, 'x\n'])));
  stageAll(w.repo);
  expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('shared/skills/x/o.md');
});

it('lists nothing while the rules still hide the files, or never did', async () => {
  setUp(RULES);
  fill();
  expect(await holdWhile({ '.gitignore': `${RULES}more\n` })).toEqual([]);
  setUp('');
  expect(await holdWhile({ '.gitignore': '*.log\n' })).toEqual([]);
});

it('lists nothing when the user removes the rule on this machine', async () => {
  setUp(RULES);
  fill();
  applyFiles(w.repo, { '.gitignore': null });
  expect(await holdWhile({ 'shared/other.md': 'x\n' })).toEqual([]);
});

it('does not hold a file that is in git', async () => {
  setUp(RULES);
  fill();
  applyFiles(w.repo, { [`${EXTRAS}/CLAUDE.md`]: 'x\n' });
  g(['add', '-f', `${EXTRAS}/CLAUDE.md`], w.repo);
  g(['commit', '-q', '-m', 'share'], w.repo);
  expect(await holdWhile({ '.gitignore': null })).not.toContain(`${EXTRAS}/CLAUDE.md`);
});

it('leaves a file to the .gitignore beside it here, unless a pull or an old copy needs the list', async () => {
  const rules = { '.gitignore': '*.mine\n', 'a.mine': 'x\n', 'b.mine': 'x\n' };
  const inRepo = ['.claude', '.planning'].map((name) => `${EXTRAS}/${name}/.gitignore`);
  setUp('', Object.fromEntries(inRepo.map((path) => [path, '*.mine\n'])));
  for (const name of ['.claude', '.planning']) applyFiles(join(w.proj, name), rules);
  applyFiles(w.repo, { [`${EXTRAS}/.claude/b.mine`]: 'x\n' });
  const list = await holdWhile(Object.fromEntries(inRepo.map((path) => [path, null])));
  // A pull removes the unchanged .planning/.gitignore here too.
  const wanted = ['.claude/b.mine', '.planning/a.mine', '.planning/b.mine'];
  expect(list.sort()).toEqual(wanted.map((path) => `${EXTRAS}/${path}`));
});

it('holds a hidden file of a shared folder on native Windows', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('USERPROFILE', w.home);
  vi.stubEnv('TEMP', tmp);
  setUp(RULES, { 'shared/commands/a.md': 'x\n' });
  applyFiles(join(w.home, '.claude', 'commands'), { 'n.private': 'x\n' });
  expect(await holdWhile({ '.gitignore': null })).toEqual(['shared/commands/n.private']);
});

it('uses the spelling git has where the disk ignores case', async () => {
  setUp(RULES, { 'shared/skills/Tool/a.md': 'x\n' });
  const skills = join(w.home, '.claude', 'skills');
  applyFiles(skills, { 'tool/n.private': 'x\n' });
  vi.resetModules();
  vi.doMock('node:fs', asOneFolder(join(skills, 'Tool'), join(skills, 'tool')));
  expect(await holdWhile({ '.gitignore': null })).toEqual(['shared/skills/Tool/n.private']);
});

it('looks in a linked memory folder like push, and past a broken link', async () => {
  setUp(RULES);
  applyFiles(tmp, { 'elsewhere/n.md': 'x\n' });
  mkdirSync(sessions, { recursive: true });
  symlinkSync(join(tmp, 'elsewhere'), join(sessions, 'memory'), 'junction');
  expect(await holdWhile({ '.gitignore': '*.private\n' })).toEqual(['shared/projects/p/memory/']);

  symlinkSync(join(tmp, 'gone'), join(sessions, 'broken'), 'junction');
  symlinkSync(sessions, join(sessions, 'loop'), 'junction');
  applyFiles(sessions, { 'sub/n.private': 'x\n', 'memory/n.private': 'x\n' });
  setUp('*.private\n');
  applyFiles(w.repo, { '.git/info/nomad-private': null });
  const list = await holdWhile({ '.gitignore': null });
  const names = ['memory/n.private', 'sub/n.private'];
  expect(list).toEqual(names.map((name) => `shared/projects/p/${name}`));
});

/** Change the map as another machine would. */
const mapOf = (name: string, extras: string[]): string =>
  JSON.stringify({ projects: { [name]: { 'test-host': w.proj } }, extras: { [name]: extras } });

it.each(['{', null])('checks the files again once the map is repaired (%j)', async (broken) => {
  setUp(RULES);
  fill();
  const { rebaseHolding } = await import('./held-rebase.ts');
  const map = readFileSync(join(w.repo, 'path-map.json'), 'utf8');
  w.upstream({ 'path-map.json': broken, '.gitignore': null });
  // A pull goes on, but no push may.
  rebaseHolding(w.repo, [], w.rebase);
  const stop = (): void => rebaseHolding(w.repo, [], w.rebase, true);
  expect(stop).toThrow(/path-map\.json[^]*Nothing was sent\. Repair path-map\.json/);
  // The rule went two runs ago.
  expect((await holdWhile({ 'path-map.json': map })).sort()).toEqual(PRIVATE);
  expect(stop).not.toThrow();
});

it('holds files whose folder the same change starts to sync', async () => {
  setUp(RULES, { 'path-map.json': mapOf('p', []) });
  fill();
  const list = await holdWhile({
    '.gitignore': null,
    'path-map.json': mapOf('p', ['.planning', 'CLAUDE.md']),
  });
  expect(list).toEqual(expect.arrayContaining([`${EXTRAS}/.planning/n.private`]));
});

it('follows a project to its new name, with the copies it has in the sync repo', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null });
  // As the last push left them: one as it is here, one older.
  applyFiles(w.repo, {
    [PRIVATE[1]]: 'x\n',
    [PRIVATE[2]]: 'old\n',
    [`${PRIVATE[3]}MEMORY.md`]: 'x\n',
  });
  const list = await holdWhile({ 'path-map.json': mapOf('q', ['.planning', 'CLAUDE.md']) });
  expect(list).toEqual(
    expect.arrayContaining([
      'shared/extras/q/.planning/n.private',
      'shared/extras/q/CLAUDE.md',
      'shared/projects/q/memory/',
      // It still protects the older copy.
      PRIVATE[2],
    ]),
  );
  expect(list).not.toContain(PRIVATE[1]);
  expect(list).not.toContain(PRIVATE[3]);
  expect(existsSync(join(w.repo, PRIVATE[1]))).toBe(false);
  expect(existsSync(join(w.repo, PRIVATE[2]))).toBe(true);
});

it('keeps the old name as well while this machine still syncs the project under it', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null });
  const at = { 'test-host': w.proj };
  const map = { projects: { p: at, q: at }, extras: { p: ['.planning'], q: ['.planning'] } };
  const list = await holdWhile({ 'path-map.json': JSON.stringify(map) });
  for (const name of ['p', 'q'])
    expect(list).toContain(`shared/extras/${name}/.planning/n.private`);
});

/** Their file for every private one of `fill`. */
const theirs = (text: string): Record<string, string> =>
  Object.fromEntries(PRIVATE.map((path) => [path.replace(/\/$/, '/MEMORY.md'), text]));

it('sends neither a private file nor anything in place of one of that name', async () => {
  setUp(RULES);
  fill();
  const names = Object.keys(theirs(''));
  const list = await holdWhile({ '.gitignore': null, ...theirs('theirs\n') });
  expect(list).toEqual(expect.arrayContaining(names));
  const { putBackTaken, readPushStatus, reportHeld, stageAll, wouldHold } =
    await import('./held-files.ts');
  expect(wouldHold(w.repo, names)).toEqual(names);

  // As a push that stopped halfway leaves it, and as the next one goes on.
  applyFiles(w.repo, theirs('x\n'));
  stageAll(w.repo);
  expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('');
  putBackTaken(w.repo);
  expect(readFileSync(join(w.repo, names[0]), 'utf8')).toBe('theirs\n');

  // It stays so, also when their version changes.
  expect(await holdWhile(theirs('new\n'))).toEqual(expect.arrayContaining(names));
  reportHeld(w.repo, readPushStatus(w.repo), true);
  expect(said.join()).toContain('would not send 5 private files or folders because another');
  expect(said.join()).not.toContain('no longer hides');
});

it('neither copies such a file nor says that it replaced the other one', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null, ...theirs('theirs\n') });
  const { takenPaths } = await import('./held-files.ts');
  const { remapPush } = await import('../sync/remap.ts');
  const { syncSkillsPush } = await import('../sync/skills-sync.ts');
  const { readSynced } = await import('../sync/synced-state.ts');
  const { reportPush } = await import('../sync/synced-report.ts');
  const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
  const synced = readSynced(w.repo);
  synced.held = new Set(takenPaths(w.repo));

  remapPush('ts', { synced });
  syncSkillsPush('ts', { synced });
  reportPush(synced);

  const paths = Object.keys(theirs('')).filter((path) => !path.startsWith('shared/extras'));
  for (const path of paths) expect(readFileSync(join(w.repo, path), 'utf8')).toBe('theirs\n');
  expect(existsSync(join(w.repo, 'shared/projects/p/open.jsonl'))).toBe(true);
  expect(`${said.join()}${log.mock.calls.join()}`).not.toMatch(/MEMORY\.md|n\.private/);
});

it('lets a file go once a pull replaced it with the shared one, and names it', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null, ...theirs('theirs\n') });
  const { releaseReplaced } = await import('./held-rebase.ts');
  releaseReplaced(w.repo, 'ts');
  expect(said).toEqual([]);

  applyFiles(w.proj, { 'CLAUDE.md': 'theirs\n' });
  releaseReplaced(w.repo, 'ts');
  expect(said.join()).toContain(`same name: ${EXTRAS}/CLAUDE.md. Your version is in`);
  expect(await held()).not.toContain(`${EXTRAS}/CLAUDE.md`);
  // A change to it is an ordinary one now.
  applyFiles(w.proj, { 'CLAUDE.md': 'mine\n' });
  expect(await holdWhile({ 'shared/other.md': 'x\n' })).not.toContain(`${EXTRAS}/CLAUDE.md`);

  applyFiles(w.repo, { '.git/info/nomad-private': 'shared/none\n' });
  releaseReplaced(w.repo, 'ts');
  expect(await held()).toEqual(['shared/none']);
});

it('clears held copies out of the way of a pull, and puts them back if it fails', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null });
  applyFiles(w.repo, theirs('x\n'));
  w.upstream(theirs('theirs\n'));
  const { pullSaving } = await import('./save-replaced.ts');
  const run =
    (isFailing: boolean) =>
    (args: string[]): void => {
      if (isFailing && args[0] === 'pull') throw new Error('refused');
      g(args, w.repo);
    };
  const claude = join(w.repo, `${EXTRAS}/CLAUDE.md`);
  expect(() => pullSaving(w.repo, 'ts', ['pull', '--rebase'], run(true))).toThrow('refused');
  expect(readFileSync(claude, 'utf8')).toBe('x\n');

  // One differs from the file here, so its content is worth a word.
  applyFiles(w.repo, { [`${EXTRAS}/CLAUDE.md`]: 'other\n' });
  pullSaving(w.repo, 'ts', ['pull', '--rebase'], run(false));
  expect(readFileSync(claude, 'utf8')).toBe('theirs\n');
  expect(said.join()).toContain('git replaced or removed 1 file');
});

it('leaves out lines of the list that lead out of the sync repo', async () => {
  setUp(RULES);
  applyFiles(tmp, { 'outside/.gitignore': '*\n' });
  const lines = ['../outside/x', 'shared/../../../x', '/', 'shared/a.md'];
  applyFiles(w.repo, { '.git/info/nomad-private': `${lines.join('\n')}\n` });
  expect(await held()).toEqual(['shared/a.md']);
  expect(await holdWhile({ 'shared/other.md': 'x\n' })).toEqual(['shared/a.md']);
});

it('knows a name by either form of an accent', async () => {
  setUp(RULES);
  // As macOS can store it, while git there has the other form.
  applyFiles(w.proj, { '.planning/e\u0301.private': 'x\n', '.planning/a\u0301.private': 'x\n' });
  await holdWhile({ '.gitignore': null, [`${EXTRAS}/.planning/\u00e1.private`]: 'theirs\n' });
  expect(await held()).toContain(`${EXTRAS}/.planning/\u00e1.private`);
  applyFiles(w.repo, { [`${EXTRAS}/.planning/\u00e9.private`]: 'x\n' });
  const { stageAll } = await import('./held-files.ts');
  stageAll(w.repo);
  expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('');
});

it('goes on after a check that never finished, also when git no longer has its commit', async () => {
  setUp(RULES);
  fill();
  rmSync(join(w.repo, '.git', 'info'), { recursive: true });
  const { noteHidden } = await import('./held-rebase.ts');
  noteHidden(w.repo);
  const mark = join(w.repo, '.git', 'info', 'nomad-private-from');
  expect(readFileSync(mark, 'utf8')).toBe(gitOut(['rev-parse', 'HEAD'], w.repo));
  applyFiles(w.repo, { '.git/info/nomad-private-from': 'gone' });
  expect((await holdWhile({ '.gitignore': null })).sort()).toEqual(PRIVATE);
  expect(existsSync(mark)).toBe(false);
});

it('works in a sync repo without a commit', async () => {
  const repo = join(tmp, 'fresh');
  mkdirSync(repo);
  gitInit(repo);
  const { trackedFiles } = await import('./local-copies.ts');
  expect(trackedFiles(repo)).toEqual(new Set());
  const { rebaseHolding } = await import('./held-rebase.ts');
  rebaseHolding(repo, [], () => undefined);
  expect(existsSync(join(repo, '.git', 'info', 'nomad-private-from'))).toBe(false);
});

it('works without a path-map.json', async () => {
  setUp(RULES, { 'path-map.json': null, 'shared/skills/x/.gitignore': 'a.mine\n' });
  fill();
  applyFiles(join(w.home, '.claude', 'skills', 'x'), { '.gitignore': 'a.mine\n', 'a.mine': 'x\n' });
  const list = await holdWhile({ '.gitignore': null, 'shared/skills/x/.gitignore': null });
  expect(list).toEqual(['shared/skills/x/n.private']);
});

it.each([
  ['/x', /\(no access\)[^]*Make the folder readable/],
  ['/x\ufffd', /not valid UTF-8 \(no access\)[^]*Rename the folder/],
])('stops before the rebase at a folder it cannot list (%j)', async (path, says) => {
  setUp(RULES);
  fill();
  vi.resetModules();
  vi.doMock('../sync/remap.size.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    listFiles: () => {
      throw Object.assign(new Error('no access'), { path });
    },
  }));
  await expect(holdWhile({ '.gitignore': null })).rejects.toThrow(says);
  expect(readFileSync(join(w.repo, '.gitignore'), 'utf8')).toBe(RULES);
});
