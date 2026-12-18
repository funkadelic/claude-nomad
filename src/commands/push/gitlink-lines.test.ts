import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('gitlinkLines', () => {
  const savedEnv = { ...process.env };
  let home: string;
  let repo: string;
  let project: string;

  /** Write path-map.json mapping logical `app` to `path` on this host. */
  const mapApp = (path: string): void =>
    writeFileSync(
      join(repo, 'path-map.json'),
      JSON.stringify({ projects: { app: { 'test-host': path } } }),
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

  it('puts many nested repos on one line naming the folder that holds them all', async () => {
    mkdirSync(join(project, '.planning', 'w', 'm2', 'ra', '.git'), { recursive: true });
    const base = 'shared/extras/app/.planning/w';
    const lines = await linesFor(
      `${base}/m1/ra/.git`,
      `${base}/m1/rb/.git`,
      `${base}/m2/ra/.git`,
      `${base}/m3/b/proj/.git`,
    );
    expect(lines).toEqual([
      `gitlink: 4 nested .git entries under ${base} would push as submodules ` +
        `(first: ${base}/m1/ra/.git): first move or delete the nested repos in ` +
        `${join(project, '.planning', 'w')} (every push copies it again), ` +
        `then delete the nested repos under ${base} in the sync repo`,
    ]);
  });

  it('never names the project itself when the extra folder is its own repo', async () => {
    mkdirSync(join(project, '.planning', '.git'), { recursive: true });
    const base = 'shared/extras/app/.planning';
    const [line] = await linesFor(`${base}/.git`, `${base}/sub/.git`);
    expect(line).toContain(`nested repos in ${join(project, '.planning')} (`);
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
    ['no entry', () => writeFileSync(join(repo, 'path-map.json'), '{"projects":{}}')],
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
