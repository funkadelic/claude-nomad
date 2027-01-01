import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

let tmp: string;
let w: SyncedWorld;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-synced-state-'));
  w = makeSyncedWorld(tmp);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const load = async () => await import('./synced-state.ts');

describe('readSynced', () => {
  it('reads what the upstream commit has, sessions left out, not what HEAD or the disk has', async () => {
    w.upstream({ 'shared/skills/a.md': 'a\n', 'shared/projects/p/s.jsonl': '{}\n' });
    w.rebase();
    applyFiles(w.repo, { 'shared/skills/mine.md': 'mine\n' });
    w.commit();
    const { readSynced } = await load();
    const { theirs, firstCommit } = readSynced(w.repo);
    expect([...theirs.keys()]).toEqual(['shared/settings.base.json', 'shared/skills/a.md']);
    const blob = gitOut(['rev-parse', '@{u}:shared/skills/a.md'], w.repo);
    expect(theirs.get('shared/skills/a.md')).toBe(`100644 ${blob}`);
    expect(firstCommit).toBe(gitOut(['rev-list', '--max-parents=0', 'main'], w.origin));
  });

  it('names a repo with two first commits the same way whatever their order', async () => {
    const before = gitOut(['rev-parse', 'HEAD'], w.repo);
    w.upstreamEdit((clone) => {
      g(['checkout', '-q', '--orphan', 'second'], clone);
      g(['commit', '-q', '-m', 'second root'], clone);
      const second = gitOut(['rev-parse', 'HEAD'], clone);
      g(['checkout', '-q', 'main'], clone);
      g(['merge', '-q', '--allow-unrelated-histories', '-m', 'merge', second], clone);
    });
    w.rebase();
    const second = gitOut(['rev-list', '--max-parents=0', 'main'], w.origin)
      .split('\n')
      .filter((c) => c !== before);
    const { readSynced } = await load();
    const expected = [before, ...second].sort((a, b) => a.localeCompare(b)).join(' ');
    expect(readSynced(w.repo).firstCommit).toBe(expected);
  });

  it('makes the same ids as git in a repo with SHA-256 objects', async () => {
    const repo = join(tmp, 'sha256');
    g(['init', '-q', '--object-format=sha256', repo], tmp);
    const abs = join(repo, 'a.md');
    writeFileSync(abs, 'a\n');
    const file = { abs, path: 'a.md', blob: gitOut(['hash-object', 'a.md'], repo) };
    const { idsOnDisk, readSynced, withBlob } = await load();
    expect(withBlob(repo, [file])).toEqual([file]);
    const state = { ...readSynced(w.repo), commit: file.blob, modes: false };
    const ids = idsOnDisk(state, [{ abs, repoPath: 'a.md', wanted: [] }]);
    expect(ids).toEqual([[`100644 ${file.blob}`]]);
  });

  it('is empty in a folder that is not a git repo, even inside one', async () => {
    applyFiles(w.repo, { 'inner/x': 'x\n' });
    const { readSynced } = await load();
    expect(readSynced(join(w.repo, 'inner'))).toMatchObject({ firstCommit: '', record: undefined });
  });

  it('stops when git cannot read the upstream commit', async () => {
    g(['update-ref', '-d', 'refs/remotes/origin/main'], w.repo);
    g(['update-ref', 'refs/remotes/origin/other', 'HEAD'], w.repo);
    const { readSynced } = await load();
    expect(() => readSynced(w.repo)).toThrow(
      `could not read what the other machines synced. Check the sync repo with \`git -C '${w.repo}' status\``,
    );
  });

  it('treats a record as missing unless this version wrote it about this sync repo', async () => {
    const { readSynced, SYNCED_RECORD_KIND } = await load();
    const { writeManifest } = await import('./manifest.ts');
    const { syncedRecordPath } = await import('../core/config.ts');
    const files = { 'a\0b': { size: 1, mtime: 1, hash: 'h' } };
    const { firstCommit } = readSynced(w.repo);
    const write = (scannerVersion: string, configHash: string): void =>
      writeManifest(syncedRecordPath(), { schema: 1, scannerVersion, configHash, files });

    expect(readSynced(w.repo).record).toBeUndefined();
    write(SYNCED_RECORD_KIND, firstCommit);
    expect(readSynced(w.repo).record).toEqual(files);
    write('shared-links-baseline/1', firstCommit);
    expect(readSynced(w.repo).record).toBeUndefined();
    write(SYNCED_RECORD_KIND, 'another repo');
    expect(readSynced(w.repo).record).toBeUndefined();
    writeFileSync(syncedRecordPath(), '{"schema":1,');
    expect(readSynced(w.repo).record).toBeUndefined();
  });
});

