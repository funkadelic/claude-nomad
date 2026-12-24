// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import type * as nodeFs from 'node:fs';
import {
  chmodSync,
  existsSync,
  linkSync,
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
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';

const isWin = process.platform === 'win32';
const PATH = 'shared/extras/p/CLAUDE.md';

let tmp: string;
let w: SyncedWorld;
let mine: string;
let own: string;
let runs = 0;

const push = async (dryRun = false): Promise<string[]> => {
  const { pushed, wouldPush } = (await import('./extras.ts')).remapExtrasPush(`ts-${runs++}`, {
    dryRun,
  });
  return dryRun ? wouldPush : pushed;
};
const pull = async (): Promise<string[]> =>
  (await import('./extras.ts')).remapExtrasPull('ts').pulled;
const read = (path: string): string => readFileSync(path, 'utf8');
/** What is in the project's synced folder. */
const inFolder = (): string[] => readdirSync(dirname(own));

/** Make the project folder a link to its synced folder. */
function linkFolder(): void {
  rmSync(w.proj, { recursive: true });
  symlinkSync(dirname(own), w.proj, 'junction');
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-root-file-'));
  w = makeSyncedWorld(tmp);
  const map = { projects: { p: { 'test-host': w.proj } }, extras: { p: ['CLAUDE.md'] } };
  w.upstream({ 'path-map.json': JSON.stringify(map), [PATH]: 'synced\n' });
  w.rebase();
  mine = join(w.proj, 'CLAUDE.md');
  own = join(w.repo, PATH);
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

/** Ways for the project's file to be a link to its own synced copy. */
const LINKS = [
  { kind: 'a link', link: () => symlinkSync(own, mine) },
  { kind: 'a relative link', link: () => symlinkSync(relative(w.proj, own), mine) },
  {
    kind: 'a chain of links',
    link: () => {
      symlinkSync(own, join(w.proj, 'mid'));
      symlinkSync('mid', mine);
    },
  },
  {
    kind: 'a link through a linked folder',
    link: () => {
      symlinkSync(w.repo, join(tmp, 'alias'));
      symlinkSync(join(tmp, 'alias', PATH), mine);
    },
  },
  {
    kind: 'a link with `..` after a linked folder',
    link: () => {
      const other = join(w.repo, 'shared', 'extras', 'q');
      mkdirSync(other);
      symlinkSync(other, join(w.proj, 'q'));
      symlinkSync('q/../p/CLAUDE.md', mine);
    },
  },
];

describe.skipIf(isWin)('CLAUDE.md is a link to its own synced copy', () => {
  it('push stops for a lost copy whose name the link spells in another case', async () => {
    symlinkSync(join(dirname(own), 'claude.md'), mine);
    rmSync(own);
    await expect(push()).rejects.toThrow(`${PATH} is missing from the sync repo`);
  });

  it.each(LINKS)('$kind: push leaves the edit and the link in place', async ({ link }) => {
    link();
    const target = readlinkSync(mine);
    writeFileSync(mine, 'edited\n');
    expect(await push()).toEqual(['p/CLAUDE.md']);
    expect(readlinkSync(mine)).toBe(target);
    expect(lstatSync(own).isFile()).toBe(true);
    expect(read(own)).toBe('edited\n');
  });

  it.each(LINKS)('$kind: push stops when an older version lost the copy', async ({ link }) => {
    link();
    rmSync(own);
    await expect(push(true)).rejects.toThrow(`${PATH} is missing from the sync repo`);
    await expect(push()).rejects.toThrow('To delete it on purpose, remove the link, then push');
    expect(existsSync(own)).toBe(false);
  });

  it('push leaves a synced copy that is a link itself', async () => {
    const elsewhere = join(tmp, 'elsewhere.md');
    writeFileSync(elsewhere, 'elsewhere\n');
    rmSync(own);
    symlinkSync(elsewhere, own);
    symlinkSync(own, mine);
    await push();
    expect(readlinkSync(own)).toBe(elsewhere);
  });

  it('push passes once the link is removed', async () => {
    symlinkSync(own, mine);
    rmSync(own);
    rmSync(mine);
    expect(await push()).toEqual([]);
  });

  it('pull puts a real file in place of the link', async () => {
    symlinkSync(own, mine);
    expect(await pull()).toEqual(['p/CLAUDE.md']);
    expect(lstatSync(mine).isFile()).toBe(true);
    expect(read(own)).toBe('synced\n');
  });
});

describe('the project folder is a link to its synced folder', () => {
  it.each([
    { command: 'push', run: push },
    { command: 'pull', run: pull },
  ])('$command leaves the file alone', async ({ run }) => {
    linkFolder();
    const { ino } = lstatSync(own, { bigint: true });
    expect(await run()).toEqual(['p/CLAUDE.md']);
    expect(read(own)).toBe('synced\n');
    expect(lstatSync(own, { bigint: true }).ino).toBe(ino);
  });

  // Git removes the folder with its last file.
  it.each([false, true])('push stops when the copy is lost (folder too: %s)', async (isGone) => {
    linkFolder();
    rmSync(isGone ? dirname(own) : own, { recursive: true });
    await expect(push(true)).rejects.toThrow('missing from the sync repo');
    await expect(push()).rejects.toThrow(
      new RegExp(`commit -m "remove CLAUDE.md" -- "${PATH}"\`, then \`git -C \\S+ push\``),
    );
  });

  it('push goes on after either way out', async () => {
    linkFolder();
    rmSync(own);
    g(['restore', '--source=HEAD', '--', PATH], w.repo);
    expect(await push()).toEqual(['p/CLAUDE.md']);
    rmSync(own);
    g(['commit', '-q', '-m', 'remove CLAUDE.md', '--', PATH], w.repo);
    expect(await push()).toEqual([]);
  });

  it('push goes on when another machine deleted the file', async () => {
    linkFolder();
    w.upstream({ [PATH]: null });
    w.rebase();
    expect(await push()).toEqual([]);
  });

  it('push goes on when the folder is a link to itself', async () => {
    rmSync(w.proj, { recursive: true });
    symlinkSync(w.proj, w.proj, 'junction');
    rmSync(own);
    expect(await push()).toEqual([]);
  });

  it('push stops for a file that was committed here and never sent', async () => {
    linkFolder();
    w.upstream({ [PATH]: null });
    w.rebase();
    applyFiles(w.repo, { [PATH]: 'newer\n' });
    w.commit();
    rmSync(own);
    await expect(push()).rejects.toThrow('missing from the sync repo');
  });
});

describe.skipIf(isWin)('CLAUDE.md is a link that leads elsewhere', () => {
  it('push sends it when only its text names the synced copy', async () => {
    applyFiles(tmp, { 'other/p/CLAUDE.md': 'elsewhere\n', 'other/q/x': '' });
    symlinkSync(join(tmp, 'other', 'q'), join(w.repo, 'shared', 'extras', 'lk'));
    const target = join(w.repo, 'shared', 'extras') + '/lk/../p/CLAUDE.md';
    symlinkSync(target, mine);
    await push();
    expect(readlinkSync(own)).toBe(target);
  });

  it('push sends it as a link', async () => {
    const elsewhere = join(tmp, 'elsewhere.md');
    writeFileSync(elsewhere, 'elsewhere\n');
    symlinkSync(elsewhere, mine);
    await push();
    expect(readlinkSync(own)).toBe(elsewhere);
  });

  it.each(['nowhere', 'CLAUDE.md'])('push sends nothing when it leads to %s', async (target) => {
    symlinkSync(target, mine);
    expect(await push()).toEqual([]);
    expect(read(own)).toBe('synced\n');
    rmSync(own);
    expect(await push()).toEqual([]);
  });
});

/** Make the copy to a temp file write half a file, then fail. */
function breakCopy(): void {
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof nodeFs>();
    return {
      ...actual,
      cpSync: (...args: Parameters<typeof actual.cpSync>) => {
        if (!String(args[1]).endsWith('CLAUDE.md.nomad-tmp')) return actual.cpSync(...args);
        actual.writeFileSync(String(args[1]), 'ha');
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      },
    };
  });
  vi.resetModules();
}

