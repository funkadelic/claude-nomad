import {
  appendFileSync,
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
import type * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';

// Each pull runs real git several times. The word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const EXTRAS = 'shared/extras/p';
const PLANNING = `${EXTRAS}/.planning/notes`;
/** A folder of each kind, in the sync repo. */
const FOLDERS = ['shared/skills/tool', `${EXTRAS}/.claude/commands`, PLANNING];
/** Git on native Windows may check links out as plain files. */
const onPosix = it.skipIf(process.platform === 'win32');

let tmp: string;
let w: SyncedWorld;
let said: string[];

/** Where a pull puts the sync repo's `folder` on this machine. */
const localOf = (folder: string): string =>
  folder.startsWith(EXTRAS)
    ? join(w.proj, folder.slice(EXTRAS.length))
    : join(w.home, '.claude', folder.slice('shared/'.length));

/** Run a pull in this process. */
const pull = async (opts: { dryRun?: boolean } = {}): Promise<void> => {
  vi.resetModules();
  const { runPullCore } = await import('./pull.ts');
  runPullCore(opts);
};

/** On the other machine, put a link to `target` at `rel` in each of `folders`, and push. */
const linkUpstream = (rel: string, target: string, folders = FOLDERS): void =>
  w.upstreamEdit((clone) => {
    for (const folder of folders) {
      rmSync(join(clone, folder, rel), { recursive: true });
      symlinkSync(target, join(clone, folder, rel));
    }
  });

/** Every backup of a file called `name`, by content. */
const backupsOf = (name: string): string[] => {
  const root = join(w.home, '.cache', 'claude-nomad', 'backup');
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.name === name && e.isFile())
    .map((e) => readFileSync(join(e.parentPath, name), 'utf8'));
};

/** Every path under this machine's synced folders, with its link target or content. */
const snapshot = (): string[] =>
  FOLDERS.flatMap((folder) =>
    readdirSync(localOf(folder), { recursive: true, withFileTypes: true }).map((e) => {
      const path = join(e.parentPath, e.name);
      if (e.isSymbolicLink()) return `${path} -> ${readlinkSync(path)}`;
      return e.isFile() ? `${path} ${readFileSync(path, 'utf8')}` : path;
    }),
  );

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-replaced-file-'));
  w = makeSyncedWorld(tmp);
  mkdirSync(join(w.home, '.claude'));
  said = [];
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void said.push(args.join(' ')));
  }
  const map = {
    projects: { p: { 'test-host': w.proj } },
    extras: { p: ['.claude', '.planning'] },
  };
  const texts = { 'a.md': 'a\n', 'sub/b.md': 'b\n', 'other.md': 'other\n' };
  w.upstreamEdit((clone) => {
    for (const folder of FOLDERS) applyFiles(join(clone, folder), texts);
    applyFiles(clone, { 'path-map.json': JSON.stringify(map) });
  });
  await pull();
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('pull when a file became a link', () => {
  onPosix.each([
    ['a file', '../a.md'],
    ['a folder', '../sub'],
    ['nothing', 'nowhere'],
    ['itself', 'b.md'],
  ])('replaces the local file with a link to %s, and saves the file', async (_what, target) => {
    linkUpstream('sub/b.md', target);
    linkUpstream('a.md', 'other.md');
    const before = snapshot();
    await pull({ dryRun: true });
    expect(snapshot()).toEqual(before);

    await pull();

    for (const folder of FOLDERS) {
      expect(readlinkSync(join(localOf(folder), 'sub', 'b.md'))).toBe(target);
      expect(readlinkSync(join(localOf(folder), 'a.md'))).toBe('other.md');
    }
    expect(backupsOf('b.md')).toEqual(FOLDERS.map(() => 'b\n'));
    const after = snapshot();
    await pull();
    expect(snapshot()).toEqual(after);
  });

  onPosix(
    'puts the file back when the link becomes a file, without writing through it',
    async () => {
      const outside = join(tmp, 'outside.md');
      writeFileSync(outside, 'mine\n');
      linkUpstream('a.md', outside);
      await pull();
      w.upstream(Object.fromEntries(FOLDERS.map((f) => [`${f}/a.md`, 'again\n'])));

      await pull();

      for (const folder of FOLDERS) {
        expect(lstatSync(join(localOf(folder), 'a.md')).isFile()).toBe(true);
        expect(readFileSync(join(localOf(folder), 'a.md'), 'utf8')).toBe('again\n');
      }
      expect(readFileSync(outside, 'utf8')).toBe('mine\n');
    },
  );

  // Windows needs the kind, and could only guess it before the folder is here.
  onPosix.each([
    ['sub', 'dir'],
    ['other.md', undefined],
  ])('makes a link to %s of the kind %s', async (target, kind) => {
    linkUpstream('a.md', target, [PLANNING]);
    const kinds: unknown[] = [];
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof nodeFs>();
      const symlink: typeof symlinkSync = (to, path, type) => {
        if (dirname(String(path)) === localOf(PLANNING)) kinds.push(type);
        actual.symlinkSync(to, path, type);
      };
      return { ...actual, symlinkSync: symlink };
    });
    await pull();
    expect(kinds).toEqual([kind]);
  });

  onPosix('deletes other files in the same pull', async () => {
    linkUpstream('a.md', 'sub/b.md', [PLANNING]);
    w.upstream({ [`${PLANNING}/other.md`]: null });
    await pull();
    expect(readlinkSync(join(localOf(PLANNING), 'a.md'))).toBe('sub/b.md');
    expect(existsSync(join(localOf(PLANNING), 'other.md'))).toBe(false);
  });

  onPosix.each(['symlinkSync', 'renameSync'] as const)(
    'keeps the file and says so when the link cannot be made: %s fails',
    async (broken) => {
      linkUpstream('a.md', 'other.md');
      const isIn = (path: unknown): boolean =>
        FOLDERS.some((f) => dirname(String(path)) === localOf(f));
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof nodeFs>();
        const refuse = (from: string, to: string): void => {
          if (isIn(to)) throw new Error('EPERM: links are not allowed');
          actual[broken](from, to);
        };
        return { ...actual, [broken]: refuse };
      });

      await pull();

      for (const folder of FOLDERS) {
        const file = join(localOf(folder), 'a.md');
        expect(lstatSync(file).isFile()).toBe(true);
        expect(readFileSync(file, 'utf8')).toBe('a\n');
        expect(said.join('\n')).toContain(`kept the file ${file}: the synced version is a link`);
        expect(readdirSync(localOf(folder)).sort()).toEqual(['a.md', 'other.md', 'sub']);
      }
      vi.doUnmock('node:fs');
      await pull();
      for (const folder of FOLDERS) {
        expect(readlinkSync(join(localOf(folder), 'a.md'))).toBe('other.md');
      }
    },
  );

  onPosix('keeps a .planning file when git cannot look it up', async () => {
    linkUpstream('a.md', 'other.md', [PLANNING]);
    w.rebase();
    g(['branch', '--unset-upstream'], w.repo);
    vi.resetModules();
    const { remapExtrasPull } = await import('../../sync/extras/extras.ts');
    remapExtrasPull('20260101-000000');
    expect(readFileSync(join(localOf(PLANNING), 'a.md'), 'utf8')).toBe('a\n');
  });
});

