import {
  chmodSync,
  existsSync,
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
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, isThere, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PLANNING = 'shared/extras/p/.planning';
const CLAUDE = 'shared/extras/p/.claude';
const SKILL = 'shared/skills/s';
const SESSION = 'shared/projects/p';
const MEMORY = `${SESSION}/memory`;

let tmp: string;
let w: SyncedWorld;
let out: string[];
let localOf: Record<string, string>;

type Files = Record<string, string | null>;
/** Change files here, or in the sync repo folder. */
const here = (folder: string, files: Files): void => applyFiles(localOf[folder], files);
const inRepo = (folder: string, files: Files): void => applyFiles(join(w.repo, folder), files);
const staged = (): string[] =>
  gitOut(['ls-files', '--', 'shared'], w.repo)
    .split('\n')
    .filter((path) => path !== '' && path !== 'shared/settings.base.json');
const isCopied = (path: string): boolean => isThere(join(w.repo, path));
const backups = (): string => join(w.home, '.cache', 'claude-nomad', 'backup');
/** What was saved, as `<folder>/<path>` with its content. */
const saved = (dir = join(backups(), 'ts'), rel = ''): Record<string, string> => {
  if (!existsSync(dir)) return {};
  const entries = readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const path = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) return Object.entries(saved(dir, path));
    return [[path.replace('/shared', ''), readFileSync(join(dir, path), 'utf8')]];
  });
  return Object.fromEntries(entries) as Record<string, string>;
};
const run = async (dryRun = false): Promise<void> => {
  (await import('./private-staged.ts')).dropPrivateStaged(w.repo, 'ts', dryRun);
};
/** What a push does before it copies. */
const runFirst = async (
  opts: { dryRun?: boolean; isPulledFirst?: boolean } = {},
): Promise<string[]> => [
  ...(await import('./private-staged.ts')).dropPrivateFirst(w.repo, 'ts', opts),
];
/** What it does after that, for a dry run with what it would have copied. */
const runLast = async (
  would?: { changed?: string[]; withheld?: string[] },
  known: string[] = [],
  base?: string,
): Promise<string[]> => {
  const { dropPrivateLast } = await import('./private-staged.ts');
  const [changed, withheld] = [would?.changed, would?.withheld].map(
    (paths) => paths && new Set(paths),
  );
  const selection = changed && { changed };
  const opts = { dryRun: would !== undefined, base };
  return [...dropPrivateLast(w.repo, 'ts', opts, new Set(known), { selection, withheld })];
};
/** Stage `files` as a push does, which nomad remembers as its own. */
const stagedByNomad = async (folder: string, files: Files): Promise<void> => {
  inRepo(folder, files);
  const { notingStaged } = await import('./save-staged.ts');
  notingStaged(w.repo, () => g(['add', '-A'], w.repo));
};

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-private-staged-'));
  w = makeSyncedWorld(tmp);
  out = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void out.push(m));
  }
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const { encodePath } = await import('../core/utils.json.ts');
  const session = join(w.home, '.claude', 'projects', encodePath(w.proj));
  localOf = {
    [PLANNING]: join(w.proj, '.planning'),
    [CLAUDE]: join(w.proj, '.claude'),
    [SKILL]: join(w.home, '.claude', 'skills', 's'),
    [SESSION]: session,
    [MEMORY]: join(session, 'memory'),
  };
  const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['.claude', '.planning'] } };
  applyFiles(w.repo, { 'path-map.json': JSON.stringify(map) });
  w.commit();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

it.each([[CLAUDE], [SKILL]])(
  'leaves the index before the copy when only the sync repo has the rule in %s',
  async (folder) => {
    await stagedByNomad(folder, { 'n.md': 'x\n', '.gitignore': 'other\n' });
    inRepo(folder, { '.gitignore': 'n.md\n' });
    here(folder, { 'n.md': 'x\n' });
    expect(await runFirst({ dryRun: true })).toEqual([`${folder}/n.md`]);
    expect(await runFirst()).toEqual([`${folder}/n.md`]);
    expect(staged()).toEqual([`${folder}/.gitignore`]);
  },
);

