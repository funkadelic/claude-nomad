// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import type * as nodeFs from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Manifest } from './manifest.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, isThere, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SKILLS = 'shared/skills';
const CLAUDE = 'shared/extras/p/.claude';
/** Git on native Windows may check links out as plain files. */
const onPosix = it.skipIf(process.platform === 'win32');

let tmp: string;
let w: SyncedWorld;
let said: string[];
let skills: string;
let claude: string;

const pull = async (opts: { dryRun?: boolean } = {}): Promise<void> => {
  vi.resetModules();
  said = [];
  (await import('../commands/pull/pull.ts')).runPullCore(opts);
};

const recordFile = (): string => {
  const cache = join(w.home, '.cache', 'claude-nomad');
  return join(
    cache,
    readdirSync(cache).find((name) => name.startsWith('synced'))!,
  );
};

/** The files a pull names as removed or replaced, each after a look at its backup. */
function named(): string[] {
  const lines = said.filter((line) => /removed or replaced \d/.test(line));
  return lines.flatMap((line) => {
    const [, count, list, folder] =
      /replaced (\d+) files? with changes here that were never sent: (.*)\. Copies are in (.*)\. To keep/.exec(
        line,
      )!;
    const files = list.split(', ');
    expect(files).toHaveLength(Number(count));
    const saved = readdirSync(folder, { recursive: true }).map(String);
    return files.map((file) => {
      const isSkill = file.startsWith(skills);
      const rel = relative(isSkill ? join(w.home, '.claude') : w.proj, file);
      const copy = saved.find((path) =>
        isSkill ? path === rel : path.startsWith('extras') && path.endsWith(rel),
      );
      expect(readFileSync(join(folder, copy!), 'utf8')).toBe('mine\n');
      return relative(tmp, file).replaceAll('\\', '/');
    });
  });
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-unsent-'));
  w = makeSyncedWorld(tmp);
  skills = join(w.home, '.claude', 'skills');
  claude = join(w.proj, '.claude');
  mkdirSync(join(w.home, '.claude'));
  said = [];
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void said.push(args.join(' ')));
  }
  const names = ['SKILL.md', 'a.md', 'b.md', 'c.md', 'd.md', 'e.md'];
  w.upstream(
    Object.fromEntries(
      [`${SKILLS}/x`, `${CLAUDE}/commands`].flatMap((dir) =>
        names.map((name) => [`${dir}/${name}`, `${name}\n`]),
      ),
    ),
  );
  await pull();
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const EDITS = {
  'a.md': 'mine\n',
  'b.md': 'mine\n',
  'c.md': 'mine\n',
  'new.md': 'mine\n',
  // Comes back, which is no loss.
  'e.md': null,
};

/** Edit files in both folders, and change the same ones and `d.md` on the other machine. */
function changeBoth(): void {
  applyFiles(join(skills, 'x'), { ...EDITS, '__pycache__/a.pyc': 'cache\n' });
  applyFiles(join(claude, 'commands'), EDITS);
  for (const dir of [`${SKILLS}/x`, `${CLAUDE}/commands`]) {
    w.upstream({
      [`${dir}/a.md`]: null,
      [`${dir}/b.md`]: null,
      [`${dir}/b.md/n.md`]: '2\n',
      [`${dir}/c.md`]: '2\n',
      [`${dir}/d.md`]: null,
      // Hides a file that the pull removes all the same.
      [`${dir}/.gitignore`]: 'new.md\n',
    });
  }
}

it('names each edited file that is removed, turned into a folder or replaced, and no other', async () => {
  changeBoth();
  // A new skill of this machine stays.
  applyFiles(skills, { 'own/SKILL.md': 'mine\n' });
  applyFiles(claude, { 'skills/gone/SKILL.md': 'mine\n' });
  await pull({ dryRun: true });
  expect(named()).toEqual([]);
  await pull();
  // Those in your own skills stay, but for one that has a folder in its place.
  for (const name of ['a.md', 'c.md', 'new.md']) {
    expect(readFileSync(join(skills, 'x', name), 'utf8')).toBe('mine\n');
  }
  expect(named().sort()).toEqual([
    'home/.claude/skills/x/b.md',
    'proj/.claude/commands/a.md',
    'proj/.claude/commands/b.md',
    'proj/.claude/commands/new.md',
  ]);
  // A whole skill has its own message, and the warning before the copy has `c.md`.
  expect(said.filter((line) => line.includes('removed 1 skill'))).toHaveLength(1);
  expect(said.filter((line) => line.endsWith(join('commands', 'c.md')))).toHaveLength(1);
  expect(isThere(join(skills, 'own', 'SKILL.md'))).toBe(true);
  await pull();
  expect(named()).toEqual([]);
});

