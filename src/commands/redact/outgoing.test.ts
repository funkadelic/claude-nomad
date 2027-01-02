import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_SESSION_FILE_BYTES } from '../../core/config.ts';
import { encodePath } from '../../core/utils.json.ts';
import type { ScanFn } from '../push/gitleaks.scan.ts';

const VALUE = 'SECRET-value-one';

/** A scanner that knows the value only next to its key. */
const scan: ScanFn = (path) =>
  readFileSync(path, 'utf8').startsWith('key=')
    ? [
        {
          RuleID: 'r',
          File: path,
          StartLine: 1,
          StartColumn: 1,
          EndColumn: 1,
          Match: `key=${VALUE}`,
          Secret: VALUE,
          Fingerprint: 'fp-1',
        },
      ]
    : [];

describe('hiddenNote', () => {
  let root: string;
  let repo: string;
  let proj: string;
  let sessions: string;
  let main: string;

  const put = (path: string, text = VALUE): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const note = async (): Promise<string> => {
    const { hiddenNote } = await import('./outgoing.ts');
    return hiddenNote('s1', [main], join('shared', 'projects', 'p'), scan, undefined);
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nomad-outgoing-')));
    repo = join(root, 'repo');
    proj = join(root, 'proj');
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
    vi.stubEnv('NOMAD_REPO', repo);
    vi.stubEnv('NOMAD_HOST', 'h');
    vi.resetModules();
    sessions = join(root, '.claude', 'projects', encodePath(proj));
    main = put(join(sessions, 's1.jsonl'), `key=${VALUE}\n`);
    execFileSync('git', ['init', '-q', repo]);
    const map = {
      projects: { p: { h: proj }, gone: { h: join(root, 'gone') }, other: { x: '/x' } },
      extras: { p: ['.planning', '.claude', 'CLAUDE.md'] },
    };
    put(join(repo, 'path-map.json'), JSON.stringify(map));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('is empty when no file has a copy', async () => {
    put(join(sessions, 's2.jsonl'), 'clean');
    expect(await note()).toBe('');
  });

  it.each([
    ['another session', () => join(sessions, 's2.jsonl')],
    ['a memory note', () => join(sessions, 'memory', 'n.md')],
    ['a skill', () => join(root, '.claude', 'skills', 'k', 'SKILL.md')],
    ['a project file', () => join(proj, '.planning', 'deep', 'n.md')],
    ['a rule of a project', () => join(proj, '.claude', 'rules', 'r.md')],
    ['the sync repo itself', () => join(repo, 'shared', 'rules', 'r.md')],
  ])('names %s that the next push can send', async (_name, pathOf) => {
    const path = put(pathOf());
    const said = await note();
    expect(said).toContain(`${path}  line 1 [r]`);
    expect(said).toContain('wait 5 minutes, then run nomad redact s1 again');
    expect(said).not.toContain(VALUE);
  });

  it.each([
    ['a session of a project that is not synced', () => join(sessions, '..', '-x', 's2.jsonl')],
    ['a private file in .claude', () => join(proj, '.claude', 'settings.local.json')],
    ['a private file in .planning', () => join(proj, '.planning', '.env')],
    ['settings of this machine', () => join(proj, '.planning', 'settings.local.json')],
    ['a private file of a skill', () => join(root, '.claude', 'skills', 'k', '.env')],
    ['a skill of gsd', () => join(root, '.claude', 'skills', 'gsd-x', 'SKILL.md')],
    ['a file of gsd', () => join(repo, 'shared', 'agents', 'gsd-x.md')],
  ])('leaves out %s', async (_name, pathOf) => {
    put(pathOf());
    expect(await note()).toBe('');
  });

  const inRepo = (...parts: string[]): string => join(repo, 'shared', ...parts);

  it.each([
    ['a session', () => inRepo('projects', 'p', 's2.jsonl')],
    ['a session of a project that is not here', () => inRepo('projects', 'other', 's.jsonl')],
    ['a file of .planning', () => inRepo('extras', 'p', '.planning', 'n.md')],
    ['a root file', () => inRepo('extras', 'p', 'CLAUDE.md')],
    ['a file of a project that is not listed', () => inRepo('extras', 'x', '.planning', 'n.md')],
    ['a file of .claude, without that folder here', () => inRepo('extras', 'p', '.claude', 'r.md')],
    ['a skill, without that folder here', () => inRepo('skills', 'k', 'SKILL.md')],
  ])('names %s that a stopped push left in the sync repo', async (_name, pathOf) => {
    const path = put(pathOf());
    expect(await note()).toContain(`${path}  line 1 [r]`);
  });

  it('leaves out what the next push replaces or removes in the sync repo', async () => {
    put(inRepo('projects', 'p', 's1.jsonl'), `${VALUE}\nkey=${VALUE}`);
    put(join(sessions, 's2.jsonl'), 'clean');
    put(inRepo('projects', 'p', 's2.jsonl'));
    put(join(proj, '.planning', 'n.md'), 'clean');
    put(inRepo('extras', 'p', '.planning', 'n.md'));
    put(join(proj, '.claude', 'r.md'), 'clean');
    put(inRepo('extras', 'p', '.claude', 'old.md'));
    put(join(root, '.claude', 'skills', 'k', 'SKILL.md'), 'clean');
    put(inRepo('skills', 'old', 'SKILL.md'));
    expect(await note()).toBe('');
  });

  it('leaves out a file that is gone from the sync repo', async () => {
    const path = put(inRepo('rules', 'r.md'), 'clean');
    const git = (...args: string[]): void =>
      void execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', ...args], {
        cwd: repo,
      });
    git('add', '-A');
    git('commit', '-qm', 'x');
    rmSync(path);
    expect(await note()).toBe('');
  });

  it('looks at its own session only as it is after Redact', async () => {
    put(main, `key=${VALUE} key=${VALUE}\n`);
    expect(await note()).toBe('');
  });

  it.skipIf(process.platform === 'win32').each(['.planning', '.claude', 'CLAUDE.md'])(
    'looks in the sync repo when %s is a link to its copy there',
    async (name) => {
      const own = inRepo('extras', 'p', name);
      const path = put(name === 'CLAUDE.md' ? own : join(own, 'n.md'));
      mkdirSync(proj, { recursive: true });
      symlinkSync(own, join(proj, name));
      expect(await note()).toContain(`${path}  line 1 [r]`);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'says which file it cannot open',
    async () => {
      const path = put(join(proj, '.planning', 'n.md'));
      chmodSync(path, 0);
      const said = await note();
      expect(said).toMatch(/^nomad could not look for copies/);
      expect(said).toContain(`'${path}'. Make sure that you can open the file`);
    },
  );

  it('passes on why the scan cannot run', async () => {
    const { hiddenNote } = await import('./outgoing.ts');
    const stop = (): never => {
      throw new Error('bad overlay');
    };
    expect(() => hiddenNote('s1', [main], 'x', stop, undefined)).toThrow('bad overlay');
  });

  it('says how to allow the secret, with each place where gitleaks sees it', async () => {
    put(join(sessions, 's2.jsonl'));
    const said = await note();
    expect(said).toContain(
      'run nomad push, and when it stops, allow it instead: nomad allow "fp-1"',
    );
    expect(said).not.toContain('git -C');
  });

  it.skipIf(process.platform === 'win32')(
    'leaves out links, which push sends as links',
    async () => {
      mkdirSync(join(proj, '.planning'), { recursive: true });
      symlinkSync(join(root, 'nowhere'), join(proj, '.planning', 'dead.md'));
      symlinkSync(put(join(root, 'elsewhere.md')), join(proj, '.planning', 'live.md'));
      expect(await note()).toBe('');
    },
  );

  it('leaves out a session file that is too large to push', async () => {
    const path = put(join(sessions, 's2.jsonl'));
    truncateSync(path, MAX_SESSION_FILE_BYTES);
    expect(await note()).toContain(path);
    truncateSync(path, MAX_SESSION_FILE_BYTES + 1);
    expect(await note()).toBe('');
  });

  it('leaves out a session that did not change since the last push', async () => {
    const path = put(join(sessions, 's2.jsonl'));
    const { size, mtimeMs: mtime } = statSync(path);
    const manifest = join(root, '.cache', 'claude-nomad', 'push-manifest-h.json');
    const write = (entry: object): string =>
      put(
        manifest,
        JSON.stringify({
          schema: 1,
          scannerVersion: '1',
          configHash: '',
          files: { [path]: entry },
        }),
      );
    write({ size, mtime, hash: '' });
    expect(await note()).toBe('');
    write({ size, mtime: mtime - 1, hash: '' });
    expect(await note()).toContain(path);
    write({ size: size + 1, mtime, hash: '' });
    expect(await note()).toContain(path);
    // Push then keeps what it has in the sync repo.
    const old = put(inRepo('projects', 'p', 's2.jsonl'));
    write({ size, mtime: mtime - 1, hash: createHash('sha256').update(VALUE).digest('hex') });
    const said = await note();
    expect(said).toContain(old);
    expect(said).not.toContain(path);
  });

  it.each([
    ['win32', true],
    ['linux', false],
  ])("looks in this machine's copies of shared files on %s: %s", async (platform, isSent) => {
    const path = put(join(root, '.claude', 'rules', 'r.md'));
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
    expect((await note()).includes(path)).toBe(isSent);
  });
});
