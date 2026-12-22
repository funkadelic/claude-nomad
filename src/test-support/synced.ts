import type * as nodeFs from 'node:fs';
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { vi } from 'vitest';

import { g, gitOut, makeBareOrigin, setTestIdentity } from './git.ts';

/** Write `files` under `root`, `null` deleting one; parent folders are made as needed. */
export function applyFiles(root: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel);
    rmSync(path, { recursive: true, force: true });
    if (content === null) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

/** This machine, the origin, and another machine's clone, for the synced-file tests. */
export type SyncedWorld = {
  home: string;
  /** Folder of project `p`, whose `.claude` is synced. */
  proj: string;
  repo: string;
  origin: string;
  /** The other machine's clone. */
  other: string;
  /** Commit and push a change made by the other machine. */
  upstream: (files: Record<string, string | null>) => void;
  /** Commit and push whatever `edit` does to the other machine's clone. */
  upstreamEdit: (edit: (clone: string) => void) => void;
  /** What a push does first: take in the other machines' commits. */
  rebase: () => void;
  /** Commit everything in the sync repo, if anything changed. */
  commit: () => void;
  /** Files under `folder` in origin, with their content. */
  inOrigin: (folder: string) => Record<string, string>;
};

/**
 * Build a world under `tmp` and point HOME and NOMAD_HOST at it. The sync repo is
 * `<home>/claude-nomad`, cloned from a bare origin with project `p` mapped to `proj`.
 */
export function makeSyncedWorld(tmp: string): SyncedWorld {
  const origin = makeBareOrigin(tmp);
  const home = join(tmp, 'home');
  const proj = join(tmp, 'proj');
  const repo = join(home, 'claude-nomad');
  const other = join(tmp, 'other');
  mkdirSync(home, { recursive: true });
  mkdirSync(proj);
  g(['clone', '-q', origin, other], tmp);
  setTestIdentity(other);

  const commitIn = (dir: string): void => {
    g(['add', '-A'], dir);
    if (gitOut(['status', '--porcelain'], dir) !== '') g(['commit', '-q', '-m', 'sync'], dir);
  };
  const upstreamEdit = (edit: (clone: string) => void): void => {
    if (gitOut(['branch', '-r'], other) !== '') g(['pull', '-q', '--rebase'], other);
    edit(other);
    commitIn(other);
    g(['push', '-q', '-u', 'origin', 'main'], other);
  };
  const upstream = (files: Record<string, string | null>): void =>
    upstreamEdit((clone) => applyFiles(clone, files));

  const map = { projects: { p: { 'test-host': proj } }, extras: { p: ['.claude'] } };
  upstream({ 'path-map.json': JSON.stringify(map), 'shared/settings.base.json': '{}\n' });
  g(['clone', '-q', origin, repo], tmp);
  setTestIdentity(repo);

  vi.stubEnv('HOME', home);
  vi.stubEnv('NOMAD_HOST', 'test-host');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  vi.resetModules();

  return {
    home,
    proj,
    repo,
    origin,
    other,
    upstream,
    upstreamEdit,
    rebase: () => g(['-c', 'rebase.autoStash=true', 'pull', '-q', '--rebase'], repo),
    commit: () => commitIn(repo),
    inOrigin: (folder) => {
      const list = gitOut(['ls-tree', '-r', '--name-only', 'main', '--', `${folder}/`], origin);
      const paths = list === '' ? [] : list.split('\n');
      return Object.fromEntries(
        paths.map((p) => [p.slice(folder.length + 1), gitOut(['show', `main:${p}`], origin)]),
      );
    },
  };
}

/** Whether anything, a dangling link included, is at `path`. */
export const isThere = (path: string): boolean =>
  existsSync(path) || lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * A factory for `vi.doMock('node:fs', ...)` that makes `alias` lead to the folder `real`, without
 * listing it: how a disk that ignores case treats a second spelling.
 */
export const asOneFolder =
  (alias: string, real: string) =>
  async (importOriginal: <T>() => Promise<T>): Promise<Record<string, unknown>> => {
    const actual = await importOriginal<typeof nodeFs>();
    const lead = (arg: unknown): unknown =>
      typeof arg === 'string' && (arg === alias || arg.startsWith(alias + sep))
        ? real + arg.slice(alias.length)
        : arg;
    return Object.fromEntries(
      Object.entries(actual).map(([name, fn]) => [
        name,
        name.endsWith('Sync')
          ? (...args: unknown[]): unknown => (fn as (...a: unknown[]) => unknown)(...args.map(lead))
          : fn,
      ]),
    );
  };