it.each([
  { folder: 'skills', to: (): string => skills, first: 'home/.claude/skills/x' },
  { folder: 'a .claude', to: (): string => claude, first: 'proj/.claude/commands' },
])(
  'names what it removed from $folder before it failed, and still fails',
  async ({ to, first }) => {
    changeBoth();
    // With one, the edits in your own skills stay.
    if (to() === skills) rmSync(recordFile());
    applyFiles(to(), { 'skills/gone/SKILL.md': 'mine\n', 'gone/SKILL.md': 'mine\n' });
    const target = to();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof nodeFs>();
      const cpSync = (...args: Parameters<typeof actual.cpSync>): void => {
        if (args[1] === target) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        actual.cpSync(...args);
      };
      return { ...actual, cpSync };
    });
    await expect(pull()).rejects.toMatchObject({
      name: 'NomadFatal',
      message: expect.stringContaining('could not finish the pull: EIO') as string,
    });
    const found = named().filter((file) => file.startsWith(first));
    expect(found.sort().slice(0, 2)).toEqual([`${first}/a.md`, `${first}/b.md`]);
    expect(isThere(join(target, first.endsWith('x') ? 'x' : 'commands', 'a.md'))).toBe(false);
  },
);

it('without a record, does not name versions that were synced once', async () => {
  const many = Array.from({ length: 51 }, (_, i) => `${SKILLS}/x/f${i}.md`);
  w.upstream(Object.fromEntries(many.map((path) => [path, 'old\n'])));
  await pull();
  rmSync(recordFile());
  w.upstream(Object.fromEntries(many.map((path) => [path, null])));
  w.upstream({ [`${CLAUDE}/commands/a.md`]: null, [`${SKILLS}/x/a.md`]: 'new\n' });
  writeFileSync(join(skills, 'x', 'b.md'), 'mine\n');
  await pull();
  expect(isThere(join(skills, 'x', 'f0.md'))).toBe(false);
  expect(named()).toEqual(['home/.claude/skills/x/b.md']);
});

it('does not name what git ignores anyway, what stays, or a file an earlier pull cut off', async () => {
  // Read by git in the sync repo only, like a user's own list.
  writeFileSync(join(w.repo, '.git', 'info', 'exclude'), '*.junk\n');
  const long = 'line\n'.repeat(50);
  w.upstream({ [`${SKILLS}/x/long.md`]: long });
  g(['pull', '-q', '--rebase'], w.repo);
  const { readForPull } = await import('./synced-state.ts');
  (await import('./synced-record.ts')).markAll(null, readForPull(w.repo));
  applyFiles(join(skills, 'x'), {
    'long.md': long.slice(0, 20),
    'tmp.junk': 'mine\n',
    // Has to hide the other file, so both stay.
    'sub/.gitignore': 'private\n',
    'sub/private': 'mine\n',
  });
  await pull();
  expect(readFileSync(join(skills, 'x', 'long.md'), 'utf8')).toBe(long);
  expect(isThere(join(skills, 'x', 'tmp.junk'))).toBe(false);
  expect(isThere(join(skills, 'x', 'sub', '.gitignore'))).toBe(true);
  expect(named()).toEqual([]);
});

onPosix('names an edited file that a link replaced, but no link to its synced copy', async () => {
  for (const [dir, here] of [
    [`${SKILLS}/x`, join(skills, 'x')],
    [`${CLAUDE}/commands`, join(claude, 'commands')],
  ]) {
    applyFiles(here, { 'a.md': 'mine\n', 'b.md': null });
    symlinkSync(join(w.repo, dir, 'b.md'), join(here, 'b.md'));
    w.upstreamEdit((clone) => {
      rmSync(join(clone, dir, 'a.md'));
      symlinkSync('c.md', join(clone, dir, 'a.md'));
    });
  }
  await pull();
  expect(readFileSync(join(skills, 'x', 'a.md'), 'utf8')).toBe('mine\n');
  expect(named()).toEqual(['proj/.claude/commands/a.md']);
});