describe('assertTracked', () => {
  const SECRET = 's3cr3t';
  const config = (...args: string[]): void => g(['config', ...args], w.repo);
  const follow = (remote: string): void => config('branch.main.remote', remote);
  const noFetch = (): void => config('--unset', 'remote.origin.fetch');

  /** What `readSynced` says when it refuses. */
  async function refusal(): Promise<string> {
    const { readSynced } = await load();
    try {
      readSynced(w.repo);
    } catch (err) {
      return (err as Error).message;
    }
    return '';
  }

  /** Run the commands in `message` that change something, without a shell. */
  function runFix(message: string): void {
    for (const [, command] of message.matchAll(/^ {2}git (.+)$/gm)) {
      if (command.includes('get-url')) continue;
      const line = command.replace('<address of your sync repo>', w.origin);
      g(
        [...line.matchAll(/"([^"]*)"|\S+/g)].map(([word, quoted]) => quoted ?? word),
        w.repo,
      );
    }
  }

  it.each<[string, () => void]>([
    ['an https address', () => follow(`https://bob:${SECRET}@example.invalid/o.git`)],
    ['an ssh address', () => follow('git@example.invalid:o.git')],
    ['a folder', () => follow(w.origin)],
    ['a remote without a fetch setting', noFetch],
    [
      'a remote that fetches another branch',
      () => config('remote.origin.fetch', '+refs/heads/x:refs/remotes/origin/x'),
    ],
    [
      'an address, and origin without a fetch setting',
      () => {
        follow(w.origin);
        noFetch();
      },
    ],
    [
      'an address, without a remote',
      () => {
        g(['remote', 'remove', 'origin'], w.repo);
        follow(w.origin);
        config('branch.main.merge', 'refs/heads/main');
      },
    ],
    [
      'a branch by its short name',
      () => {
        follow(w.origin);
        config('branch.main.merge', 'main');
      },
    ],
    [
      'an address, and origin that fetches another branch',
      () => {
        follow(w.origin);
        config('remote.origin.fetch', '+refs/heads/x:refs/remotes/origin/x');
      },
    ],
    ...['refs/heads/main', '+refs/heads/main:refs/other/main'].map(
      (fetch): [string, () => void] => [
        `nothing, while origin fetches ${fetch}`,
        () => {
          g(['branch', '--unset-upstream'], w.repo);
          config('remote.origin.fetch', fetch);
        },
      ],
    ),
    [
      'nothing, while origin has no fetch setting',
      () => {
        g(['branch', '--unset-upstream'], w.repo);
        noFetch();
      },
    ],
  ])(
    'refuses a branch that follows %s, with commands that fix it at once',
    async (_what, breakIt) => {
      breakIt();
      const message = await refusal();
      expect(message).toContain('git does not keep track of the remote branch');
      expect(message).not.toMatch(/s3cr3t|example\.invalid/);
      runFix(message);
      w.rebase();
      expect(await refusal()).toBe('');
      expect(gitOut(['rev-parse', '--abbrev-ref', '@{u}'], w.repo)).toBe('origin/main');
    },
  );

  it.each<[string, () => void]>([
    ['itself', () => undefined],
    ['another one', () => g(['branch', '-q', '--set-upstream-to=base'], w.repo)],
    [
      'one with the name to follow, from a branch only this machine has',
      () => g(['checkout', '-q', '-b', 'work', '--track', 'main'], w.repo),
    ],
    ['one that is gone', () => config('branch.main.merge', 'refs/heads/gone')],
    [
      'another one the remote has too',
      () => {
        g(['push', '-q', 'origin', 'base'], w.repo);
        g(['branch', '-q', '--set-upstream-to=base'], w.repo);
      },
    ],
    [
      'the copy of a remote branch',
      () => {
        g(['checkout', '-q', '-b', 'work'], w.repo);
        config('branch.work.remote', '.');
        config('branch.work.merge', 'refs/remotes/origin/main');
      },
    ],
  ])('refuses a branch that follows one on this machine: %s', async (_what, breakIt) => {
    g(['branch', 'base'], w.repo);
    follow('.');
    breakIt();
    const message = await refusal();
    expect(message).toMatch(/follows a branch on this machine \(`branch\.\w+\.remote` is `\.`\)/);
    runFix(message);
    w.rebase();
    expect(await refusal()).toBe('');
    expect(gitOut(['rev-parse', '--abbrev-ref', '@{u}'], w.repo)).toBe('origin/main');
  });

  it('suggests the branch of the same name when git has fetched none yet', async () => {
    g(['branch', 'base'], w.repo);
    g(['branch', '-q', '--set-upstream-to=base'], w.repo);
    g(['update-ref', '-d', 'refs/remotes/origin/main'], w.repo);
    expect(await refusal()).toContain('"branch.main.merge" "refs/heads/main"');
  });

  it('refuses an address of another repo, although origin is empty', async () => {
    const empty = join(tmp, 'empty.git');
    g(['init', '-q', '--bare', empty], tmp);
    g(['remote', 'set-url', 'origin', empty], w.repo);
    g(['update-ref', '-d', 'refs/remotes/origin/main'], w.repo);
    follow(w.origin);
    expect(await refusal()).toContain('git does not keep track of the remote branch');
    follow(empty);
    expect(await refusal()).toBe('');
  });

  it('keeps the remote branch that is set, although one with the local name exists', async () => {
    g(['checkout', '-q', '-b', 'work', '--track', 'origin/main'], w.repo);
    g(['push', '-q', 'origin', 'work'], w.repo);
    config('branch.work.remote', w.origin);
    expect(await refusal()).toContain('"branch.work.merge" "refs/heads/main"');
  });

  it('does not suggest a remote without an address', async () => {
    config('remote.x.push', 'main');
    follow('x');
    expect(await refusal()).toContain('remote get-url origin\n');
  });

  it('names the only remote when it is not origin', async () => {
    g(['remote', 'rename', 'origin', 'backup'], w.repo);
    g(['branch', '--unset-upstream'], w.repo);
    config('--unset', 'remote.backup.fetch');
    const message = await refusal();
    expect(message).not.toContain('origin');
    runFix(message);
    w.rebase();
    expect(gitOut(['rev-parse', '--abbrev-ref', '@{u}'], w.repo)).toBe('backup/main');
  });

  it('stops after a pull that left no copy, whatever the settings are', async () => {
    const { assertTracked } = await load();
    expect(() => assertTracked(w.repo, true)).not.toThrow();
    g(['branch', '--unset-upstream'], w.repo);
    expect(() => assertTracked(w.repo, true)).toThrow('git does not keep track');
  });

  it('puts the address check first, or asks for the address when there is none', async () => {
    follow(w.origin);
    expect(await refusal()).toMatch(/sync repo:\n {2}git -C "[^"\\]+" remote get-url origin\n/);
    g(['remote', 'remove', 'origin'], w.repo);
    follow(w.origin);
    expect(await refusal()).toMatch(
      /try again:\n {2}git -C "[^"\\]+" config --replace-all "remote\.origin\.url" <address/,
    );
  });

  it('gives commands that also work before the first commit', async () => {
    const { assertTracked } = await load();
    const repo = join(tmp, 'new');
    g(['init', '-q', '-b', 'main', repo], tmp);
    g(['remote', 'add', 'origin', w.origin], repo);
    g(['config', 'branch.main.remote', w.origin], repo);
    let message = '';
    try {
      assertTracked(repo);
    } catch (err) {
      message = (err as Error).message;
    }
    runFix(message);
    g(['pull', '-q', '--rebase'], repo);
    expect(gitOut(['rev-parse', '--abbrev-ref', '@{u}'], repo)).toBe('origin/main');
  });

  it('leaves a branch that follows nothing to git, which says why it cannot pull', async () => {
    const { assertTracked } = await load();
    g(['branch', '--unset-upstream'], w.repo);
    expect(() => assertTracked(w.repo)).not.toThrow();
  });

  it('accepts a missing copy that a fetch brings back, and a detached HEAD', async () => {
    const { assertTracked } = await load();
    g(['update-ref', '-d', 'refs/remotes/origin/main'], w.repo);
    expect(() => assertTracked(w.repo)).not.toThrow();
    g(['checkout', '-q', '--detach'], w.repo);
    expect(() => assertTracked(w.repo)).not.toThrow();
  });

  it('finds an empty origin on a detached HEAD too, and nothing outside a repo', async () => {
    const { emptyRemote } = await load();
    const empty = join(tmp, 'empty.git');
    g(['init', '-q', '--bare', empty], tmp);
    g(['remote', 'set-url', 'origin', empty], w.repo);
    g(['checkout', '-q', '--detach'], w.repo);
    expect(emptyRemote(w.repo)).toBe('origin');
    expect(emptyRemote(tmp)).toBeUndefined();
  });

  it('accepts an empty origin and a repo without a remote', async () => {
    const { readSynced } = await load();
    const [empty, repo] = [join(tmp, 'empty.git'), join(tmp, 'new')];
    g(['init', '-q', '--bare', empty], tmp);
    g(['init', '-q', '-b', 'main', repo], tmp);
    expect(readSynced(repo).firstCommit).toBe('');
    g(['remote', 'add', 'origin', empty], repo);
    g(['config', 'branch.main.remote', empty], repo);
    expect(readSynced(repo).firstCommit).toBe('');
  });
});