describe('pull when a .planning file became a link or a folder', () => {
  const toFolder = (name: string): void =>
    w.upstreamEdit((clone) =>
      applyFiles(join(clone, PLANNING), { [name]: null, [`${name}/n`]: 'n\n' }),
    );

  it('keeps a file with changes never sent, and says what push does with it', async () => {
    const isLinked = process.platform !== 'win32';
    const files = ['a.md', 'other.md'].map((name) => join(localOf(PLANNING), name));
    for (const file of files) appendFileSync(file, 'mine\n');
    if (isLinked) linkUpstream('a.md', 'sub', [PLANNING]);
    toFolder('other.md');

    await pull({ dryRun: true });
    await pull();

    expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(['a\nmine\n', 'other\nmine\n']);
    const about = (file: string): string | undefined =>
      said.find((line) => line.includes(`kept ${file}: it has changes that were never synced`));
    expect(said.join('\n')).not.toContain('keeping locally-edited');
    if (isLinked) expect(about(files[0])).toContain('your next push replaces the link');
    expect(about(files[1])).toContain('`nomad push` stops until you do');
  });

  it('replaces an unedited file with CRLF line endings that git would convert', async () => {
    w.upstream({ [`${PLANNING}/crlf.md`]: 'x\r\n' });
    await pull();
    g(['config', 'core.autocrlf', 'true'], w.repo);
    toFolder('crlf.md');
    await pull();
    expect(existsSync(join(localOf(PLANNING), 'crlf.md', 'n'))).toBe(true);
  });
});

describe('pull when a file became a folder, or a folder something else', () => {
  it('replaces the local file with the folder, and saves the file', async () => {
    w.upstreamEdit((clone) =>
      applyFiles(clone, {
        ...Object.fromEntries(FOLDERS.map((f) => [`${f}/a.md`, null])),
        ...Object.fromEntries(FOLDERS.map((f) => [`${f}/a.md/new.md`, 'new\n'])),
      }),
    );
    await pull();
    for (const folder of FOLDERS) {
      expect(readFileSync(join(localOf(folder), 'a.md', 'new.md'), 'utf8')).toBe('new\n');
    }
    expect(backupsOf('a.md')).toEqual(FOLDERS.map(() => 'a\n'));
    expect(said.join('\n')).not.toContain('keeping locally-edited');
  });

  onPosix('stops with advice when a .planning folder became a link, and keeps it', async () => {
    w.upstream({ [`${PLANNING}/su\nb/c.md`]: 'c\n' });
    await pull();
    const local = join(localOf(PLANNING), 'su\nb');
    const shown = join(localOf(PLANNING), String.raw`su\u000ab`);
    writeFileSync(join(local, 'only-here.md'), 'mine\n');
    linkUpstream('su\nb', 'a.md', [PLANNING]);
    await expect(pull()).rejects.toThrow(
      `(${shown}): a file/directory type changed upstream; move the local one aside`,
    );
    expect(readFileSync(join(local, 'only-here.md'), 'utf8')).toBe('mine\n');
  });
});
