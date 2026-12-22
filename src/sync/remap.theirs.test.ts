import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HOST, MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitInit, gitOut, makeBareOrigin } from '../test-support/git.ts';
import { buildManifest, hashFile, type Manifest, type ManifestEntry } from './manifest.ts';
import { remapPush } from './remap.ts';
import { recordPulled } from './remap.theirs.ts';

describe('session files another machine changed', () => {
  const P = 'shared/projects/p';
  let root: string;
  let repo: string;
  /** This machine's session folder of project `p`. */
  let local: string;
  /** Files of the last push's manifest; `undefined` without one. */
  let record: Manifest['files'] | undefined;

  const put = (file: string, body: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  const here = (rel: string, body: string): void => put(join(local, rel), body);
  const map = (path: string): void =>
    put(join(repo, 'path-map.json'), JSON.stringify({ projects: { p: { [HOST]: path } } }));
  /** Make `files` the synced content; `null` deletes one. The repo folder follows, as after a rebase. */
  const there = (files: Record<string, string | null>): void => {
    for (const [rel, body] of Object.entries(files)) {
      rmSync(join(repo, P, rel), { recursive: true, force: true });
      if (body !== null) put(join(repo, P, rel), body);
    }
    g(['add', '-A'], repo);
    g(['commit', '-q', '--allow-empty', '-m', 'synced'], repo);
    g(['push', '-q', '-u', 'origin', 'HEAD:main'], repo);
  };
  const entry = (rel: string): ManifestEntry => {
    const { size, mtimeMs } = statSync(join(local, rel));
    return { size, mtime: mtimeMs, hash: hashFile(join(local, rel)) };
  };
  /** This machine sends `files` and records them. */
  const sent = (files: Record<string, string>): void => {
    there(files);
    record = {};
    for (const [rel, body] of Object.entries(files)) {
      here(rel, body);
      record[join(local, rel)] = entry(rel);
    }
  };
  const inRepo = (rel: string): string | undefined =>
    existsSync(join(repo, P, rel)) ? readFileSync(join(repo, P, rel), 'utf8') : undefined;

  type Said = { kept: number; spared: string; replaced: string; all: string };
  type Changes = { changed?: string[]; deleted?: string[] };

  /** Push once; with `changes` only those files, else a full scan. Returns what it said and did. */
  const run = (changes: Changes | undefined, dryRun: boolean) => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((how) =>
      vi.spyOn(console, how).mockImplementation((line) => void lines.push(String(line))),
    );
    const abs = (rels: string[] = []): string[] => rels.map((rel) => join(local, rel));
    const gone = Object.keys(record ?? {}).filter((src) => !existsSync(src));
    const deleted = changes?.deleted === undefined ? gone : abs(changes.deleted);
    const selection = changes && { changed: new Set(abs(changes.changed)), deleted };
    const result = remapPush('20261222-000000', {
      dryRun,
      selection,
      deleted: record === undefined ? undefined : deleted,
      record,
    });
    for (const spy of spies) spy.mockRestore();
    const all = lines.join('\n');
    const names = (re: RegExp): string => (re.exec(all)?.[1] ?? '').replaceAll(`${P}/`, '');
    const said: Said = {
      kept: Number(
        /(?:keep|kept) (\d+) session files? in the sync repo that (?:is|are) newer/.exec(
          all,
        )?.[1] ?? 0,
      ),
      spared: names(/that you deleted here, because .*? too: (.*?)\. The next/s),
      replaced: names(/may have changed too: (.*?)\. The other/s),
      all,
    };
    return { said, result };
  };
  /** Dry run and real push, which must say the same and list the same projects. */
  const push = (changes?: Changes) => {
    const before = gitOut(['status', '--porcelain', '-uall'], repo);
    const dry = run(changes, true);
    expect(gitOut(['status', '--porcelain', '-uall'], repo)).toBe(before);
    const real = run(changes, false);
    expect({ ...dry.said, all: '' }).toEqual({ ...real.said, all: '' });
    expect(dry.result.wouldPush).toEqual(real.result.pushed);
    expect(dry.result.withheld).toEqual(real.result.withheld);
    return { ...real.said, ...real.result };
  };
  const quiet = { kept: 0, spared: '', replaced: '' };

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
    record = undefined;
    map(project);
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
    it.each<[string, string[]]>([
      ['an ordinary push', ['s.jsonl', join('s', 'sub.jsonl'), join('memory', 'n.md')]],
      ['a full scan', []],
    ])('%s sends each one and names it', (_name, changed) => {
      const files = { 's.jsonl': '1\n', 's/sub.jsonl': '1\n', 'memory/n.md': '1\n' };
      sent(files);
      there({ 's.jsonl': '1\n2b\n', 's/sub.jsonl': '1\n2b\n', 'memory/n.md': '2b\n' });
      for (const rel of Object.keys(files)) here(rel, '1\n2a\n');
      const said = push(changed.length > 0 ? { changed } : undefined);
      expect(said.replaced.split(', ').sort()).toEqual(['memory/n.md', 's.jsonl', 's/sub.jsonl']);
      expect(said).toMatchObject({ kept: 0, spared: '', pushed: ['p'] });
      for (const rel of Object.keys(files)) expect(inRepo(rel)).toBe('1\n2a\n');
    });

    it('names ten files and counts the rest, also with more files than one git command takes', () => {
      const all = (body: string): Record<string, string> =>
        Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`memory/${i}.md`, `${body}${i}`]));
      sent(all('old'));
      there(all('theirs'));
      for (let i = 0; i < 12; i++) here(`memory/${i}.md`, 'mine');
      const said = push();
      expect(said.kept).toBe(48);
      expect(said.replaced).toMatch(/ and 2 more$/);
      expect(inRepo('memory/3.md')).toBe('mine');
      expect(inRepo('memory/50.md')).toBe('theirs50');
    });

    it.skipIf(process.platform === 'win32')('a file name cannot break the comparison', () => {
      const name = 'a"\\b\nc.md';
      sent({ [`memory/${name}`]: 'old' });
      there({ [`memory/${name}`]: 'theirs' });
      expect(push()).toMatchObject({ kept: 1, replaced: '' });
      here(`memory/${name}`, 'mine');
      const said = push();
      expect(said.all).toContain(String.raw`memory/a"\b\u000ac.md`);
      expect(inRepo(`memory/${name}`)).toBe('mine');
    });

    it('a file spelled differently there is the same file on a disk that ignores case', () => {
      there({ 'memory/N.md': 'theirs' });
      here('memory/n.md', 'mine');
      expect(push()).toMatchObject(quiet);
      // Stands in for such a disk, where the synced file answers to this name too.
      put(join(repo, P, 'memory/n.md'), 'theirs');
      expect(push()).toMatchObject({ replaced: 'memory/N.md' });
    });
  });

  describe('not changed here', () => {
    it.each<[string, () => void]>([
      ['with a record', () => undefined],
      ['without a record', () => (record = undefined)],
      ['with a damaged record', () => (record = { [join(local, 'n/a.md')]: null as never })],
      [
        'pulled, after an older push from here',
        () => {
          there({ 'n/a.md': 'pulled' });
          here('n/a.md', 'pulled');
          recordPulled(repo);
        },
      ],
    ])('a full scan keeps the newer note: %s', (_name, prepare) => {
      sent({ 'n/a.md': 'old' });
      prepare();
      there({ 'n/a.md': 'theirs' });
      expect(push()).toMatchObject({ ...quiet, kept: 1, pushed: [] });
      expect(inRepo('n/a.md')).toBe('theirs');
    });

    it('an ordinary push keeps the newer note on a machine that only pulled it', () => {
      there({ 'n/a.md': 'old' });
      here('n/a.md', 'old');
      recordPulled(repo);
      there({ 'n/a.md': 'theirs' });
      record = {};
      expect(push({ changed: [join('n', 'a.md')] })).toMatchObject({ ...quiet, kept: 1 });
      expect(inRepo('n/a.md')).toBe('theirs');
    });

    it('keeps a version over the size cap from removing the newer one', () => {
      sent({ 's.jsonl': '1\n' });
      there({ 's.jsonl': '1\n2b\n' });
      truncateSync(join(local, 's.jsonl'), MAX_SESSION_FILE_BYTES + 1);
      const said = push({ changed: ['s.jsonl'] });
      expect(said).toMatchObject({ ...quiet, kept: 1, pushed: [] });
      expect(said.all).toContain('GitHub rejects files over');
      expect(inRepo('s.jsonl')).toBe('1\n2b\n');
      expect(push()).toMatchObject({ kept: 1 });
      expect(inRepo('s.jsonl')).toBe('1\n2b\n');
    });

    it('takes back what a stopped push left in the place of a file it keeps', () => {
      there({ 'n/a.md': 'old', 'n/b.md': 'old' });
      there({ 'n/a.md': 'theirs', 'n/b.md': 'theirs' });
      here('n/a.md', 'old');
      here('n/b.md', 'old');
      put(join(repo, P, 'n/a.md'), 'left over');
      rmSync(join(repo, P, 'n/b.md'));
      put(join(repo, P, 'n/b.md/x'), 'left over');
      expect(push()).toMatchObject({ kept: 2 });
      expect([inRepo('n/a.md'), inRepo('n/b.md')]).toEqual(['theirs', 'theirs']);
      expect(gitOut(['status', '--porcelain'], repo)).toBe('');
    });
  });

  describe('only changed here', () => {
    it('says nothing about versions this machine sent, or lines added to one it has', () => {
      sent({ 's.jsonl': '1\n', 'n/a.md': 'old' });
      here('s.jsonl', '1\n2\n');
      here('n/a.md', 'new');
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      record = undefined;
      there({ 's.jsonl': '1\n2\n', 'n/a.md': 'new' });
      here('s.jsonl', '1\n2\n3\n');
      expect(push()).toMatchObject(quiet);
      expect(inRepo('s.jsonl')).toBe('1\n2\n3\n');
    });

    it('a pulled file edited here goes out, also back to what it was before', () => {
      there({ 'n/a.md': 'first' });
      there({ 'n/a.md': 'second' });
      recordPulled(repo);
      here('n/a.md', 'first');
      expect(push()).toMatchObject({ ...quiet, pushed: ['p'] });
      expect(inRepo('n/a.md')).toBe('first');
    });

    it('names what it replaces for a project that was not mapped here at the last pull', () => {
      const path = join(root, 'proj');
      map(join(root, 'elsewhere'));
      there({ 'n/a.md': 'theirs' });
      recordPulled(repo);
      map(path);
      here('n/a.md', 'mine');
      expect(push()).toMatchObject({ replaced: 'n/a.md' });
    });
  });

  describe('lines cut here', () => {
    it('go out and are named when the synced version changed too', () => {
      there({ 's.jsonl': '1\n' });
      sent({ 's.jsonl': '1\n2\n' });
      there({ 's.jsonl': '1\n2\n3b\n' });
      here('s.jsonl', '1\n');
      expect(push()).toMatchObject({ kept: 0, replaced: 's.jsonl' });
      expect(inRepo('s.jsonl')).toBe('1\n');
    });

    it('a shorter version that a pull brought is no cut', () => {
      sent({ 's.jsonl': '1\n2\n' });
      there({ 's.jsonl': '1\n' });
      here('s.jsonl', '1\n');
      recordPulled(repo);
      there({ 's.jsonl': '1\n3b\n' });
      expect(push()).toMatchObject({ kept: 1, replaced: '' });
      expect(inRepo('s.jsonl')).toBe('1\n3b\n');
    });
  });

  describe('deleted here', () => {
    it.each<[string, Changes | undefined]>([
      ['an ordinary push', {}],
      ['a full scan', undefined],
    ])('%s removes only what no other machine changed', (_name, changes) => {
      sent({ 's.jsonl': '1\n', 't.jsonl': '1\n', 's/sub.jsonl': '1\n', 'u.jsonl': '1\n' });
      const old = record!;
      there({ 's.jsonl': '1\n2b\n', 's/sub.jsonl': '1\n2b\n', 'u.jsonl': null });
      for (const rel of ['s.jsonl', 't.jsonl', 's', 'u.jsonl']) {
        rmSync(join(local, rel), { recursive: true });
      }
      const said = push(changes);
      expect(said.spared.split(', ').sort()).toEqual(['s.jsonl', 's/sub.jsonl']);
      expect(said.pushed).toEqual(['p']);
      expect([inRepo('s.jsonl'), inRepo('t.jsonl')]).toEqual(['1\n2b\n', undefined]);
      // Remembered, so that deleting them again after a pull goes out.
      const next = buildManifest({}, 'v', 'c');
      said.settle!(next, false);
      expect(Object.keys(next.files).sort()).toEqual(
        [join(local, 's.jsonl'), join(local, 's', 'sub.jsonl')].sort(),
      );
      expect(next.files[join(local, 's.jsonl')]).toEqual(old[join(local, 's.jsonl')]);
      recordPulled(repo);
      expect(push(changes)).toMatchObject(quiet);
      expect(inRepo('s.jsonl')).toBeUndefined();
    });

    it('puts back a kept file that a stopped push had removed', () => {
      sent({ 's.jsonl': '1\n' });
      there({ 's.jsonl': '1\n2b\n' });
      rmSync(join(local, 's.jsonl'));
      rmSync(join(repo, P), { recursive: true });
      expect(push({})).toMatchObject({ spared: 's.jsonl', pushed: [] });
      expect(inRepo('s.jsonl')).toBe('1\n2b\n');
    });
  });

  describe('a file here and a folder there, or the reverse', () => {
    it('keeps theirs when only they changed it', () => {
      sent({ 'a/x': 'old', b: 'old' });
      record = undefined;
      there({ 'a/x': null });
      there({ a: 'file\n', b: null });
      there({ 'b/y': 'theirs' });
      // `b` is no `*.jsonl`, so nest it to have it looked at.
      expect(push()).toMatchObject({ kept: 1, replaced: '' });
      expect(inRepo('a')).toBe('file\n');
      expect(inRepo('b/y')).toBe('theirs');
    });

    it('keeps their folder in the place of an unchanged file', () => {
      sent({ 'm/b': 'old' });
      there({ 'm/b': null });
      there({ 'm/b/y': 'theirs' });
      expect(push()).toMatchObject({ kept: 1, replaced: '' });
      expect(inRepo('m/b/y')).toBe('theirs');
    });

    it('names each of their files that a changed one replaces', () => {
      sent({ 'm/a/x': 'old', 'm/a/z': 'old', 'm/b': 'old' });
      there({ 'm/a/x': 'theirs', 'm/b': 'theirs' });
      for (const rel of ['a', 'b']) rmSync(join(local, 'm', rel), { recursive: true });
      here('m/a', 'mine');
      here('m/b/y', 'mine');
      const said = push();
      expect(said.replaced.split(', ').sort()).toEqual(['m/a/x', 'm/b']);
      expect(said).toMatchObject({ kept: 0, spared: '' });
      expect([inRepo('m/a'), inRepo('m/b/y')]).toEqual(['mine', 'mine']);
    });

    // Creating a file link needs extra rights on Windows.
    it.skipIf(process.platform === 'win32')('names what a link here replaces', () => {
      sent({ 'm/a.md': 'old', 'm/d/x.md': 'old' });
      there({ 'm/a.md': 'theirs', 'm/d/x.md': 'theirs' });
      for (const rel of ['m/a.md', 'm/d']) rmSync(join(local, rel), { recursive: true });
      symlinkSync(join(root, 'nowhere'), join(local, 'm', 'a.md'));
      symlinkSync(root, join(local, 'm', 'd'));
      expect(push().replaced.split(', ').sort()).toEqual(['m/a.md', 'm/d/x.md']);
    });
  });

  it('after leak recovery the record holds only what went out', () => {
    sent({ 'keep.jsonl': '1\n', 'same.jsonl': '1\n', 'drop.jsonl': '1\n' });
    there({ 'keep.jsonl': '1\n2b\n', '../q/other.jsonl': '1\n' });
    here('red.jsonl', 'token\n');
    here('new.jsonl', 'token\n');
    here('extra.txt', 'not synced\n');
    // A linked folder has no entry of its own.
    symlinkSync(root, join(local, 'linked'), 'junction');
    const said = push();
    const rels = ['keep', 'same', 'drop', 'red', 'new'].map((n) => `${n}.jsonl`);
    const next = buildManifest(
      Object.fromEntries(rels.map((rel) => [join(local, rel), entry(rel)])),
      'v',
      'c',
    );
    // Redact one session, which gets a new line right after, and drop two others.
    here('red.jsonl', 'gone!\n');
    put(join(repo, P, 'red.jsonl'), 'gone!\n');
    appendFileSync(join(local, 'red.jsonl'), 'later\n');
    for (const rel of ['drop.jsonl', 'new.jsonl']) rmSync(join(repo, P, rel));
    said.settle!(next, true);
    expect(Object.keys(next.files).sort()).toEqual(
      ['red.jsonl', 'same.jsonl'].map((rel) => join(local, rel)),
    );
    expect(next.files[join(local, 'red.jsonl')]).toEqual({
      size: 6,
      mtime: 0,
      hash: hashFile(join(repo, P, 'red.jsonl')),
    });
  });

  describe('recordPulled', () => {
    const refs = (at: string): string =>
      execFileSync('git', ['for-each-ref', 'refs/nomad'], { cwd: at }).toString();

    it('writes nothing to a repo further up, and does not stop a pull without an upstream', () => {
      const inner = join(repo, 'inner');
      put(join(inner, 'path-map.json'), '{}');
      recordPulled(inner);
      expect(refs(repo)).toBe('');
      expect(() => recordPulled(repo)).not.toThrow();
    });
  });
});