describe('ignoredIn', () => {
  // Windows has no file names with `:` or a line break.
  const POSIX_ONLY = process.platform === 'win32' ? [] : [':(glob)x.log', 'n\nl.log'];
  const ODD = [join('data', 'd.csv'), join('sub', 'x.log'), 'a b.log', ...POSIX_ONLY];

  it('reads the ignore files of a folder that is no repo, odd names included', async () => {
    const dir = join(tmp, 'outside');
    const files = Object.fromEntries(
      [...ODD, 'plain.md', join('sub', 'keep.log')].map((f) => [f, 'x\n']),
    );
    applyFiles(dir, { ...files, '.gitignore': '*.log\ndata/\n', 'sub/.gitignore': '!keep.log\n' });
    // A skill can be a clone of its own.
    applyFiles(dir, { 'clone/.gitignore': 'secret\n', 'clone/secret': 'x\n' });
    g(['init', '-q'], join(dir, 'clone'));
    const { ignoredIn } = await import('./synced-ignore.ts');
    const ignored = ignoredIn(w.repo, dir, [
      ...Object.keys(files),
      join('clone', 'secret'),
      join('clone', '.git', 'HEAD'),
    ]);
    for (const f of [...ODD, join('clone', 'secret')]) expect(ignored?.has(f), f).toBe(true);
    for (const f of ['plain.md', join('sub', 'keep.log')]) expect(ignored?.has(f), f).toBe(false);
    expect(ignoredIn(w.repo, dir, ['plain.md'])).toEqual(new Set());
  });

  it('has no answer when git fails', async () => {
    const { ignoredIn } = await import('./synced-ignore.ts');
    expect(ignoredIn(join(tmp, 'missing'), tmp, ['x'])).toBeUndefined();
  });
});