onPosix('names a file that now lies below a link to itself', async () => {
  writeFileSync(join(skills, 'x', 'a.md'), 'mine\n');
  rmSync(recordFile());
  w.upstreamEdit((clone) => {
    rmSync(join(clone, SKILLS, 'x'), { recursive: true });
    symlinkSync('x', join(clone, SKILLS, 'x'));
  });
  await pull();
  expect(named()).toEqual(['home/.claude/skills/x/a.md']);
});

onPosix('does not name files behind a linked .claude, which stay', async () => {
  const real = join(w.proj, 'real');
  applyFiles(real, { 'commands/a.md': 'mine\n' });
  rmSync(claude, { recursive: true });
  symlinkSync(real, claude);
  w.upstream({ [`${CLAUDE}/commands/a.md`]: null });
  await pull();
  expect(readFileSync(join(real, 'commands', 'a.md'), 'utf8')).toBe('mine\n');
  expect(named()).toEqual([]);
});

/** The warnings that a folder could not be checked. */
const unchecked = (): string[] =>
  said.filter((line) => line.includes('for changes that were never'));

it('says once that it cannot tell when the sync repo cannot be read', async () => {
  g(['branch', '--unset-upstream'], w.repo);
  writeFileSync(join(skills, 'x', 'a.md'), 'mine\n');
  const { readForPull } = await import('./synced-state.ts');
  const { syncSkillsPull } = await import('./skills-sync.ts');
  const synced = readForPull(w.repo);
  said = [];
  syncSkillsPull('ts', undefined, synced);
  const backup = join(w.home, '.cache', 'claude-nomad', 'backup', 'ts');
  expect(readFileSync(join(skills, 'x', 'a.md'), 'utf8')).toBe('a.md\n');
  expect(readFileSync(join(backup, 'skills', 'x', 'a.md'), 'utf8')).toBe('mine\n');
  expect(unchecked()).toHaveLength(1);
  expect(unchecked()[0]).toContain(`could not check ${skills} for`);
  expect(unchecked()[0]).toContain(`Copies are in ${backup}`);
  expect(named()).toEqual([]);
});

it.each([
  { what: 'its folder', call: 'lstatSync' as const },
  { what: 'the file', call: 'readFileSync' as const },
])('does not call a file replaced when $what cannot be read after the copy', async ({ call }) => {
  applyFiles(join(skills, 'x'), { 'a.md': 'mine\n', 'b.md': 'mine\n' });
  rmSync(recordFile());
  const [target, closed] = [skills, join(skills, 'x', 'a.md')];
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof nodeFs>();
    let isCopied = false;
    const cpSync = (...args: Parameters<typeof actual.cpSync>): void => {
      actual.cpSync(...args);
      isCopied ||= args[1] === target;
    };
    const read = actual[call] as (...args: unknown[]) => unknown;
    const failing = (...args: unknown[]): unknown => {
      if (isCopied && args[0] === closed) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return read(...args);
    };
    return { ...actual, cpSync, [call]: failing };
  });
  await pull();
  expect(named()).toEqual(['home/.claude/skills/x/b.md']);
  expect(unchecked()).toHaveLength(1);
  expect(unchecked()[0]).toContain(`could not check ${skills} for`);
});

it('names an edited file although the record has damaged entries for it', async () => {
  const mine = join(claude, 'commands', 'new.md');
  writeFileSync(mine, 'mine\n');
  const record = JSON.parse(readFileSync(recordFile(), 'utf8')) as { files: object };
  const damaged = { null: null, number: { hash: 5 }, empty: {} };
  for (const [name, entry] of Object.entries(damaged)) {
    Object.assign(record.files, { [`shared/extras/${name}/new.md\0${mine}`]: entry });
  }
  writeFileSync(recordFile(), JSON.stringify(record));
  await pull();
  expect(named()).toEqual(['proj/.claude/commands/new.md']);
  expect(unchecked()).toEqual([]);
});

onPosix('says that it cannot tell when the synced folder is below a link', async () => {
  writeFileSync(join(claude, 'commands', 'a.md'), 'mine\n');
  w.upstreamEdit((clone) => {
    renameSync(join(clone, 'shared/extras/p'), join(clone, 'shared/extras/real'));
    rmSync(join(clone, 'shared/extras/real/.claude/commands/a.md'));
    symlinkSync('real', join(clone, 'shared/extras/p'));
  });
  await pull();
  expect(isThere(join(claude, 'commands', 'a.md'))).toBe(false);
  expect(unchecked()).toHaveLength(1);
  expect(unchecked()[0]).toContain(`could not check ${claude} for`);
});