it('a push that runs out of disk space keeps the whole old copy', async () => {
  writeFileSync(mine, 'edited\n');
  breakCopy();
  await expect(push()).rejects.toThrow('ENOSPC');
  expect(read(own)).toBe('synced\n');
  expect(inFolder()).toEqual(['CLAUDE.md']);
});

it('a pull that runs out of disk space keeps the whole old file', async () => {
  writeFileSync(mine, 'synced\n');
  breakCopy();
  await expect(pull()).rejects.toThrow('ENOSPC');
  expect(read(mine)).toBe('synced\n');
  expect(readdirSync(w.proj)).toEqual(['CLAUDE.md']);
});

it('a push that cannot put the new copy in place keeps the old one there throughout', async () => {
  writeFileSync(mine, 'edited\n');
  const seen: string[] = [];
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof nodeFs>();
    return {
      ...actual,
      renameSync: (from: string, to: string) => {
        if (!from.endsWith('CLAUDE.md.nomad-tmp')) return actual.renameSync(from, to);
        seen.push(actual.readFileSync(to, 'utf8'));
        throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
      },
    };
  });
  vi.resetModules();
  await expect(push()).rejects.toThrow('EACCES');
  expect(seen).toEqual(['synced\n']);
  expect(read(own)).toBe('synced\n');
  expect(inFolder()).toEqual(['CLAUDE.md']);
});

