/** Lets the leak preview scan only what differs from the sync repo's last commit, as a push does. */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';

import { gitCaptureRaw } from '../../core/utils.ts';
import { listFiles } from '../../sync/remap.size.ts';
import { transformedPaths } from './gitleaks.filtered.ts';
import { repoExecOpts } from './gitleaks.stage.ts';

/** Every attribute but line endings that makes git store something else than what is on disk. */
const TRANSFORMS = ['filter', 'working-tree-encoding', 'ident'];

/** Attributes line that turns those off. Line endings stay as git is set up, as in a push. */
const NO_TRANSFORMS = '* -filter -ident -working-tree-encoding\n';

/** `git commit-tree` asks for a name, and this commit never leaves the preview. */
const IDENTITY = Object.fromEntries(
  ['AUTHOR', 'COMMITTER'].flatMap((who) => [
    [`GIT_${who}_NAME`, 'nomad'],
    [`GIT_${who}_EMAIL`, 'nomad@localhost'],
  ]),
);

/** Run git in `dir`, apart from any repo the environment names. */
const git = (dir: string, args: string[], input?: string): string =>
  gitCaptureRaw(args, dir, { ...repoExecOpts(dir).env, ...IDENTITY }, input);

/** The files of a commit: mode and blob, by repo path. */
function filesOf(repo: string, commit: string): Map<string, string> {
  const records = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0');
  return new Map(
    records.flatMap((record): [string, string][] => {
      const [, mode, blob, path] = /^(\d+) blob (\w+)\t(.*)$/s.exec(record) ?? [];
      return path === undefined ? [] : [[path, `${mode} ${blob}`]];
    }),
  );
}

/** Whether a file has Git attributes for the folder it is in. */
const isRules = (path: string): boolean => basename(path).toLowerCase() === '.gitattributes';

/**
 * Throw when git may store one of `paths` as something else than is on disk, apart from line endings.
 * A push can add, change or delete a `.gitattributes` below `shared/`, so then nobody can tell.
 */
function assertPlain(repo: string, paths: string[], synced: Iterable<string>): void {
  const isShared = (path: string): boolean => path.startsWith('shared/');
  const others = [...[...synced].filter(isShared), ...listFiles(join(repo, 'shared'))];
  if ([...paths, ...others].some(isRules)) throw new Error('a synced folder has a .gitattributes');
  const raw = paths.map((path) => Buffer.from(path));
  if (transformedPaths(repo, raw, TRANSFORMS).length > 0) throw new Error('git converts a file');
}

/** Commit the synced versions of the staged files in `tmpRoot`, reading their blobs from `repo`. */
function commitBase(repo: string, tmpRoot: string): void {
  // Only a version that is in both counts: push can take back a commit that was not sent.
  const [head, upstream] = ['HEAD', '@{u}'].map((commit) => filesOf(repo, commit));
  const files = listFiles(tmpRoot).map((rel) => rel.split(sep).join('/'));
  assertPlain(repo, files, head.keys());
  // Git only ever takes a CR away, so a file without one keeps its line endings.
  const hasCr = (path: string): boolean =>
    lstatSync(join(tmpRoot, path)).isFile() && readFileSync(join(tmpRoot, path)).includes(13);
  const synced = files.filter(
    (path) => head.has(path) && head.get(path) === upstream.get(path) && !hasCr(path),
  );
  execFileSync('git', ['init', '-q'], repoExecOpts(tmpRoot));
  // With it, git would take the entries below for unchanged without a look at the files.
  git(tmpRoot, ['config', 'core.ignoreStat', 'false']);
  const inGit = (...parts: string[]): string => {
    mkdirSync(join(tmpRoot, '.git', ...parts.slice(0, -1)), { recursive: true });
    return join(tmpRoot, '.git', ...parts);
  };
  writeFileSync(inGit('info', 'attributes'), NO_TRANSFORMS);
  const objects = resolve(repo, git(repo, ['rev-parse', '--git-path', 'objects']).trim());
  writeFileSync(inGit('objects', 'info', 'alternates'), `${objects.split(sep).join('/')}\n`);
  const entries = synced.map((path) => `${head.get(path)}\t${path}\0`);
  git(tmpRoot, ['update-index', '-z', '--index-info'], entries.join(''));
  // Fails when a blob is missing, as in a partial clone.
  const tree = git(tmpRoot, ['write-tree']).trim();
  const commit = git(tmpRoot, ['commit-tree', '-m', 'base', tree]).trim();
  git(tmpRoot, ['update-ref', 'HEAD', commit]);
}

/**
 * Give the preview tree the sync repo's last commit as its base, so that the scan leaves out text
 * that is already synced. It writes nothing to the sync repo. When it fails, as before the first
 * push, the tree gets no base, and the scan covers all of it.
 *
 * @param repo - Sync repo root.
 * @param tmpRoot - The preview tree, with every file a push would send.
 */
export function addBase(repo: string, tmpRoot: string): void {
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git'))) return;
  try {
    commitBase(repo, tmpRoot);
  } catch {
    try {
      rmSync(join(tmpRoot, '.git'), { recursive: true, force: true, maxRetries: 3 });
      /* c8 ignore start -- needs a folder that cannot be removed */
    } catch {
      // Without the last step, `update-ref`, the scan covers everything anyway.
    }
    /* c8 ignore stop */
  }
}