it('does not name an unedited file after its project was renamed in the sync repo', async () => {
  g(['config', 'core.autocrlf', 'true'], w.repo);
  w.upstream({ [`${CLAUDE}/commands/crlf.md`]: 'x\n' });
  await pull();
  const crlf = join(claude, 'commands', 'crlf.md');
  expect(readFileSync(crlf, 'utf8')).toBe('x\r\n');
  writeFileSync(join(claude, 'commands', 'b.md'), 'mine\n');
  // A version that an earlier pull left here on purpose.
  const left = join(claude, 'commands', 'c.md');
  writeFileSync(left, 'left\n');
  const record = JSON.parse(readFileSync(recordFile(), 'utf8')) as Manifest;
  const key = Object.keys(record.files).find((k) => k.endsWith(left))!;
  record.files[key].mine = `100644 ${gitOut(['hash-object', '--no-filters', left], w.repo)}`;
  writeFileSync(recordFile(), JSON.stringify(record));
  w.upstreamEdit((clone) => {
    renameSync(join(clone, 'shared/extras/p'), join(clone, 'shared/extras/q'));
    const map = { projects: { q: { 'test-host': w.proj } }, extras: { q: ['.claude'] } };
    writeFileSync(join(clone, 'path-map.json'), JSON.stringify(map));
    for (const name of ['a.md', 'b.md', 'c.md', 'crlf.md']) {
      rmSync(join(clone, 'shared/extras/q/.claude/commands', name));
    }
  });
  await pull();
  expect([join(claude, 'commands', 'a.md'), left, crlf].filter(isThere)).toEqual([]);
  expect(named()).toEqual(['proj/.claude/commands/b.md']);
});

it('asks git about all files at once, and one by one only if a file cannot be read', async () => {
  g(['config', 'core.autocrlf', 'true'], w.repo);
  const files = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map((name) => {
    const abs = join(skills, 'x', name);
    writeFileSync(abs, `${name}\r\n`);
    return { abs, repoPath: `${SKILLS}/x/${name}` };
  });
  const { readForPull } = await import('./synced-state.ts');
  const { wereSynced } = await import('./extras/replaced.ts');
  const synced = readForPull(w.repo);
  const trace = join(tmp, 'trace');
  vi.stubEnv('GIT_TRACE', trace);
  expect(wereSynced(synced, files, SKILLS).size).toBe(5);
  expect(readFileSync(trace, 'utf8').match(/built-in: git check-attr/g)).toHaveLength(1);
  // No path can have a NUL, so this one cannot be looked up.
  const bad = { abs: 'a\0b', repoPath: `${SKILLS}/x/a.md` };
  expect([...wereSynced(synced, [bad, files[0]], SKILLS)]).toEqual([files[0].abs]);
});

it('names .claude files that only another machine changed as such, in every preview too', async () => {
  const path = join(claude, 'commands', 'c.md');
  w.upstream({ [`${CLAUDE}/commands/c.md`]: '2\n', [`${SKILLS}/x/c.md`]: '2\n' });
  const about = (): string[] => said.filter((line) => /did not edit|differs from/.test(line));
  await pull({ dryRun: true });
  expect(about()).toEqual([expect.stringContaining(`would update 1 file`)]);
  expect(about()[0]).toContain(path);
  await pull();
  expect(about()).toEqual([expect.stringContaining(`updated 1 file`)]);
  expect(about()[0]).toContain(path);
  expect(readFileSync(path, 'utf8')).toBe('2\n');
});

it('takes no file for unedited when it cannot tell', async () => {
  w.upstream({ [`${CLAUDE}/commands/c.md`]: '2\n' });
  g(['pull', '-q', '--rebase'], w.repo);
  const { readForPull } = await import('./synced-state.ts');
  const { updatedFiles } = await import('./synced-unsent.ts');
  const { claudeExtraRoot } = await import('./extras/core.ts');
  const root = claudeExtraRoot('p', w.proj, { projects: {} });
  const state = readForPull(w.repo);
  expect(updatedFiles(root, state).map((r) => r.rel)).toEqual([join('commands', 'c.md')]);
  expect(updatedFiles(root, { ...state, isFailed: true })).toEqual([]);
  expect(updatedFiles({ ...root, local: join(tmp, 'none') }, state)).toEqual([]);
  // A file above the folder in the sync repo stops the comparison.
  rmSync(join(w.repo, 'shared', 'extras'), { recursive: true });
  writeFileSync(join(w.repo, 'shared', 'extras'), '');
  expect(updatedFiles(root, state)).toEqual([]);
});