describe('idsOnDisk', () => {
  const ATTRIBUTES = [
    '',
    '* text',
    '* -text',
    '* text=auto',
    '* eol=lf',
    '* eol=crlf',
    '* -text eol=lf',
    '* crlf',
    '* -crlf',
    '* crlf=input',
    '* text=auto -crlf',
  ];

  it('agrees with git about which CRLF files are stored with LF', async () => {
    const file = join(w.repo, 'shared', 'a.md');
    applyFiles(w.repo, { 'shared/a.md': 'one\r\ntwo\r\n' });
    const { idsOnDisk, readSynced } = await load();
    const stored = (...args: string[]): string =>
      execFileSync('git', ['hash-object', ...args], { cwd: w.repo, input: 'one\r\ntwo\r\n' })
        .toString()
        .trim();
    const lf = gitOut(['hash-object', '--no-filters', '--stdin-paths'], w.repo);
    expect(lf).toBe('');
    const lfId = `100644 ${execFileSync('git', ['hash-object', '--stdin'], {
      cwd: w.repo,
      input: 'one\ntwo\n',
    })
      .toString()
      .trim()}`;

    for (const autocrlf of [undefined, 'false', 'true', 'input', 'Input', 'YES']) {
      if (autocrlf !== undefined) g(['config', 'core.autocrlf', autocrlf], w.repo);
      const state = readSynced(w.repo);
      for (const line of ATTRIBUTES) {
        writeFileSync(join(w.repo, '.gitattributes'), `${line}\n`);
        const ids = idsOnDisk(state, [{ abs: file, repoPath: 'shared/a.md', wanted: [lfId] }]);
        const git = `100644 ${stored('--path', 'shared/a.md', '--stdin')}`;
        expect(ids[0].includes(git), `${line} / ${autocrlf}`).toBe(true);
        expect(ids[0].includes(lfId), `${line} / ${autocrlf}`).toBe(git === lfId);
      }
    }
  });

  it('gives only the plain id when that is wanted and one is enough', async () => {
    const { idsOnDisk, readSynced } = await load();
    g(['config', 'core.autocrlf', 'true'], w.repo);
    const state = readSynced(w.repo);
    const [crlf, lf] = ['crlf', 'lf'].map((name) => join(w.repo, name));
    writeFileSync(crlf, 'one\r\n');
    writeFileSync(lf, 'one\n');
    const [[crlfId], [lfId]] = idsOnDisk(
      state,
      [crlf, lf].map((abs) => ({ abs, repoPath: 'shared/a.md', wanted: [] })),
    );
    const ids = (wanted: string[], isOneEnough?: boolean): string[] =>
      idsOnDisk(state, [{ abs: crlf, repoPath: 'shared/a.md', wanted }], isOneEnough)[0];
    expect(ids([crlfId, lfId])).toEqual([crlfId, lfId]);
    expect(ids([crlfId, lfId], true)).toEqual([crlfId]);
    expect(ids([lfId], true)).toEqual([crlfId, lfId]);
  });

  it('on native Windows ignores modes and reads a link target with forward slashes', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.stubEnv('USERPROFILE', w.home);
    const { symlinkSync } = await import('node:fs');
    const link = join(w.repo, 'shared', 'link');
    symlinkSync(String.raw`..\b.md`, link);
    const { idsOnDisk, readSynced } = await load();
    const state = readSynced(w.repo);
    expect(state.modes).toBe(false);
    const [[id]] = idsOnDisk(state, [{ abs: link, repoPath: 'shared/link', wanted: [] }]);
    platform.mockRestore();
    writeFileSync(join(w.repo, 'plain'), '../b.md');
    expect(id).toBe(`100644 ${gitOut(['hash-object', '--no-filters', 'plain'], w.repo)}`);
    expect(readFileSync(join(w.repo, 'plain'), 'utf8')).toBe('../b.md');
  });
});

it('asks git about the line endings of any number of long paths', async () => {
  g(['config', 'core.autocrlf', 'true'], w.repo);
  const abs = join(tmp, 'a.md');
  writeFileSync(abs, 'x\n');
  const wanted = [`100644 ${gitOut(['hash-object', abs], w.repo).trim()}`];
  writeFileSync(abs, 'x\r\n');
  // The answer for all of them at once is more than nomad reads from one command.
  const paths = Array.from({ length: 6500 }, (_, i) => `${'a'.repeat(3600)}${i}`);
  const { idsOnDisk, readSynced } = await load();
  const files = paths.map((repoPath) => ({ abs, repoPath, wanted }));
  const ids = idsOnDisk(readSynced(w.repo), files);
  expect(ids.filter((own) => own.includes(wanted[0]))).toHaveLength(paths.length);
});