it('push and pull leave one file under two names alone', async () => {
  linkSync(own, mine);
  const { ino } = lstatSync(own, { bigint: true });
  await push();
  await pull();
  expect(lstatSync(own, { bigint: true }).ino).toBe(ino);
  expect(lstatSync(mine, { bigint: true }).ino).toBe(ino);
});

it('push tells files apart on a drive without file numbers', async () => {
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof nodeFs>();
    const without =
      (stat: typeof actual.statSync) => (path: string, options?: nodeFs.StatSyncOptions) => {
        const found = stat(path, options);
        return found && options?.bigint ? Object.assign(found, { ino: 0n }) : found;
      };
    return {
      ...actual,
      statSync: without(actual.statSync),
      lstatSync: without(actual.lstatSync),
    };
  });
  vi.resetModules();
  writeFileSync(mine, 'edited\n');
  await push();
  expect(read(own)).toBe('edited\n');
});

it.skipIf(isWin || process.getuid?.() === 0)(
  'a push that cannot read the file keeps the synced copy',
  async () => {
    writeFileSync(mine, 'edited\n');
    chmodSync(mine, 0);
    await expect(push()).rejects.toThrow('EACCES');
    expect(read(own)).toBe('synced\n');
  },
);

it('push replaces a file with a folder, and a folder with a file', async () => {
  applyFiles(w.proj, { 'CLAUDE.md/x': 'x\n' });
  await push();
  expect(read(join(own, 'x'))).toBe('x\n');
  applyFiles(w.proj, { 'CLAUDE.md': 'file\n' });
  await push();
  expect(read(own)).toBe('file\n');
  expect(inFolder()).toEqual(['CLAUDE.md']);
});

it('push clears what a killed push left, also when it copies nothing', async () => {
  const stray = `${own}.nomad-tmp`;
  mkdirSync(stray);
  applyFiles(stray, { half: 'ha' });
  const { enforceAllowList } = await import('../../commands/push/allowlist.ts');
  const { readPathMap } = await import('../../core/utils.json.ts');
  const status = gitOut(['status', '--porcelain', '-z', '-uall'], w.repo);
  const map = readPathMap(join(w.repo, 'path-map.json'));
  // A dry run only looks past it. A real push that finds it must not send it.
  expect(() => enforceAllowList(status, map, true)).not.toThrow();
  expect(() => enforceAllowList(status, map)).toThrow('allow-list');
  await push(true);
  expect(existsSync(stray)).toBe(true);
  await push();
  expect(inFolder()).toEqual(['CLAUDE.md']);
});

it('push does not clear a leftover through a link that leads out of the sync repo', async () => {
  const outside = join(tmp, 'outside');
  applyFiles(outside, { 'CLAUDE.md.nomad-tmp': 'not ours\n' });
  symlinkSync(outside, join(w.repo, 'shared', 'extras', 'q'), 'junction');
  const map = { projects: { q: { 'test-host': w.proj } }, extras: { q: ['CLAUDE.md'] } };
  writeFileSync(join(w.repo, 'path-map.json'), JSON.stringify(map));
  await push();
  expect(readdirSync(outside)).toEqual(['CLAUDE.md.nomad-tmp']);
});
