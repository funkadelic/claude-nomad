import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dropSessionFromStaged } from '../commands/push/recovery/drop.ts';
import { loadSelectionForPush } from '../commands/push/selection.ts';
import { backupBase, HOST, manifestPath, MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitInit, gitOut, makeBareOrigin } from '../test-support/git.ts';
import { forgetMissingSessions } from './forget-missing.ts';
import { knownFiles, readManifest, writeManifest, type Manifest } from './manifest.ts';
import { noteRewrite, noteStaged, type Rewrites } from './remap.base.ts';
import { blobInRepo } from './remap.theirs.ts';
import { remapPull, remapPush } from './remap.ts';
import { readSynced } from './synced-state.ts';

describe('session files another machine changed', () => {
  const P = 'shared/projects/p';
  const REF = 'refs/nomad/synced';
  let root: string;
  let repo: string;
  /** This machine's session folder of project `p`. */
  let local: string;

  const put = (file: string, body: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  const here = (rel: string, body: string): void => put(join(local, rel), body);
  const gone = (...rels: string[]): void => {
    for (const rel of rels) rmSync(join(local, rel), { recursive: true });
  };
  const map = (projects: Record<string, string>): void => {
    const hosts = Object.entries(projects).map(([p, path]) => [p, { [HOST]: path }]);
    put(
      join(repo, 'path-map.json'),
      JSON.stringify({ projects: Object.fromEntries(hosts) as unknown }),
    );
  };
  const publish = (): void => {
    g(['add', '-A'], repo);
    g(['commit', '-q', '--allow-empty', '-m', 'synced'], repo);
    g(['push', '-q', '-u', '-f', 'origin', 'HEAD:main'], repo);
  };
  /** Another machine syncs `files`; `null` deletes one. The repo folder follows, as after a rebase. */
  const there = (files: Record<string, string | null>): void => {
    for (const [rel, body] of Object.entries(files)) {
      rmSync(join(repo, P, rel), { recursive: true, force: true });
      if (body !== null) put(join(repo, P, rel), body);
    }
    publish();
  };
  const inRepo = (rel: string): string | undefined =>
    existsSync(join(repo, P, rel)) ? readFileSync(join(repo, P, rel), 'utf8') : undefined;

  /** Run `fn` and return its result with all it printed. */
  const listen = <T>(fn: () => T): { result: T; all: string } => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((how) =>
      vi.spyOn(console, how).mockImplementation((line) => void lines.push(String(line))),
    );
    try {
      return { result: fn(), all: lines.join('\n') };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };
  const pull = (): string => listen(() => remapPull('20261222-000000')).all;
  const entries = (): Manifest['files'] => knownFiles(readManifest(manifestPath()));
  /** Rewrite the manifest's entries. */
  const edit = (change: (files: Manifest['files']) => void): void => {
    const manifest = readManifest(manifestPath())!;
    change(manifest.files);
    writeManifest(manifestPath(), manifest);
  };
  /** Leave the manifest as an older nomad wrote it. */
  const makeOld = (): void => {
    edit((files) => Object.values(files).forEach((entry) => delete entry.blob));
    g(['update-ref', '-d', REF], repo);
  };

  const squash = (): void => {
    g(['update-ref', '-d', REF], repo);
    g(['checkout', '-q', '--orphan', 'squashed'], repo);
    publish();
  };

  type Opts = {
    full?: boolean;
    /** What happens between the check for changes and the copy. */
    meanwhile?: () => void;
    /** What leak recovery does before the commit. */
    recovery?: (rewrites: Rewrites) => void;
    /** Whether recovery leaves anything to commit. */
    isSent?: boolean;
    /** Whether the push stops after recovery. */
    isStopped?: boolean;
    /** Files where the rebase merged both changes. */
    merged?: string[];
  };
  const namesIn = (all: string, re: RegExp): string[] =>
    (re.exec(all)?.[1] ?? '').replaceAll(`${P}/`, '').split(', ').filter(Boolean).sort();
  const saidIn = (all: string) => ({
    kept: namesIn(all, /different here: (.*?)\. As far as/s),
    clashes: namesIn(all, /another kind here [^:]*: (.*?)\. As far as/s),
    spared: namesIn(all, /that you deleted here, because .*? too: (.*?)\. The next/s),
    replaced: namesIn(all, /may have changed too: (.*?)\. The other/s),
  });

  /**
   * Dry run and real push, as `nomad push` does them but for the leak scan. Both must say the same
   * and list the same projects, and the dry run must change nothing.
   */
  const push = (o: Opts = {}) => {
    const { full = false, meanwhile, recovery, isSent = true, isStopped, merged } = o;
    const old = readManifest(manifestPath());
    const sel = loadSelectionForPush(join(repo, 'path-map.json'), old, 'v', 'c', full);
    const isMerged = merged && new Set(merged.map((rel) => `${P}/${rel}`));
    const synced = isMerged && { ...readSynced(repo), merged: isMerged };
    const opts = { selection: sel.selection, deleted: sel.deleted, old, synced };
    meanwhile?.();
    const status = (): string => gitOut(['status', '--porcelain', '-uall'], repo);
    const before = status();
    const dry = listen(() => remapPush('20261222-000000', { ...opts, dryRun: true }));
    expect(status()).toBe(before);
    const rewrites: Rewrites = new Map();
    const real = listen(() => {
      const result = remapPush('20261222-000000', opts);
      if (status() === '') {
        result.reportReplaced!(false);
        return result;
      }
      recovery?.(rewrites);
      if (isStopped) {
        result.recordRedacted!(rewrites, '20261222-000000');
        return result;
      }
      if (!isSent) {
        result.reportReplaced!(false);
        return result;
      }
      publish();
      result.settle!(sel.newManifest, rewrites);
      writeManifest(manifestPath(), sel.newManifest);
      result.reportReplaced!(true);
      return result;
    });
    // Leak recovery can drop a file, which a dry run cannot know.
    if (recovery === undefined) expect(saidIn(dry.all)).toEqual(saidIn(real.all));
    expect(dry.result.wouldPush).toEqual(real.result.pushed);
    expect(dry.result.withheld).toEqual(real.result.withheld);
    if (synced) expect(synced.spare).toEqual(real.result.withheld);
    return {
      ...saidIn(real.all),
      all: real.all,
      dry: dry.all,
      pushed: real.result.pushed,
    };
  };
  /** What Redact does to a local file. */
  const redact = (rewrites: Rewrites, rel: string, body: string): void => {
    const file = join(local, rel);
    const before = statSync(file);
    const saved = join(backupBase(), '20261222-000000', relative(join(root, '.claude'), file));
    cpSync(file, saved, { force: false, preserveTimestamps: true });
    writeFileSync(file, body);
    noteRewrite(rewrites, file, before, statSync(file));
  };
  /** What Drop does to a session. */
  const drop = (sid: string): void => {
    g(['add', '-A'], repo);
    dropSessionFromStaged(sid, { projects: { p: {} } });
  };
  /** This machine writes and pushes `files`. */
  const sent = (files: Record<string, string>): void => {
    for (const [rel, body] of Object.entries(files)) here(rel, body);
    push();
  };
  /** Run `fn` with a stand-in for git on the PATH that first runs `script` for one git command. */
  const whileGit = (command: string, script: string, fn: () => void): void => {
    const git = execFileSync('which', ['git']).toString().trim();
    const bin = join(root, 'bin');
    // It waits, as file times can be 10 ms apart at best.
    const edit = `case " $* " in *" ${command} "*) sleep 0.1; ${script};; esac`;
    put(join(bin, 'git'), `#!/bin/sh\n${edit}\nexec '${git}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const path = process.env.PATH!;
    vi.stubEnv('PATH', `${bin}:${path}`);
    fn();
    vi.stubEnv('PATH', path);
  };
  const quiet = { kept: [], clashes: [], spared: [], replaced: [] };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nomad-their-sessions-'));
    repo = join(root, 'claude-nomad');
    mkdirSync(repo);
    gitInit(repo);
    g(['remote', 'add', 'origin', makeBareOrigin(root)], repo);
    vi.stubEnv('HOME', root);
    vi.stubEnv('NOMAD_REPO', repo);
    mkdirSync(join(root, 'tmp'));
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, join(root, 'tmp'));
    const project = join(root, 'proj');
    local = join(root, '.claude', 'projects', encodePath(project));
    mkdirSync(local, { recursive: true });
    map({ p: project });
    there({ 'seed.jsonl': '1\n' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    const leftovers = readdirSync(join(root, 'tmp'));
    rmSync(root, { recursive: true, force: true });
    // Nothing of what was read to compare may stay behind.
    expect(leftovers).toEqual([]);
  });

  describe('changed here too', () => {
    it.each([false, true])('sends each one and names it (full scan: %s)', (full) => {
      const files = { 's.jsonl': '1\n', 's/sub.jsonl': '1\n', 'memory/n.md': '1\n' };
      sent(files);
      there({ 's.jsonl': '1\n2b\n', 's/sub.jsonl': '1\n2b\n', 'memory/n.md': '2b\n' });
      for (const rel of Object.keys(files)) here(rel, '1\n2a\n');
      const said = push({ full });
      expect(said.replaced).toEqual(['memory/n.md', 's.jsonl', 's/sub.jsonl']);
      expect(said).toMatchObject({ kept: [], spared: [], pushed: ['p'] });
      expect(said.all).toContain("this machine's copy replaced 3 session files");
      expect(said.dry).toContain("this machine's copy would replace 3 session files");
      for (const rel of Object.keys(files)) expect(inRepo(rel)).toBe('1\n2a\n');
    });

    it('names what it replaces in a new clone of the sync repo too', () => {
      sent({ 'n/a.md': 'old' });
      there({ 'n/a.md': 'theirs' });
      g(['update-ref', '-d', REF], repo);
      here('n/a.md', 'mine');
      expect(push()).toMatchObject({ ...quiet, replaced: ['n/a.md'] });
    });

    it('names what it replaces with only the record of an older nomad', () => {
      sent({ 'n/a.md': 'old' });
      makeOld();
      there({ 'n/a.md': 'theirs' });
      here('n/a.md', 'new');
      expect(push()).toMatchObject({ ...quiet, replaced: ['n/a.md'] });
    });

    it('names ten files and counts the rest, also with more files than one git command takes', () => {
      const all = (body: string): Record<string, string> =>
        Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`memory/${i}.md`, `${body}${i}`]));
      sent(all('old'));
      there(all('theirs'));
      rmSync(manifestPath());
      for (let i = 0; i < 12; i++) here(`memory/${i}.md`, 'mine');
      const said = push();
      expect(said.all).toContain('kept 48 session files');
      expect(said.kept.at(-1)).toMatch(/ and 38 more$/);
      expect(said.replaced.at(-1)).toMatch(/ and 2 more$/);
      expect(inRepo('memory/3.md')).toBe('mine');
      expect(inRepo('memory/50.md')).toBe('theirs50');
    });

    it.skipIf(process.platform === 'win32')('a file name cannot break anything', () => {
      const name = 'memory/a"\\b\nc.md;touch PWNED';
      sent({ [name]: 'old' });
      there({ [name]: 'theirs' });
      expect(push({ full: true }).all).toContain('kept 1 session file');
      here(name, 'mine');
      const { all } = push();
      expect(all).toContain(String.raw`memory/a"\b\u000ac.md;touch PWNED`);
      const command = /run `(git -C .*)`$/s.exec(all)![1];
      const out = join(root, 'out');
      mkdirSync(out);
      execFileSync('bash', ['-c', command], { cwd: out });
      expect(readdirSync(out)).toEqual(['other-version.md;touch PWNED']);
      expect(readFileSync(join(out, 'other-version.md;touch PWNED'), 'utf8')).toBe('theirs');
    });

    it('a name spelled differently there is the same file only on a disk that ignores case', () => {
      sent({ 'memory/n.md': 'mine' });
      there({ 'memory/n.md': null });
      there({ 'memory/N.md': 'theirs' });
      const [synced, spelled] = ['N.md', 'n.md'].map((name) => join(repo, P, 'memory', name));
      if (existsSync(spelled)) {
        expect(push({ full: true })).toMatchObject({ ...quiet, kept: ['memory/n.md'] });
        here('memory/n.md', 'mine, changed');
      } else {
        // Two files here, also when a stopped push left its copy behind.
        put(spelled, 'left over');
        here('memory/n.md', 'mine, changed');
        expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
        expect([inRepo('memory/N.md'), inRepo('memory/n.md')]).toEqual(['theirs', 'mine, changed']);
        there({ 'memory/n.md': null });
        // A hard link stands in for a disk that ignores case.
        linkSync(synced, spelled);
        here('memory/n.md', 'mine, changed again');
      }
      expect(push()).toMatchObject({ ...quiet, replaced: ['memory/N.md'] });
    });
  });

  describe('put back here to an earlier version', () => {
    it.each([
      ['longer', 'v1, a long first version\n', 'v2\n'],
      ['shorter', 'v1\n', 'v2, a long second version\n'],
    ])('%s: is sent and names what it replaces', (_name, first, second) => {
      sent({ 'n/a.md': first });
      sent({ 'n/a.md': second });
      pull();
      there({ 'n/a.md': `${second}more\n` });
      here('n/a.md', first);
      expect(push()).toMatchObject({ ...quiet, replaced: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe(first);
    });

    it('is sent without a pull since the later version went out', () => {
      sent({ 'n/a.md': 'v1' });
      sent({ 'n/a.md': 'v2' });
      there({ 'n/a.md': 'v3' });
      here('n/a.md', 'v1');
      expect(push()).toMatchObject({ replaced: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe('v1');
    });

    it('is sent after pushes that kept the later version back or did not look at it', () => {
      sent({ 'n/a.md': 'v1' });
      sent({ 'n/a.md': 'v2' });
      sent({ 'other.jsonl': '1\n' });
      there({ 'n/a.md': 'v3' });
      here('other.jsonl', '1\n2\n');
      expect(push({ full: true })).toMatchObject({ kept: ['n/a.md'] });
      sent({ 'other.jsonl': '1\n2\n3\n' });
      here('n/a.md', 'v1');
      expect(push()).toMatchObject({ ...quiet, replaced: ['n/a.md'] });
    });

    it('is sent on a machine that only pulled', () => {
      there({ 'n/a.md': 'v1' });
      there({ 'n/a.md': 'v2' });
      pull();
      there({ 'n/a.md': 'v3' });
      here('n/a.md', 'v1');
      expect(push()).toMatchObject({ ...quiet, replaced: ['n/a.md'] });
    });

    it.each(['n/a.md', 's.jsonl'])('undoes in %s what a pull brought, silently', (rel) => {
      sent({ [rel]: 'v1\n' });
      there({ [rel]: 'v1\nv2\n' });
      pull();
      here(rel, 'v1\n');
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      expect(inRepo(rel)).toBe('v1\n');
    });
  });

  describe('not changed here', () => {
    it.each<[string, () => void]>([
      ['with a record', () => undefined],
      ['with the record of an older nomad', () => makeOld()],
      ['without a record', () => rmSync(manifestPath())],
      ['with a damaged record', () => edit((f) => (f[join(local, 'n/a.md')] = null as never))],
      ['in a new clone', () => g(['update-ref', '-d', REF], repo)],
      ['after the history was squashed', () => squash()],
      [
        'after a pull',
        () => {
          there({ 'n/a.md': 'pulled' });
          pull();
        },
      ],
      [
        'after a pull that made it shorter, by an older nomad',
        () => {
          there({ 'n/a.md': 'b' });
          here('n/a.md', 'b');
          makeOld();
        },
      ],
      [
        'after a pull that was killed',
        () => {
          there({ 'n/a.md': 'b' });
          here('n/a.md', 'b');
        },
      ],
      [
        'after a push that kept it back, and then a pull that was killed',
        () => {
          there({ 'n/a.md': 'b' });
          here('other.jsonl', '1\n');
          push({ full: true });
          here('n/a.md', 'b');
        },
      ],
      [
        'after a pull that was killed, and one that stopped before this project',
        () => {
          there({ 'n/a.md': 'b' });
          here('n/a.md', 'b');
          map({ z: join(root, 'z'), p: join(root, 'proj') });
          put(join(repo, 'shared/projects/z/sub/x.jsonl'), '1\n');
          there({ 'n/a.md': 'c' });
          const other = join(root, '.claude', 'projects', encodePath(join(root, 'z')));
          put(other, 'a file');
          expect(() => pull()).toThrow();
          rmSync(other);
        },
      ],
    ])('a newer note stays: %s', (_name, prepare) => {
      sent({ 'n/a.md': 'old version' });
      prepare();
      there({ 'n/a.md': 'theirs' });
      here('new.jsonl', '1\n');
      expect(push({ full: true })).toMatchObject({ ...quiet, kept: ['n/a.md'], pushed: ['p'] });
      expect(inRepo('n/a.md')).toBe('theirs');
      // What was kept back is on record as an old copy now.
      here('new.jsonl', '1\n2\n');
      utimesSync(join(local, 'n/a.md'), 1, 1);
      push();
      expect(inRepo('n/a.md')).toBe('theirs');
    });

    it('stays when the history was squashed and only an older nomad has a record', () => {
      sent({ 'n/a.md': 'old' });
      makeOld();
      there({ 'n/a.md': 'theirs' });
      squash();
      expect(push({ full: true })).toMatchObject({ ...quiet, kept: ['n/a.md'] });
    });

    it('stays when the project got another name there', () => {
      sent({ 'n/a.md': 'old' });
      g(['mv', P, 'shared/projects/q'], repo);
      map({ q: join(root, 'proj') });
      put(join(repo, 'shared/projects/q/n/a.md'), 'theirs');
      publish();
      expect(push({ full: true }).all).toContain('different here: shared/projects/q/n/a.md.');
    });

    it('an ordinary push keeps it on a machine that only pulled', () => {
      there({ 'n/a.md': 'old' });
      pull();
      here('other.jsonl', '1\n');
      push();
      there({ 'n/a.md': 'theirs' });
      utimesSync(join(local, 'n/a.md'), 1, 1);
      edit((f) => (f[join(local, 'n/a.md')].hash = ''));
      expect(push()).toMatchObject({ ...quiet, kept: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe('theirs');
    });

    it('a pull that stops in a later project leaves the earlier ones on record', () => {
      sent({ 'n/a.md': 'a long version from here' });
      map({ p: join(root, 'proj'), z: join(root, 'z') });
      put(join(repo, 'shared/projects/z/sub/x.jsonl'), '1\n');
      there({ 'n/a.md': 'b' });
      put(join(root, '.claude', 'projects', encodePath(join(root, 'z'))), 'a file');
      expect(() => pull()).toThrow();
      g(['update-ref', '-d', REF], repo);
      there({ 'n/a.md': 'newer' });
      utimesSync(join(local, 'n/a.md'), 1, 1);
      rmSync(join(root, '.claude', 'projects', encodePath(join(root, 'z'))));
      expect(push({ full: true })).toMatchObject({ ...quiet, kept: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe('newer');
    });

    it('takes back what a stopped push left in the place of a file it keeps', () => {
      sent({ 'n/a.md': 'old', 'n/b.md': 'old' });
      there({ 'n/a.md': 'theirs', 'n/b.md': 'theirs' });
      put(join(repo, P, 'n/a.md'), 'left over');
      rmSync(join(repo, P, 'n/b.md'));
      put(join(repo, P, 'n/b.md/x'), 'left over');
      rmSync(manifestPath());
      expect(push()).toMatchObject({ kept: ['n/a.md', 'n/b.md'] });
      expect([inRepo('n/a.md'), inRepo('n/b.md')]).toEqual(['theirs', 'theirs']);
    });
  });

  it('a version over the size cap does not remove a newer one, and is not called older', () => {
    sent({ 's.jsonl': '1\n' });
    there({ 's.jsonl': '1\n2b\n' });
    truncateSync(join(local, 's.jsonl'), MAX_SESSION_FILE_BYTES + 1);
    for (const full of [false, true]) {
      const said = push({ full });
      expect(said).toMatchObject({ ...quiet, pushed: [] });
      expect(said.all).toContain('GitHub rejects files over');
      expect(said.all).toContain(`the version here is too large to send: ${P}/s.jsonl.`);
      expect(inRepo('s.jsonl')).toBe('1\n2b\n');
    }
    here('new.jsonl', '1\n');
    push({ full: true });
    gone('s.jsonl');
    expect(push()).toMatchObject({ ...quiet, spared: ['s.jsonl'] });
  });

  it.each([false, true])(
    'an over-cap version removes only a synced one of ours (%s)',
    (isKnown) => {
      sent({ 's.jsonl': '1\n' });
      if (!isKnown) rmSync(manifestPath());
      truncateSync(join(local, 's.jsonl'), MAX_SESSION_FILE_BYTES + 1);
      push();
      expect(inRepo('s.jsonl')).toBe(isKnown ? undefined : '1\n');
    },
  );

  // Git on Windows skips a file whose size and time, in whole seconds, are those it remembers.
  it.each([false, true])('gives what it copies the time of the copy (full scan: %s)', (full) => {
    sent({ 's.jsonl': '1\n', 't.jsonl': '1\n' });
    there({ 't.jsonl': '1\n2b\n' });
    here('s.jsonl', '2\n');
    utimesSync(join(local, 's.jsonl'), 1, 1);
    put(join(repo, P, 't.jsonl'), 'left over');
    push({ full });
    expect(inRepo('s.jsonl')).toBe('2\n');
    for (const rel of full ? ['s.jsonl', 't.jsonl'] : ['s.jsonl']) {
      expect(statSync(join(repo, P, rel)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    }
  });

  describe('only changed here', () => {
    it('says nothing about versions this machine sent, or lines added to one it has', () => {
      sent({ 's.jsonl': '1\n', 'n/a.md': 'old' });
      here('s.jsonl', '1\n2\n');
      here('n/a.md', 'new');
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      makeOld();
      here('n/a.md', 'newer');
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      rmSync(manifestPath());
      here('s.jsonl', '1\n2\n3\n');
      expect(push()).toMatchObject(quiet);
      expect([inRepo('s.jsonl'), inRepo('n/a.md')]).toEqual(['1\n2\n3\n', 'newer']);
    });

    it('sends lines a pull found here and kept', () => {
      sent({ 's.jsonl': '1\n' });
      here('s.jsonl', '1\n2\n');
      pull();
      expect(entries()[join(local, 's.jsonl')].size).toBe(-1);
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      expect(inRepo('s.jsonl')).toBe('1\n2\n');
    });

    // Creating a folder link here as a link needs extra rights on Windows.
    it.skipIf(process.platform === 'win32')(
      'a linked folder only this machine has is quiet',
      () => {
        put(join(root, 'notes', 'n.md'), 'note');
        symlinkSync(join(root, 'notes'), join(local, 'memory'));
        here('s.jsonl', '1\n');
        push({ full: true });
        g(['update-ref', '-d', REF], repo);
        expect(push({ full: true })).toMatchObject(quiet);
      },
    );
  });

  describe('a transcript with fewer lines than there', () => {
    it.each([
      ['with a record of more lines here', '1\n2\n', { kept: [], replaced: ['s.jsonl'] }, '1\n'],
      ['with a record of fewer', '', { kept: ['s.jsonl'], replaced: [] }, '1\n2\n3b\n'],
    ])('of an older nomad, %s', (_name, before, said, result) => {
      sent({ 's.jsonl': before });
      makeOld();
      there({ 's.jsonl': '1\n2\n3b\n' });
      here('s.jsonl', '1\n');
      expect(push()).toMatchObject(said);
      expect(inRepo('s.jsonl')).toBe(result);
    });
  });

  describe('deleted here', () => {
    it.each([false, true])('only what no other machine changed goes (full scan: %s)', (full) => {
      sent({ 's.jsonl': '1\n', 't.jsonl': '1\n', 's/sub.jsonl': '1\n', 'u.jsonl': '1\n' });
      sent({ 'stays.jsonl': '1\n' });
      there({ 's.jsonl': '1\n2b\n', 's/sub.jsonl': '1\n2b\n', 'u.jsonl': null });
      gone('s.jsonl', 't.jsonl', 's', 'u.jsonl');
      const said = push({ full });
      expect(said).toMatchObject({ ...quiet, spared: ['s.jsonl', 's/sub.jsonl'], pushed: ['p'] });
      expect(['s', 't', 'u'].map((name) => inRepo(`${name}.jsonl`))).toEqual([
        '1\n2b\n',
        undefined,
        undefined,
      ]);
      pull();
      gone('s.jsonl', 's');
      expect(push({ full })).toMatchObject(quiet);
      expect(inRepo('s.jsonl')).toBeUndefined();
    });

    it('a session that grew while it was being pushed goes too', () => {
      sent({ 'stays.jsonl': '1\n' });
      here('s.jsonl', '1\n');
      push({ meanwhile: () => appendFileSync(join(local, 's.jsonl'), '2\n') });
      expect(inRepo('s.jsonl')).toBe('1\n2\n');
      gone('s.jsonl');
      expect(push()).toMatchObject(quiet);
      expect(inRepo('s.jsonl')).toBeUndefined();
    });

    it('a session only a pull brought stays, as before', () => {
      sent({ 's.jsonl': '1\n' });
      there({ 't.jsonl': '1\n' });
      pull();
      pull();
      gone('t.jsonl');
      here('s.jsonl', '1\n2\n');
      expect(push()).toMatchObject(quiet);
      expect(inRepo('t.jsonl')).toBe('1\n');
    });

    it('puts back a kept file that a stopped push had removed', () => {
      sent({ 's.jsonl': '1\n', 'stays.jsonl': '1\n' });
      there({ 's.jsonl': '1\n2b\n' });
      gone('s.jsonl');
      rmSync(join(repo, P), { recursive: true });
      expect(push()).toMatchObject({ spared: ['s.jsonl'], pushed: [] });
      expect(inRepo('s.jsonl')).toBe('1\n2b\n');
    });
  });

  describe('a file here and a folder there, or the reverse', () => {
    it.each([false, true])('keeps theirs when only they changed it (record: %s)', (hasRecord) => {
      sent({ 'm/a/x': 'old', 'm/b': 'old' });
      there({ 'm/a': 'file\n', 'm/b': null });
      there({ 'm/b/y': 'theirs' });
      if (!hasRecord) rmSync(manifestPath());
      expect(push({ full: true })).toMatchObject({ ...quiet, clashes: ['m/a', 'm/b'] });
      expect([inRepo('m/a'), inRepo('m/b/y')]).toEqual(['file\n', 'theirs']);
    });

    it('names each of their files that a changed one replaces', () => {
      sent({ 'm/a/x': 'old', 'm/a/z': 'old', 'm/b': 'old' });
      there({ 'm/a/x': 'theirs', 'm/b': 'theirs' });
      gone('m/a', 'm/b');
      here('m/a', 'mine');
      here('m/b/y', 'mine');
      expect(push()).toMatchObject({ ...quiet, replaced: ['m/a/x', 'm/b'] });
      expect([inRepo('m/a'), inRepo('m/b/y')]).toEqual(['mine', 'mine']);
    });

    // Creating a file link needs extra rights on Windows.
    it.skipIf(process.platform === 'win32')('names what a link here replaces', () => {
      sent({ 'm/a.md': 'old', 'm/d/x.md': 'old' });
      there({ 'm/a.md': 'theirs', 'm/d/x.md': 'theirs' });
      gone('m/a.md', 'm/d');
      mkdirSync(join(root, 'empty'));
      put(join(root, 'file'), 'x');
      symlinkSync(join(root, 'file'), join(local, 'm', 'a.md'));
      symlinkSync(join(root, 'empty'), join(local, 'm', 'd'));
      expect(push({ full: true }).replaced).toEqual(['m/a.md', 'm/d/x.md']);
    });
  });

  it('after leak recovery the record holds what went out', () => {
    sent({ 'keep.txt/a': 'token old\n', 'same.jsonl': '1\n', 'drop/a': '1\n', 'drop/b': '1\n' });
    sent({ 'unseen.txt/a': 'token old\n' });
    there({ 'keep.txt/a': 'token old\nb\n', 'unseen.txt/a': 'token old\nb\n' });
    here('red.jsonl', 'token\n');
    here('drop/a', 'token\n');
    truncateSync(join(local, 'same.jsonl'), 0);
    const tooBig = join(local, 'big.jsonl');
    put(tooBig, '');
    truncateSync(tooBig, MAX_SESSION_FILE_BYTES + 1);
    utimesSync(join(local, 'keep.txt/a'), 1, 1);
    edit((f) => (f[join(local, 'keep.txt/a')].hash = ''));
    const recovery = (rewrites: Rewrites): void => {
      // Redact one session, which gets a new line right after, and two files that are not sent.
      const red = '[REDACTED:x]';
      put(join(repo, P, 'red.jsonl'), `${red}\n`);
      redact(rewrites, 'red.jsonl', `${red}\n`);
      appendFileSync(join(local, 'red.jsonl'), 'later\n');
      for (const rel of ['keep.txt/a', 'unseen.txt/a']) {
        put(join(repo, P, rel), `${red} old\nb\n`);
        redact(rewrites, rel, 'token [REDACTED:y]\n');
        redact(rewrites, rel, `${red} old\n`);
      }
      // Redacted first, and then dropped after all.
      redact(rewrites, 'drop/a', `${red}\n`);
      rmSync(join(repo, P, 'drop'), { recursive: true });
    };
    expect(push({ recovery })).toMatchObject({ ...quiet, kept: ['keep.txt/a'] });
    const names = Object.keys(entries()).map((abs) => abs.slice(local.length + 1));
    // Nothing says the dropped files are in sync, so the next push looks at them again.
    expect(names.map((n) => n.replaceAll('\\', '/')).sort()).toEqual([
      'big.jsonl',
      'keep.txt/a',
      'red.jsonl',
      'same.jsonl',
      'unseen.txt/a',
    ]);
    rmSync(tooBig);
    // An ordinary push sees no change in them either.
    expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
    expect(push({ full: true }).kept).toEqual(['keep.txt/a', 'unseen.txt/a']);
    expect(inRepo('red.jsonl')).toBe('[REDACTED:x]\nlater\n');
    for (const rel of ['keep.txt/a', 'unseen.txt/a']) {
      expect(inRepo(rel)).toBe('[REDACTED:x] old\nb\n');
    }
  });

  it('a kept file that is deleted or edited during leak recovery counts as changed here', () => {
    sent({ 'n/a.md': 'old', 'n/b.md': 'old', 'n/c.md': 'old' });
    there({ 'n/a.md': 'theirs', 'n/b.md': 'theirs', 'n/c.md': 'theirs' });
    here('new.jsonl', '1\n');
    const recovery = (): void => {
      gone('n/a.md');
      here('n/b.md', 'edited here, [REDACTED:x]');
    };
    expect(push({ full: true, recovery })).toMatchObject({
      kept: ['n/a.md', 'n/b.md', 'n/c.md'],
    });
    expect(push()).toMatchObject({ kept: [], spared: ['n/a.md'], replaced: ['n/b.md'] });
  });

  it.each<[string, (rewrites: Rewrites) => void]>([
    [
      'before Redact',
      (rewrites) => {
        here('n/a.md', 'token old, edited');
        redact(rewrites, 'n/a.md', '[REDACTED:x] old, edited');
      },
    ],
    [
      'after Redact',
      (rewrites) => {
        redact(rewrites, 'n/a.md', '[REDACTED:x] old');
        here('n/a.md', '[REDACTED:x] old, edited');
      },
    ],
    [
      'between two rounds of Redact',
      (rewrites) => {
        redact(rewrites, 'n/a.md', '[REDACTED:x] old');
        here('n/a.md', '[REDACTED:x] old, token edited');
        redact(rewrites, 'n/a.md', '[REDACTED:x] old, [REDACTED:x] edited');
      },
    ],
  ])('an older file edited %s counts as changed here', (_name, recovery) => {
    sent({ 'n/a.md': 'token old' });
    there({ 'n/a.md': 'theirs' });
    here('new.jsonl', '1\n');
    push({ recovery });
    expect(inRepo('n/a.md')).toBe('theirs');
    const mine = readFileSync(join(local, 'n/a.md'), 'utf8');
    expect(push()).toMatchObject({ ...quiet, replaced: ['n/a.md'] });
    expect(inRepo('n/a.md')).toBe(mine);
  });

  describe('after a push that stopped after Redact', () => {
    const old = 'token old\n';
    const mine = '[REDACTED:x] old\n';
    const redactIt = (rewrites: Rewrites): void => redact(rewrites, 'n/a.md', mine);
    /** Start a push that redacts `n/a.md` next to a new file, and stops. */
    const stop = (recovery = redactIt): string => {
      here('new.jsonl', '1\n');
      return push({ recovery, isStopped: true }).all;
    };

    it.each<[string, () => void]>([
      ['with a record', () => undefined],
      ['with the record of an older nomad', makeOld],
      ['without a record', () => rmSync(manifestPath())],
    ])('keeps a newer version from elsewhere, %s', (_name, prepare) => {
      sent({ 'n/a.md': old });
      prepare();
      there({ 'n/a.md': 'theirs' });
      stop();
      expect(push()).toMatchObject({ ...quiet, kept: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe('theirs');
      expect(push()).toMatchObject(quiet);
    });

    it('keeps a version that came after it stopped, also when it stopped twice', () => {
      sent({ 'n/a.md': `${old}token\n` });
      stop((rewrites) => redact(rewrites, 'n/a.md', `${mine}token\n`));
      rmSync(backupBase(), { recursive: true });
      stop((rewrites) => redact(rewrites, 'n/a.md', `${mine}${mine}`));
      there({ 'n/a.md': 'theirs' });
      expect(push()).toMatchObject({ kept: ['n/a.md'], replaced: [] });
      expect(inRepo('n/a.md')).toBe('theirs');
    });

    it('keeps a version that came after it stopped, when there was no record', () => {
      sent({ 'n/a.md': old });
      rmSync(manifestPath());
      stop();
      there({ 'n/a.md': 'theirs' });
      expect(push()).toMatchObject({ kept: ['n/a.md'], replaced: [] });
    });

    it('keeps a newer version when only an earlier push left something to send', () => {
      sent({ 'n/a.md': old });
      put(join(repo, P, 'left.jsonl'), '1\n');
      push({ recovery: redactIt, isStopped: true });
      there({ 'n/a.md': 'theirs' });
      expect(push()).toMatchObject({ kept: ['n/a.md'], replaced: [] });
    });

    it('keeps a newer version of a file that only a pull brought here', () => {
      sent({ 'o.jsonl': '1\n' });
      there({ 'n/a.md': old });
      pull();
      there({ 'n/a.md': 'theirs' });
      stop();
      expect(readManifest(manifestPath())!.files).not.toHaveProperty([join(local, 'n/a.md')]);
      expect(push()).toMatchObject({ kept: ['n/a.md'], replaced: [] });
    });

    it('sends the file when no other machine changed it', () => {
      sent({ 'n/a.md': old });
      stop();
      expect(push()).toMatchObject(quiet);
      expect(inRepo('n/a.md')).toBe(mine);
    });

    it.each<[string, (rewrites: Rewrites) => void]>([
      [
        'before Redact',
        (rewrites) => {
          here('n/a.md', `${old}edited`);
          redact(rewrites, 'n/a.md', `${mine}edited`);
        },
      ],
      [
        'after Redact',
        (rewrites) => {
          redactIt(rewrites);
          here('n/a.md', `${mine}edited`);
        },
      ],
      [
        'between two rounds of Redact',
        (rewrites) => {
          redactIt(rewrites);
          here('n/a.md', `${mine}token edited`);
          redact(rewrites, 'n/a.md', `${mine}[REDACTED:x] edited`);
        },
      ],
    ])('sends a file that was edited here %s', (_name, recovery) => {
      sent({ 'n/a.md': old });
      there({ 'n/a.md': 'theirs' });
      stop(recovery);
      const edited = readFileSync(join(local, 'n/a.md'), 'utf8');
      expect(push()).toMatchObject({ kept: [], replaced: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe(edited);
    });

    /** What Redact does to the copy of `n/a.md` in the sync repo, which is `theirs` with a secret. */
    const redactBoth = (rewrites: Rewrites, body = '[REDACTED:x] theirs'): void => {
      redactIt(rewrites);
      const path = `${P}/n/a.md`;
      const from = blobInRepo(repo, path)!;
      put(join(repo, path), body);
      noteStaged(rewrites, join(local, 'n/a.md'), { from, to: blobInRepo(repo, path)! });
    };

    it.each([
      ['does not name', () => undefined, []],
      ['names', () => put(join(repo, P, 'n/a.md'), 'edited by hand'), ['n/a.md']],
      ['names', () => put(join(repo, P, 'n/a.md'), '[REDACTED:x] theirs, more'), ['n/a.md']],
    ])(
      '%s a version from elsewhere that a pull brought here after it stopped (%#)',
      (_name, meanwhile, replaced) => {
        sent({ 'n/a.md': old });
        there({ 'n/a.md': 'token theirs' });
        stop(redactBoth);
        meanwhile();
        pull();
        expect(push()).toMatchObject({ kept: [], replaced });
        expect(inRepo('n/a.md')).not.toBe('token theirs');
      },
    );

    it('knows a version from elsewhere also after two rounds of Redact', () => {
      sent({ 'n/a.md': old });
      there({ 'n/a.md': 'token theirs token' });
      stop((rewrites) => {
        redactBoth(rewrites, '[REDACTED:x] theirs token');
        redactBoth(rewrites, '[REDACTED:x] theirs [REDACTED:x]');
      });
      pull();
      expect(push()).toMatchObject(quiet);
      expect(inRepo('n/a.md')).toBe('[REDACTED:x] theirs [REDACTED:x]');
    });

    it.runIf(process.platform !== 'win32')('knows a link to nothing in the sync repo', () => {
      symlinkSync('nowhere', join(repo, 'dangling'));
      expect(blobInRepo(repo, 'dangling')).toMatch(/^[0-9a-f]{40}$/);
      expect(blobInRepo(repo, 'missing')).toBeUndefined();
    });

    it('notes nothing about a synced copy whose local file Redact left as it was', () => {
      const rewrites: Rewrites = new Map();
      noteStaged(rewrites, join(local, 'n/a.md'), { from: 'a', to: 'b' });
      expect(rewrites.size).toBe(0);
    });

    it('makes no record for a change made here', () => {
      sent({ 'n/a.md': old });
      rmSync(manifestPath());
      here('n/a.md', `${old}edited`);
      stop((rewrites) => redact(rewrites, 'n/a.md', `${mine}edited`));
      expect(existsSync(manifestPath())).toBe(false);
    });

    it('warns when it cannot be recorded', () => {
      sent({ 'n/a.md': old });
      rmSync(manifestPath());
      mkdirSync(join(manifestPath(), 'in the way'), { recursive: true });
      expect(stop()).toContain('could not record what Redact changed');
    });
  });

  it('looks again at files that were dropped, also when they were redacted or kept first', () => {
    sent({ 'n/a.md': 'token old', 'n/b.md': 'old', 'n/gone.md': 'old' });
    sent({ 'n/c.md': 'token old' });
    there({ 'n/a.md': 'theirs', 'n/c.md': 'theirs', 'n/both.md': 'theirs' });
    here('new.jsonl', '1\n');
    here('n/b.md', 'token new');
    here('n/both.md', 'new');
    here('n/new.md', 'new');
    gone('n/gone.md');
    const recovery = (rewrites: Rewrites): void => {
      redact(rewrites, 'n/c.md', '[REDACTED:x] old');
      drop('n');
    };
    utimesSync(join(local, 'n/a.md'), 1, 1);
    edit((f) => (f[join(local, 'n/a.md')].hash = ''));
    const files = ['n/a.md', 'n/b.md', 'n/both.md', 'n/c.md', 'n/gone.md', 'n/new.md'];
    expect(push({ recovery })).toMatchObject({ ...quiet, kept: ['n/a.md'] });
    expect(files.map(inRepo)).toEqual(['theirs', 'old', 'theirs', 'theirs', 'old', undefined]);
    expect(push()).toMatchObject({ ...quiet, replaced: ['n/both.md'] });
    const mine = ['theirs', 'token new', 'new', 'theirs', undefined, 'new'];
    expect(files.map(inRepo)).toEqual(mine);
  });

  it.each([
    ['this nomad', false, 'false'],
    ['an older nomad', true, 'false'],
    ['an older nomad, and git converts line endings', true, 'true'],
  ])('sends a redaction later when Drop came after it, recorded by %s', (_name, isOld, crlf) => {
    g(['config', 'core.autocrlf', crlf], repo);
    sent({ 's/x.jsonl': 'token\n' });
    sent({ 'o.jsonl': '1\n' });
    if (isOld) makeOld();
    here('o.jsonl', '2\n');
    const recovery = (rewrites: Rewrites): void => {
      redact(rewrites, 's/x.jsonl', '[REDACTED:x]\n');
      put(join(repo, P, 's/x.jsonl'), '[REDACTED:x]\n');
      drop('s');
    };
    expect(push({ recovery })).toMatchObject(quiet);
    expect(inRepo('s/x.jsonl')).toBe('token\n');
    expect(push()).toMatchObject(quiet);
    expect(inRepo('s/x.jsonl')).toBe('[REDACTED:x]\n');
  });

  it('knows a version that went out with a Drop, though an earlier push had committed it', () => {
    sent({ 's.jsonl': '1\n', 's/gone.md': '1\n' });
    // The earlier push could not send its commit.
    put(join(repo, P, 's.jsonl'), '1\n2\n');
    put(join(repo, P, 's/gone.md'), '2\n');
    g(['add', '-A'], repo);
    g(['commit', '-q', '-m', 'not sent'], repo);
    here('s.jsonl', '1\n2\ntoken\n');
    gone('s/gone.md');
    here('o.jsonl', '1\n');
    expect(push({ recovery: () => drop('s') })).toMatchObject(quiet);
    expect([inRepo('s.jsonl'), inRepo('s/gone.md')]).toEqual(['1\n2\n', '2\n']);
    gone('s.jsonl');
    expect(push()).toMatchObject(quiet);
    expect([inRepo('s.jsonl'), inRepo('s/gone.md')]).toEqual([undefined, undefined]);
  });

  it.skipIf(process.platform === 'win32')(
    'records a push in which Drop put back a link that leads nowhere here',
    () => {
      sent({ 's/l.md': '1\n' });
      rmSync(join(repo, P, 's/l.md'));
      symlinkSync(join(root, 'nowhere'), join(repo, P, 's/l.md'));
      publish();
      here('s/l.md', 'token');
      here('o.jsonl', '1\n');
      expect(push({ recovery: () => drop('s') }).replaced).toEqual([]);
      const [file, other] = ['s/l.md', 'o.jsonl'].map((rel) => entries()[join(local, rel)]);
      // Still the version sent before, so the next push looks at the file again.
      expect([file.size, other.size]).toEqual([2, 2]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'looks again at a dropped file where Drop put back a link to the same content',
    () => {
      const target = join(root, 'target.md');
      put(target, 'token');
      sent({ 's/l.md': '1\n' });
      rmSync(join(repo, P, 's/l.md'));
      symlinkSync(target, join(repo, P, 's/l.md'));
      publish();
      here('s/l.md', 'token');
      here('o.jsonl', '1\n');
      expect(push({ recovery: () => drop('s') }).replaced).toEqual([]);
      expect(entries()[join(local, 's/l.md')].size).toBe(2);
    },
  );

  it.skipIf(process.platform === 'win32')('knows that a link here went out', () => {
    put(join(root, 'target.md'), 'text');
    here('s/a.md', '1\n');
    symlinkSync(join(root, 'target.md'), join(local, 's/l.md'));
    expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
    expect(entries()[join(local, 's/l.md')]).toMatchObject({ size: 4 });
    expect(push()).toMatchObject({ ...quiet, pushed: [] });
  });

  it('a pull after Drop keeps lines added to a session git had written with CRLF', () => {
    g(['config', 'core.autocrlf', 'true'], repo);
    there({ 's.jsonl': '1\n', 's/a.md': '1\n' });
    for (const rel of ['s.jsonl', 's/a.md']) rmSync(join(repo, P, rel));
    g(['checkout', '-q', '--', '.'], repo);
    pull();
    expect(readFileSync(join(local, 's.jsonl'), 'utf8')).toBe('1\r\n');
    here('s.jsonl', '1\r\ntoken\n');
    here('o.jsonl', '1\n');
    push({ recovery: () => drop('s') });
    expect(inRepo('s/a.md')).toBe('1\r\n');
    pull();
    expect(readFileSync(join(local, 's.jsonl'), 'utf8')).toBe('1\r\ntoken\n');
  });

  it('a pull after Drop keeps lines added to a session pushed from here with LF', () => {
    g(['config', 'core.autocrlf', 'true'], repo);
    sent({ 's.jsonl': '1\n', 's/a.md': '1\n' });
    here('s.jsonl', '1\ntoken\n');
    here('s/a.md', 'token\n');
    here('o.jsonl', '1\n');
    push({ recovery: () => drop('s') });
    pull();
    expect(readFileSync(join(local, 's.jsonl'), 'utf8')).toBe('1\ntoken\n');
    expect(readFileSync(join(local, 's/a.md'), 'utf8')).toBe('1\n');
  });

  it('looks again at a dropped file whose name is spelled differently there', () => {
    sent({ 's/n.md': 'old' });
    there({ 's/n.md': null });
    there({ 's/N.md': 'old' });
    const [synced, spelled] = ['N.md', 'n.md'].map((name) => join(repo, P, 's', name));
    // A hard link stands in for a disk that ignores case, and git must not see it.
    const isLinked = !existsSync(spelled);
    const link = (): void => {
      if (!isLinked) return;
      rmSync(spelled, { force: true });
      linkSync(synced, spelled);
    };
    if (isLinked) appendFileSync(join(repo, '.git', 'info', 'exclude'), 'n.md\n');
    link();
    here('s/n.md', 'token');
    here('o.jsonl', '1\n');
    const recovery = (): void => {
      drop('s');
      link();
    };
    expect(push({ recovery })).toMatchObject(quiet);
    expect(readFileSync(synced, 'utf8')).toBe('old');
    expect(entries()[join(local, 's/n.md')].size).toBe(3);
  });

  it('looks again at a dropped file where the sync repo has a folder', () => {
    sent({ 's/k/in.md': '1\n', 'stays.jsonl': '1\n' });
    gone('s/k');
    here('s/k', 'token');
    here('o.jsonl', '1\n');
    push({ recovery: () => drop('s') });
    expect(inRepo('s/k/in.md')).toBe('1\n');
    expect(push()).toMatchObject(quiet);
    expect(inRepo('s/k')).toBe('token');
  });

  it('looks again at a dropped file whose folder is a file in the sync repo', () => {
    sent({ 's/k': '1\n', 'stays.jsonl': '1\n' });
    gone('s/k');
    here('s/k/in.md', 'token');
    here('o.jsonl', '1\n');
    push({ recovery: () => drop('s') });
    expect(inRepo('s/k')).toBe('1\n');
    expect(push()).toMatchObject(quiet);
    expect(inRepo('s/k/in.md')).toBe('token');
  });

  it('never deletes elsewhere what a pull brought and was deleted here before a push', () => {
    sent({ 'o.jsonl': '1\n' });
    there({ 's.jsonl': '1\n' });
    pull();
    gone('s.jsonl');
    for (const body of ['2\n', '3\n']) sent({ 'o.jsonl': body });
    expect(inRepo('s.jsonl')).toBe('1\n');
  });

  it('an old file whose folder is a file there stays on record', () => {
    sent({ 'm/x': 'old' });
    there({ m: null });
    there({ m: 'a file' });
    here('new.jsonl', '1\n');
    expect(push({ full: true })).toMatchObject({ ...quiet, clashes: ['m'] });
    expect(entries()[join(local, 'm/x')].blob).toBeDefined();
  });

  it('does not say that a dropped session replaced another version', () => {
    sent({ 's.jsonl': '1\n', 't.jsonl': '1\n' });
    const both = { 's.jsonl': '1\n2b\n', 't.jsonl': '1\n2b\n' };
    there(both);
    here('s.jsonl', '1\n2a\n');
    here('t.jsonl', '1\n2a\n');
    const said = push({ recovery: () => drop('s') });
    expect(said.replaced).toEqual(['t.jsonl']);
    expect(said.all).toContain(`:${P}/t.jsonl' >`);
    expect(inRepo('s.jsonl')).toBe('1\n2b\n');
    // Nothing else goes out with this one.
    const none = push({ recovery: () => drop('s'), isSent: false });
    expect(none.replaced).toEqual([]);
    here('new.jsonl', '1\n');
    expect(push({ recovery: () => drop('s') }).replaced).toEqual([]);
    // A push that does send it says so.
    expect(push().replaced).toEqual(['s.jsonl']);
  });

  describe('a pull after a push that did not reach the remote', () => {
    const FILES = ['memory/n.md', 's.jsonl', 's/subagents/x.jsonl', 's/tool-results/t.txt'];
    const each = (body: string): Record<string, string> =>
      Object.fromEntries(FILES.map((rel) => [rel, body]));
    const OLD = '1\n2\n';
    /** A push from here that stops before its commit, or whose commit the remote refuses. */
    const stopped = (how: string): void => {
      push({ recovery: () => undefined, isSent: false });
      if (how !== 'refused') return;
      g(['add', '-A'], repo);
      g(['commit', '-q', '-m', 'not sent'], repo);
    };
    /** A pull as `nomad pull` does it: files missing here come back. */
    const pullAll = (): string =>
      listen(() => remapPull('20261222-000000', { missing: forgetMissingSessions() })).all;
    const HOW = ['stopped', 'refused'];

    it.each(HOW)('names what the next push replaces (%s)', (how) => {
      sent(each(OLD));
      there(each(`${OLD}b\n`));
      for (const rel of FILES) here(rel, `${OLD}a\n`);
      stopped(how);
      pullAll();
      pullAll();
      const said = push();
      expect(said.replaced).toEqual(FILES);
      expect(said).toMatchObject({ kept: [], spared: [] });
      const command = /show '?([^' ]+)'? >/.exec(said.all)![1];
      expect(gitOut(['show', command], repo)).toBe(`${OLD}b`);
      for (const rel of FILES) expect(inRepo(rel)).toBe(`${OLD}a\n`);
    });

    it.each(HOW)('also names a new file both have, and sessions that grew since (%s)', (how) => {
      sent({ 's.jsonl': OLD });
      there({ 's.jsonl': `${OLD}b\n`, 'n/new.md': 'theirs' });
      here('s.jsonl', `${OLD}a\n`);
      here('n/new.md', 'mine');
      stopped(how);
      here('s.jsonl', `${OLD}a\na\n`);
      pullAll();
      expect(push()).toMatchObject({ ...quiet, replaced: ['n/new.md', 's.jsonl'] });
      expect(inRepo('s.jsonl')).toBe(`${OLD}a\na\n`);
    });

    it.each([
      ['this nomad', false],
      ['an older nomad', true],
    ])('says nothing when only this machine changed them, with a record of %s', (_name, isOld) => {
      sent(each(OLD));
      if (isOld) makeOld();
      for (const rel of FILES) here(rel, '1\na\n');
      stopped('stopped');
      pullAll();
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      expect(inRepo('memory/n.md')).toBe('1\na\n');
    });

    it('an old copy left in the sync repo does not replace a newer note', () => {
      sent({ 'n/a.md': 'old' });
      there({ 'n/a.md': 'theirs' });
      put(join(repo, P, 'n/a.md'), 'old');
      pullAll();
      expect(push()).toMatchObject({ ...quiet, kept: ['n/a.md'] });
      expect(inRepo('n/a.md')).toBe('theirs');
    });

    it.each([
      ['goes out when only this machine changed it', false],
      ['stays when another machine changed it too', true],
    ])('a file deleted here before and after it %s', (_name, isChanged) => {
      sent({ 'n/a.md': 'old', 'stays.jsonl': '1\n' });
      if (isChanged) there({ 'n/a.md': 'theirs' });
      here('n/a.md', 'mine');
      stopped('stopped');
      gone('n/a.md');
      pullAll();
      expect(readFileSync(join(local, 'n/a.md'), 'utf8')).toBe('mine');
      gone('n/a.md');
      expect(push()).toMatchObject({ ...quiet, spared: isChanged ? ['n/a.md'] : [] });
      expect(inRepo('n/a.md')).toBe(isChanged ? 'theirs' : undefined);
    });
  });

  describe('a pull of a transcript another machine cut', () => {
    const OLD = '1\n2\n3\n';
    const pulled = (): string => {
      const dry = remapPull('20261222-000001', { dryRun: true, onPreview: () => undefined });
      const real = remapPull('20261222-000001');
      expect(dry.grownKept).toBe(real.grownKept);
      return readFileSync(join(local, 's.jsonl'), 'utf8');
    };

    it('takes the cut when nothing changed here', () => {
      sent({ 's.jsonl': OLD });
      there({ 's.jsonl': '1\n' });
      expect(push({ full: true })).toMatchObject({ kept: ['s.jsonl'] });
      expect(pulled()).toBe('1\n');
      here('new.jsonl', '1\n');
      expect(push()).toMatchObject(quiet);
      expect(inRepo('s.jsonl')).toBe('1\n');
    });

    it.skipIf(process.platform === 'win32')('keeps a line that comes in while git reads', () => {
      sent({ 's.jsonl': OLD });
      there({ 's.jsonl': '1\n' });
      whileGit('log', `echo 4 >> '${local}/s.jsonl'`, () => remapPull('20261222-000001'));
      expect(readFileSync(join(local, 's.jsonl'), 'utf8')).toBe(`${OLD}4\n`);
    });

    it.each<[string, () => void, string]>([
      ['with lines added here', () => here('s.jsonl', `${OLD}4\n`), `${OLD}4\n`],
      ['without a record', () => rmSync(manifestPath()), OLD],
      [
        'when upstream never had them, as in a restored backup',
        () => {
          g(['checkout', '-q', '--orphan', 'restored'], repo);
          publish();
        },
        OLD,
      ],
      ['when git fails', () => rmSync(join(repo, '.git'), { recursive: true, force: true }), OLD],
    ])('keeps the lines here %s', (_name, prepare, result) => {
      sent({ 's.jsonl': OLD });
      there({ 's.jsonl': '1\n' });
      prepare();
      expect(pulled()).toBe(result);
    });
  });

  describe('the record of a pull', () => {
    it('knows each copied file, so the next push need not read them again', () => {
      there({ 's.jsonl': '1\n', 's/a.txt': 'a', 'memory/n.md': 'note' });
      pull();
      const sizes = Object.entries(entries()).map(([abs, { size, mtime }]) => {
        const st = statSync(abs);
        return st.size === size && st.mtimeMs === mtime;
      });
      expect(sizes).toEqual([true, true, true, true]);
    });

    it.skipIf(process.platform === 'win32')('has an edit made right after the copy', () => {
      sent({ 'n/a.md': 'todo [ ] x' });
      there({ 'n/a.md': 'todo [ ] y' });
      put(join(root, 'edit'), 'todo [x] y');
      whileGit('rev-list', `cp '${root}/edit' '${local}/n/a.md'`, pull);
      expect(readFileSync(join(local, 'n/a.md'), 'utf8')).toBe('todo [x] y');
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      expect(inRepo('n/a.md')).toBe('todo [x] y');
    });

    it('is left alone when git cannot tell what is upstream', () => {
      sent({ 's.jsonl': '1\n', 't.jsonl': '1\n' });
      const old = entries();
      here('s.jsonl', '1\n2\n');
      rmSync(join(repo, '.git'), { recursive: true, force: true });
      pull();
      // Only the grown session loses its entry, so that it is sent.
      delete old[join(local, 's.jsonl')];
      expect(entries()).toEqual(old);
      rmSync(manifestPath());
      pull();
      expect(existsSync(manifestPath())).toBe(false);
    });

    it('is left alone when the sync repo is behind its upstream or has none', () => {
      sent({ 'n/a.md': 'old' });
      there({ 'n/a.md': 'theirs' });
      g(['reset', '-q', '--hard', 'HEAD~1'], repo);
      const old = entries();
      pull();
      expect(entries()).toEqual(old);
      g(['branch', '--unset-upstream'], repo);
      pull();
      expect(entries()).toEqual(old);
    });

    it.each([null, 'abc', 7, [null], { 'x.jsonl': null, 'y.jsonl': 3 }])(
      'damaged as %j, it stops neither a push nor a pull',
      (pulledPart) => {
        sent({ 's.jsonl': '1\n' });
        const isPlain = typeof pulledPart === 'object' && !Array.isArray(pulledPart);
        const damaged = Object.entries(isPlain ? { ...pulledPart } : {}).map(([rel, entry]) => {
          here(rel, '1\n');
          return [join(local, rel), entry];
        });
        const pulled = damaged.length > 0 ? (Object.fromEntries(damaged) as unknown) : pulledPart;
        const manifest = { ...readManifest(manifestPath())!, pulled: pulled as never };
        writeManifest(manifestPath(), manifest);
        here('s.jsonl', '1\n2\n');
        expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
        writeManifest(manifestPath(), manifest);
        there({ 'n/a.md': 'theirs' });
        expect(pull()).not.toContain('could not record');
        expect(entries()[join(local, 'n/a.md')].blob).toBeDefined();
      },
    );

    it('a failure to write it does not stop the pull', () => {
      there({ 'n/a.md': 'theirs' });
      mkdirSync(manifestPath(), { recursive: true });
      expect(pull()).toContain('could not record which sessions this pull brought');
      expect(readFileSync(join(local, 'n/a.md'), 'utf8')).toBe('theirs');
    });
  });

  it('stay as a rebase merged them, now and in the next push', () => {
    there({ 'a.jsonl': '1\n', 'b.jsonl': '1\n' });
    pull();
    here('a.jsonl', 'mine\n');
    here('b.jsonl', 'mine\n');
    there({ 'a.jsonl': 'both\n', 'b.jsonl': 'theirs\n' });
    expect(push({ merged: ['a.jsonl'] })).toMatchObject({
      kept: ['a.jsonl'],
      replaced: ['b.jsonl'],
    });
    expect(['a.jsonl', 'b.jsonl'].map(inRepo)).toEqual(['both\n', 'mine\n']);
    push();
    expect(inRepo('a.jsonl')).toBe('both\n');
  });
});
