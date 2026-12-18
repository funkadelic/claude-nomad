import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('gitlinkLines', () => {
  const savedEnv = { ...process.env };
  let home: string;
  let repo: string;
  let project: string;

  /** Write path-map.json mapping logical `app` to `path` on this host. */
  const mapApp = (path: string, extras: object = { app: ['.planning', '.claude'] }): void =>
    writeFileSync(
      join(repo, 'path-map.json'),
      JSON.stringify({ projects: { app: { 'test-host': path } }, extras }),
    );

  /** Opt `app` into extras without mapping it to a path on this host. */
  const mapOther = (): void =>
    writeFileSync(
      join(repo, 'path-map.json'),
      JSON.stringify({ projects: {}, extras: { app: ['.planning'] } }),
    );

  /** Lines for repo-relative `.git` paths, created on disk under the sync repo. */
  const linesFor = async (...rels: string[]): Promise<string[]> => {
    const { gitlinkLines } = await import('./gitlink-lines.ts');
    return gitlinkLines(
      repo,
      rels.map((rel) => join(repo, rel)),
    );
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'nomad-gitlink-lines-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.NOMAD_HOST = 'test-host';
    repo = join(home, 'claude-nomad');
    project = join(home, 'code', 'app');
    mkdirSync(repo, { recursive: true });
    mapApp(project);
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    rmSync(home, { recursive: true, force: true });
  });

  it('names the project folder first, then the sync repo copy', async () => {
    const source = join(project, '.planning', 'w', 'ra', '.git');
    mkdirSync(source, { recursive: true });
    const rel = 'shared/extras/app/.planning/w/ra/.git';
    expect(await linesFor(rel)).toEqual([
      `gitlink: ${rel} would push as submodule: first move or delete ${source} ` +
        `(every push copies it again), then delete ${rel} in the sync repo`,
    ]);
  });

  it('groups many entries per folder, apart from those only the sync repo still has', async () => {
    const base = 'shared/extras/app/.planning/w';
    const onHost = ['m1/ra/.git', 'm1/rb/.git', 'm3/b/proj/.git'];
    for (const rel of onHost) {
      mkdirSync(join(project, '.planning', 'w', rel), { recursive: true });
    }
    const lines = await linesFor(
      ...onHost.map((rel) => `${base}/${rel}`),
      `${base}/old/a/.git`,
      `${base}/old/b/.git`,
    );
    expect(lines).toEqual([
      `gitlink: 3 nested .git entries under ${base} would push as submodules ` +
        `(first: ${base}/m1/ra/.git): first move or delete those .git entries in ` +
        `${join(project, '.planning', 'w')} (every push copies it again), ` +
        `then delete those .git entries under ${base} in the sync repo`,
      `gitlink: 2 nested .git entries under ${base}/old would push as submodules ` +
        `(first: ${base}/old/a/.git): delete those .git entries under ${base}/old in the sync repo`,
    ]);
  });

  it.each([
    ['the extra is no longer opted in', '.planning', {}],
    ['another extra is opted in', '.planning', { app: ['.claude'] }],
    ['the extra name is not supported', 'docs', { app: ['docs'] }],
    ['the extras value is null', '.planning', { app: null }],
    ['the extras value is a string', '.planning', { app: '.planning' }],
    ['push filters the path out', join('.claude', 'worktrees'), { app: ['.claude'] }],
  ])('never asks to delete a live host repo when %s', async (_n, folder, extras) => {
    mapApp(project, extras);
    mkdirSync(join(project, folder, 'wip', '.git'), { recursive: true });
    const rel = `shared/extras/app/${folder.replaceAll('\\', '/')}/wip/.git`;
    expect(await linesFor(rel)).toEqual([
      `gitlink: ${rel} would push as submodule: delete ${rel} in the sync repo`,
    ]);
  });

  it.each([
    ['a folder inside the extra', ['.planning', 'w']],
    ['the extra folder itself', ['.planning']],
  ])('never asks to delete a live repo behind a link at %s', async (_n, at) => {
    const real = join(home, 'real');
    mkdirSync(join(real, 'wip', '.git'), { recursive: true });
    const link = join(project, ...at);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(real, link, 'junction');
    const rel = ['shared/extras/app', ...at, 'wip/.git'].join('/');
    expect(await linesFor(rel)).toEqual([
      `gitlink: ${rel} would push as submodule: delete ${rel} in the sync repo`,
    ]);
  });

  it('never names the project itself when the extra folder is its own repo', async () => {
    mkdirSync(join(project, '.planning', '.git'), { recursive: true });
    mkdirSync(join(project, '.planning', 'sub', '.git'), { recursive: true });
    const base = 'shared/extras/app/.planning';
    const [line] = await linesFor(`${base}/.git`, `${base}/sub/.git`);
    expect(line).toContain(`those .git entries in ${join(project, '.planning')} (`);
  });

  it('points at the sync repo alone when the host copy is already gone', async () => {
    const rel = 'shared/extras/app/.planning/w/ra/.git';
    expect(await linesFor(rel)).toEqual([
      `gitlink: ${rel} would push as submodule: delete ${rel} in the sync repo`,
    ]);
  });

  it('maps a session path to the host session folder', async () => {
    const { encodePath } = await import('../../core/utils.json.ts');
    const source = join(home, '.claude', 'projects', encodePath(project), 'abc', '.git');
    mkdirSync(source, { recursive: true });
    const [line] = await linesFor('shared/projects/app/abc/.git');
    expect(line).toContain(`first move or delete ${source} (`);
  });

  it.each([
    ['TBD path', () => mapApp('TBD')],
    ['no entry', () => mapOther()],
    ['unreadable map', () => writeFileSync(join(repo, 'path-map.json'), '{oops')],
  ])('names only the sync repo copy when the project is not mapped here (%s)', async (_n, seed) => {
    seed();
    const [line] = await linesFor('shared/extras/app/.planning/w/.git');
    expect(line).toMatch(/would push as submodule: delete shared\/\S+ in the sync repo$/);
  });

  it('keeps one rm line per entry outside the copied folders', async () => {
    expect(await linesFor('shared/a/.git', 'shared/b/.git', 'shared/extras/app/.git')).toEqual(
      ['shared/a/.git', 'shared/b/.git', 'shared/extras/app/.git'].map(
        (rel) =>
          `gitlink: ${rel} would push as submodule (run: rm -rf ${rel} or remove the nested repo)`,
      ),
    );
  });

  it('escapes control characters in a path', async () => {
    const [line] = await linesFor('shared/extras/app/.planning/a\u001b[2J/.git');
    expect(line).not.toContain('\u001b');
    expect(line).toContain(String.raw`a\u001b[2J`);
  });
});
