import { execFileSync } from 'node:child_process';
import {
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
          ...{ RuleID: 'r', File: path, StartLine: 1, StartColumn: 1, EndColumn: 1 },
          ...{ Match: `key=${VALUE}`, Secret: VALUE, Fingerprint: '' },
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
      extras: { p: ['.planning', '.claude'] },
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
    ['a private project file', () => join(proj, '.claude', 'settings.local.json')],
    ['an old copy in the sync repo', () => join(repo, 'shared', 'projects', 'p', 's2.jsonl')],
    ['a file of gsd', () => join(repo, 'shared', 'agents', 'gsd-x.md')],
  ])('leaves out %s', async (_name, pathOf) => {
    put(pathOf());
    expect(await note()).toBe('');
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
          ...{ schema: 1, scannerVersion: '1', configHash: '' },
          files: { [path]: entry },
        }),
      );
    write({ size, mtime, hash: '' });
    expect(await note()).toBe('');
    write({ size, mtime: mtime - 1, hash: '' });
    expect(await note()).toContain(path);
    write({ size: size + 1, mtime, hash: '' });
    expect(await note()).toContain(path);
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