describe.each([[PLANNING], [CLAUDE], [SKILL], [MEMORY]])('a private file of %s', (folder) => {
  it.each([
    ['*', { '.gitignore': '*\n' }],
    ['its name', { '.gitignore': 'n.md\n' }],
    ['a rule beside it', { 'q/.gitignore': 'n.md\n' }],
  ])('leaves the index and stays here, hidden by %s', async (_, rules) => {
    await stagedByNomad(folder, { 'q/n.md': 'x\n' });
    here(folder, { ...rules, 'q/n.md': 'x\n' });
    await run();
    expect(staged()).toEqual([]);
    // Push copies private memory files too.
    expect(isCopied(`${folder}/q/n.md`)).toBe(folder === MEMORY);
    expect(readFileSync(join(localOf[folder], 'q', 'n.md'), 'utf8')).toBe('x\n');
    expect([saved(), out]).toEqual([{}, []]);
  });

  it('is saved, named and removed when it is not here any more', async () => {
    await stagedByNomad(folder, { 'q/n.md': 'x\n', 'open.md': 'x\n' });
    here(folder, { '.gitignore': 'n.md\n' });
    await run();
    expect(staged()).toEqual([`${folder}/open.md`]);
    expect([isCopied(`${folder}/q`), isCopied(`${folder}/open.md`)]).toEqual([false, true]);
    expect(saved()).toEqual({ [`repo${folder.slice(6)}/q/n.md`]: 'x\n' });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(
      `took 1 file that an ignore rule hides now out of what \`nomad push\` sends: ${folder}/q/n.md. Copies are in ${join(backups(), 'ts')}. To share one, edit the rule`,
    );
  });
});

it.each([
  ['gone in the sync repo too', null, {}],
  ['changed in the sync repo', 'disk\n', { 'repo/extras/p/.planning/n.md': 'disk\n' }],
])(
  'a version nomad staged is saved where it is the last one: gone here, %s',
  async (_, text, disk) => {
    await stagedByNomad(PLANNING, { 'n.md': 'x\n' });
    inRepo(PLANNING, { 'n.md': text });
    here(PLANNING, { '.gitignore': 'n.md\n' });
    await run(true);
    expect([saved(), out.length]).toEqual([{}, 1]);
    await run();
    expect([staged(), saved()]).toEqual([
      [],
      { ...disk, 'repo-staged/extras/p/.planning/n.md': 'x\n' },
    ]);
    expect(out[1]).toContain(`${PLANNING}/n.md. Copies are in`);
  },
);

it('an older version nomad staged is not saved while the file is here', async () => {
  await stagedByNomad(PLANNING, { 'n.md': 'x\n', 'gone.md': 'x\n' });
  inRepo(PLANNING, { 'n.md': null });
  here(PLANNING, { '.gitignore': '*.md\n', 'n.md': 'newer\n' });
  await run();
  expect(saved()).toEqual({ 'repo/extras/p/.planning/gone.md': 'x\n' });
  expect(out[0]).toContain(`took 1 file`);
  expect(out[0]).toContain(`${PLANNING}/gone.md. Copies are in`);
});

describe('a file that the user staged', () => {
  const PATH = `${PLANNING}/n.md`;
  const [INDEX, DISK] = ['repo-staged', 'repo'].map((dir) => `${dir}/extras/p/.planning/n.md`);
  beforeEach(() => here(PLANNING, { '.gitignore': '*\n' }));

  it('is saved in both versions', async () => {
    inRepo(PLANNING, { 'n.md': 'one\n' });
    g(['add', '-A'], w.repo);
    inRepo(PLANNING, { 'n.md': 'two\n' });
    await run();
    expect([staged(), isCopied(PATH)]).toEqual([[], false]);
    expect(saved()).toEqual({ [INDEX]: 'one\n', [DISK]: 'two\n' });
    expect(out.join('\n').split(PATH)).toHaveLength(2);
  });

  it('is saved when it is only in the index', async () => {
    inRepo(PLANNING, { 'n.md': 'one\n' });
    g(['add', '-A'], w.repo);
    inRepo(PLANNING, { 'n.md': null });
    await run();
    expect([staged(), saved()]).toEqual([[], { [INDEX]: 'one\n' }]);
    expect(out[0]).toContain(PATH);
  });

  it('is saved and named when the same file is here, also after an earlier backup', async () => {
    inRepo(PLANNING, { 'n.md': 'one\n' });
    g(['add', '-f', PATH], w.repo);
    here(PLANNING, { 'n.md': 'one\n' });
    applyFiles(join(backups(), 'ts', 'repo-staged'), { old: 'old\n' });
    await run();
    expect([staged(), saved()]).toEqual([[], { 'repo-staged/old': 'old\n' }]);
    const [, dir] = /Copies are in (\S+)\. To/.exec(out[0])!;
    expect(saved(dir)).toEqual({ [INDEX]: 'one\n' });
  });

  it('is taken out by its exact name, and no other staged file is saved', async () => {
    const name = '[n].md';
    inRepo(PLANNING, { [name]: 'one\n', 'n.md': 'open\n' });
    g(['add', '-A'], w.repo);
    here(PLANNING, { '.gitignore': '\\[n\\].md\n', [name]: 'one\n', 'n.md': 'open\n' });
    await run();
    expect(staged()).toEqual([PATH]);
    expect(saved()).toEqual({ [INDEX.replace('n.md', name)]: 'one\n' });
  });

  it('is named after `git add -N`, and saved unless it is here', async () => {
    inRepo(PLANNING, { 'n.md': 'one\n', 'same.md': 'same\n' });
    here(PLANNING, { 'same.md': 'same\n' });
    g(['add', '-N', PLANNING], w.repo);
    await run();
    expect([staged(), saved()]).toEqual([[], { [DISK]: 'one\n' }]);
    expect(out[0]).toContain(`took 2 files`);
    inRepo(PLANNING, { 'same.md': 'same\n' });
    g(['add', '-N', '-f', `${PLANNING}/same.md`], w.repo);
    rmSync(backups(), { recursive: true });
    applyFiles(backups(), { 'ts/other': 'x\n' });
    await run();
    expect(out[1]).toContain(`sends: ${PLANNING}/same.md. To share`);
  });

  it('is only named on a dry run, once in a sync', async () => {
    inRepo(PLANNING, { 'n.md': 'one\n' });
    g(['add', '-A'], w.repo);
    await stagedByNomad(PLANNING, { 'gone.md': 'x\n' });
    const paths = [`${PLANNING}/gone.md`, PATH];
    expect(await runFirst({ dryRun: true, isPulledFirst: true })).toEqual(paths);
    expect(await runLast({}, paths)).toEqual(paths);
    expect(out).toEqual([]);
    await run(true);
    expect(staged()).toEqual([`${PLANNING}/gone.md`, PATH]);
    expect([isCopied(PATH), isCopied(`${PLANNING}/gone.md`), saved()]).toEqual([true, true, {}]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(
      `would take 2 files that an ignore rule hides now out of what \`nomad push\` sends, and first save the versions that are not on this machine: ${PATH}, ${PLANNING}/gone.md`,
    );
  });

  it('does not count as staged by nomad when they stage it again', async () => {
    await stagedByNomad(PLANNING, { 'n.md': 'x\n' });
    here(PLANNING, { 'n.md': 'x\n' });
    await run();
    expect(out).toEqual([]);
    inRepo(PLANNING, { 'n.md': 'x\n' });
    g(['add', '-f', PATH], w.repo);
    await run();
    expect([staged(), out.length]).toEqual([[], 1]);
  });
});

it('stays staged when it is open, in a commit, or in no folder that syncs', async () => {
  await stagedByNomad(PLANNING, { 'old.md': 'x\n' });
  w.commit();
  await stagedByNomad(PLANNING, { 'old.md': 'y\n', 'new.md': 'x\n' });
  applyFiles(w.repo, { 'hosts/n.md': 'x\n' });
  g(['add', '-A'], w.repo);
  here(PLANNING, { '.gitignore': 'old.md\n', 'new.md': 'x\n' });
  await run();
  expect(staged()).toEqual([`${PLANNING}/new.md`, `${PLANNING}/old.md`]);
  expect(gitOut(['diff', '--cached', '--name-only'], w.repo).split('\n')).toHaveLength(3);
  expect(out).toEqual([]);
});

it('goes by a rule that only the sync repo has, but not by one right in a session folder', async () => {
  const id = 'a.jsonl';
  await stagedByNomad(PLANNING, { 'n.md': 'x\n', '.gitignore': 'n.md\n' });
  g(['add', '-f', '-A'], w.repo);
  await stagedByNomad(SESSION, { [id]: 'x\n', 'memory/n.md': 'x\n' });
  here(PLANNING, { 'n.md': 'x\n' });
  here(SESSION, { '.gitignore': '*\n', [id]: 'x\n', 'memory/n.md': 'x\n' });
  await run();
  expect(staged()).toEqual([
    `${PLANNING}/.gitignore`,
    `${SESSION}/${id}`,
    `${SESSION}/memory/n.md`,
  ]);
});

it.each([[SKILL], [CLAUDE], [MEMORY]])(
  'push takes out what a rule here hides in %s before it copies, and says to edit that rule',
  async (folder) => {
    here(folder, { '.gitignore': 'n.md\n' });
    inRepo(folder, { 'n.md': 'mine\n' });
    g(['add', '-f', `${folder}/n.md`], w.repo);
    expect(await runFirst()).toEqual([`${folder}/n.md`]);
    expect(saved()).toHaveProperty([`repo-staged${folder.slice(6)}/n.md`], 'mine\n');
    expect(out[0]).toContain(`sends: ${folder}/n.md. Copies are in`);
    expect(out[0]).toContain('To share one, edit the rule that hides it');
  },
);

describe('a rule that push finds in the sync repo', () => {
  const FILE = `${MEMORY}/n.md`;
  const local = (name: string): string => join(localOf[MEMORY], name);
  /** The next commit has another machine's version of a rule that is here too. */
  const theirRule = (): void => {
    here(MEMORY, { '.gitignore': '*.log\n' });
    inRepo(MEMORY, { '.gitignore': '*.log\nn.md\n' });
  };

  it('counts once push has copied, although another version is here', async () => {
    await stagedByNomad(MEMORY, { 'n.md': 'x\n', 'open.md': 'x\n' });
    theirRule();
    expect(await runFirst()).toEqual([]);
    expect(await runLast({ changed: [local('n.md')] })).toEqual([FILE]);
    expect(out[0]).toContain(`would take 1 file`);
    expect(staged()).toContain(FILE);
    expect(await runLast()).toEqual([FILE]);
    expect(staged()).toEqual([`${MEMORY}/open.md`]);
    expect(saved()).toEqual({ 'repo/projects/p/memory/n.md': 'x\n' });
    expect(out[1]).toContain('To share one, run `nomad pull` to get the rule');
  });

  it('saves what the user staged, also when the same file is here', async () => {
    theirRule();
    here(MEMORY, { 'n.md': 'x\n' });
    inRepo(MEMORY, { 'n.md': 'x\n' });
    g(['add', '-f', FILE], w.repo);
    await runLast();
    expect([staged(), isCopied(FILE)]).toEqual([[], true]);
    expect(saved()).toEqual({ 'repo-staged/projects/p/memory/n.md': 'x\n' });
  });

  it('counts in a dry run for a commit that the real push would take back', async () => {
    const base = gitOut(['rev-parse', 'HEAD'], w.repo);
    await stagedByNomad(MEMORY, { 'n.md': 'x\n' });
    g(['commit', '-q', '-m', 'not sent'], w.repo);
    theirRule();
    const would = { changed: [local('n.md')] };
    expect(await runLast(would)).toEqual([]);
    expect(await runLast(would, [], base)).toEqual([FILE]);
  });

  it('is told in a dry run from one that push would send or leave', async () => {
    await stagedByNomad(MEMORY, { 'n.md': 'x\n' });
    theirRule();
    const rule = local('.gitignore');
    expect(await runLast({})).toEqual([]);
    expect(await runLast({ changed: [rule] })).toEqual([]);
    expect(await runLast({ changed: [rule], withheld: [rule] })).toEqual([FILE]);
    here(MEMORY, { '.gitignore': null });
    expect(await runLast({ changed: [] })).toEqual([FILE]);
  });

  it('does not count before that', async () => {
    await stagedByNomad(MEMORY, { 'n.md': 'x\n', '.gitignore': '# none\n' });
    inRepo(MEMORY, { '.gitignore': 'n.md\n' });
    here(MEMORY, { 'n.md': 'x\n' });
    expect(await runFirst()).toEqual([]);
    expect(staged()).toContain(FILE);
  });

  it('counts in a sync dry run, as the pull brings it back here', async () => {
    await stagedByNomad(MEMORY, { 'n.md': 'x\n' });
    inRepo(MEMORY, { '.gitignore': 'n.md\n' });
    expect(await runFirst({ dryRun: true, isPulledFirst: true })).toEqual([FILE]);
    expect(await runFirst({ dryRun: true })).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('is not replaced by a link here', async () => {
    await stagedByNomad(PLANNING, { 'n.md': 'x\n' });
    inRepo(PLANNING, { '.gitignore': 'n.md\n' });
    applyFiles(tmp, { rules: '*\n' });
    here(PLANNING, { 'n.md': 'x\n' });
    symlinkSync(join(tmp, 'rules'), join(localOf[PLANNING], '.gitignore'));
    await run();
    // As in Git, the link hides nothing, and it is what counts here.
    expect(staged()).toEqual([`${PLANNING}/n.md`]);
    await runLast();
    expect(staged()).toEqual([]);
  });
});

// Other systems have no such names.
it.skipIf(process.platform !== 'linux')('takes out a name that is not UTF-8', async () => {
  const dir = join(w.repo, PLANNING);
  mkdirSync(dir, { recursive: true });
  for (const byte of [0xfe, 0xff]) {
    const name = Buffer.concat([Buffer.from(`${dir}/x`), Buffer.from([byte])]);
    writeFileSync(name, `${byte}\n`);
  }
  g(['add', '-A'], w.repo);
  here(PLANNING, { '.gitignore': 'x*\n' });
  await run();
  expect(staged()).toEqual([]);
  const dst = join(backups(), 'ts', 'repo-staged', PLANNING);
  const texts = readdirSync(dst, { encoding: 'buffer' }).map((name) =>
    readFileSync(Buffer.concat([Buffer.from(`${dst}/`), name]), 'utf8'),
  );
  expect(texts.sort()).toEqual(['254\n', '255\n']);
});

it('takes out a .gitignore that hides itself, and keeps its copy while it is here', async () => {
  await stagedByNomad(PLANNING, { '.gitignore': '# none\n', 'n.md': 'x\n' });
  here(PLANNING, { '.gitignore': '*\n' });
  await run();
  expect(staged()).toEqual([]);
  expect([isCopied(`${PLANNING}/.gitignore`), isCopied(`${PLANNING}/n.md`)]).toEqual([true, false]);
});

describe('a shared folder', () => {
  const RULES = 'shared/rules';
  const FILE = `${RULES}/n.md`;
  /** On native Windows it is a copy here, elsewhere a link, so that what is there is the user's own. */
  const on = (platform: NodeJS.Platform): void => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  };

  it('that is a link keeps an edit to a file nomad had staged, without a word', async () => {
    on('linux');
    await stagedByNomad(RULES, { 'n.md': 'x\n' });
    inRepo(RULES, { '.gitignore': 'n.md\n', 'n.md': 'newer\n' });
    await run();
    expect([staged(), saved(), out]).toEqual([[], {}, []]);
    expect(readFileSync(join(w.repo, FILE), 'utf8')).toBe('newer\n');
  });

  it('that is a link keeps the only copy on disk', async () => {
    on('linux');
    inRepo(RULES, { 'n.md': 'mine\n' });
    g(['add', '-A'], w.repo);
    inRepo(RULES, { '.gitignore': 'n.md\n' });
    expect(await runFirst({ dryRun: true })).toEqual([FILE]);
    await run();
    expect([staged(), isCopied(FILE)]).toEqual([[], true]);
    expect(saved()).toEqual({ 'repo-staged/rules/n.md': 'mine\n' });
  });

  it.each([
    ['only in the sync repo', false],
    ['here', true],
  ])('that is a copy, with the rule %s, is cleaned like a skill', async (_, isHere) => {
    on('win32');
    vi.stubEnv('USERPROFILE', w.home);
    inRepo(RULES, { 'n.md': 'mine\n' });
    g(['add', '-A'], w.repo);
    const local = join(w.home, '.claude', 'rules');
    applyFiles(isHere ? local : join(w.repo, RULES), { '.gitignore': 'n.md\n' });
    // What only the sync repo has can be deleted here, so it counts once push has copied.
    expect(await runFirst({ dryRun: true })).toEqual(isHere ? [FILE] : []);
    if (isHere) await runFirst();
    else await runLast();
    expect([staged(), isCopied(FILE)]).toEqual([[], false]);
    expect(saved()).toEqual({ 'repo-staged/rules/n.md': 'mine\n', 'repo/rules/n.md': 'mine\n' });
  });
});

it.each([
  ['the memory folder', SESSION, 'memory', 's1/sub/n.md'],
  ['a folder in it', SESSION, 'memory/d', 's1/sub/n.md'],
  ['a .planning folder', PLANNING, 'd', 'q/n.md'],
])('keeps an empty folder that %s here links to', async (_, folder, linked, file) => {
  const copy = join(w.repo, folder, linked);
  mkdirSync(copy, { recursive: true });
  await stagedByNomad(folder, { [file]: 'x\n' });
  here(folder, { [join(dirname(file), '.gitignore')]: 'n.md\n' });
  const link = join(localOf[folder], linked);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(copy, link, 'junction');
  await run();
  expect([staged(), isCopied(`${folder}/${file.split('/')[0]}`)]).toEqual([[], false]);
  expect(existsSync(link)).toBe(true);
});

it('removes nothing through a link in the sync repo', async () => {
  await stagedByNomad(PLANNING, { 'q/n.md': 'x\n' });
  inRepo(PLANNING, { q: null });
  const elsewhere = join(tmp, 'elsewhere');
  applyFiles(elsewhere, { 'n.md': 'mine\n' });
  symlinkSync(elsewhere, join(w.repo, PLANNING, 'q'), 'junction');
  here(PLANNING, { '.gitignore': 'q/\n' });
  await run();
  expect(staged()).toEqual([]);
  expect(readFileSync(join(elsewhere, 'n.md'), 'utf8')).toBe('mine\n');
  expect(lstatSync(join(w.repo, PLANNING, 'q')).isSymbolicLink()).toBe(true);
});

it('works before the first commit and without a repo or files', async () => {
  await run();
  await stagedByNomad(PLANNING, { 'n.md': 'x\n', 'open.md': 'x\n' });
  here(PLANNING, { '.gitignore': 'n.md\n' });
  g(['update-ref', '-d', 'HEAD'], w.repo);
  await run();
  expect(staged()).toEqual([`${PLANNING}/open.md`]);
  g(['rm', '-q', '-r', '--cached', '.'], w.repo);
  await run();
  rmSync(join(w.repo, '.git'), { recursive: true });
  await run();
  expect(out).toHaveLength(1);
});

describe('a failure stops the run with the file still staged', () => {
  beforeEach(async () => {
    await stagedByNomad(PLANNING, { 'n.md': 'x\n' });
    here(PLANNING, { '.gitignore': 'n.md\n' });
  });

  it('when a copy cannot be saved', async () => {
    applyFiles(w.home, { '.cache/claude-nomad/backup': 'a file\n' });
    await expect(run()).rejects.toThrow(
      /could not take files .* Nothing was sent\. Check that git/,
    );
    expect([staged(), isCopied(`${PLANNING}/n.md`)]).toEqual([[`${PLANNING}/n.md`], true]);
  });

  it('when git has lost a staged version', async () => {
    inRepo(PLANNING, { 'n.md': 'mine\n' });
    g(['add', '-A'], w.repo);
    const id = gitOut(['rev-parse', `:${PLANNING}/n.md`], w.repo);
    rmSync(join(w.repo, '.git', 'objects', id.slice(0, 2), id.slice(2)), {
      recursive: true,
      force: true,
    });
    const said = await run().then(String, String);
    expect(said).toContain('could not take files that an ignore rule hides now');
    expect(said).toContain(id);
    expect(said).not.toContain('checkout-index');
    expect([staged(), isCopied(`${PLANNING}/n.md`)]).toEqual([[`${PLANNING}/n.md`], true]);
  });

  it('when git cannot change the index, and says where the copy is', async () => {
    applyFiles(w.repo, { '.git/index.lock': '' });
    await expect(run()).rejects.toThrow(
      `(git rm failed). Nothing was sent. What nomad saved so far is in ${join(backups(), 'ts')}.`,
    );
    expect(staged()).toEqual([`${PLANNING}/n.md`]);
    // Gone from disk, so the next `git add -A` would drop it too.
    expect(isCopied(`${PLANNING}/n.md`)).toBe(false);
    rmSync(join(w.repo, '.git', 'index.lock'));
    await run();
    expect(staged()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'when a rule here cannot be read',
    async () => {
      const rule = join(localOf[PLANNING], '.gitignore');
      chmodSync(rule, 0);
      await expect(run()).rejects.toThrow('so nomad cannot tell which files it hides');
      chmodSync(rule, 0o644);
      expect(staged()).toEqual([`${PLANNING}/n.md`]);
    },
  );
});
