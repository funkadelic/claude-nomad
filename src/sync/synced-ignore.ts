/** Asks git which files of a synced folder its ignore rules hide. */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { lexists } from '../core/fs-presence.ts';
import { die, gitCaptureRaw } from '../core/utils.ts';
import { parentsOf } from './remap.mirror.ts';
import { orStop, type SyncedState } from './synced-state.ts';

/** Run `git check-ignore` on `rels` in `dir`. `undefined` when git cannot say. */
function checkIgnore(
  repo: string,
  dir: string,
  rels: string[],
  config: string[],
  flags: string[],
): string[] | undefined {
  try {
    const gitDir = gitCaptureRaw(['rev-parse', '--absolute-git-dir'], repo).replace(/\n$/, '');
    const at = [...config, `--git-dir=${gitDir}`, `--work-tree=${dir}`];
    const args = [...at, 'check-ignore', '--no-index', '-z', '--stdin', ...flags];
    const out = execFileSync('git', args, {
      cwd: dir,
      // `./` keeps git from reading a name that starts with `:` as a pattern. It comes back too.
      input: rels.map((rel) => `./${rel.split(sep).join('/')}`).join('\0'),
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.toString().split('\0').slice(0, -1);
  } catch (err) {
    // Exit status 1 is git's answer that none of them is ignored.
    return (err as { status?: number }).status === 1 ? [] : undefined;
  }
}

/**
 * Which of `rels` the ignore files in `dir` cover, as git would see them there. `undefined` when
 * git cannot say. `dir` needs no repo of its own: git reads it as the sync repo's work tree.
 *
 * @param isOwnOnly - Leave out the user's global ignore file.
 */
export function ignoredIn(
  repo: string,
  dir: string,
  rels: string[],
  isOwnOnly = false,
): Set<string> | undefined {
  const own = isOwnOnly ? ['-c', 'core.excludesFile='] : [];
  const paths = checkIgnore(repo, dir, rels, own, []);
  return paths && new Set(paths.map((path) => path.slice(2).split('/').join(sep)));
}

/** Which of `files` the given `.gitignore` texts hide, or `undefined` when that cannot be told. */
export function hiddenBy(
  state: SyncedState,
  rules: ReadonlyMap<string, string | undefined>,
  files: string[],
): Set<string> | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'nomad-ignore-'));
    try {
      for (const [rel, text] of rules) {
        if (text === undefined) continue;
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text, 'latin1');
      }
      return ignoredIn(state.repo, dir, files, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    return undefined;
  }
}

/** Bytes of the `.gitignore` at `path`. Like git, reads none from a link, or where it cannot. */
export function rulesOnDisk(path: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    // `O_NONBLOCK` keeps a pipe from hanging the open. Windows has neither flag, so `lstat` checks too.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return lstatSync(path).isFile() ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** `rulesOnDisk` for a repo path. Like git, reads none behind a link in the sync repo. */
export function rulesAsGit(repo: string, path: string): Buffer | undefined {
  const above = parentsOf(path.split('/').join(sep))
    .slice(1)
    .map((dir) => join(repo, dir));
  const isLink = (dir: string): boolean => lexists(dir) && lstatSync(dir).isSymbolicLink();
  return above.some(isLink) ? undefined : rulesOnDisk(join(repo, path));
}

/** The upstream commit's `.gitignore` at a repo path. */
export function upstreamRules(state: SyncedState, path: string): Buffer | undefined {
  const id = state.theirs.get(path);
  if (id === undefined || id.startsWith('120000')) return undefined;
  const args = ['cat-file', 'blob', id.split(' ')[1]];
  return orStop(state.repo, () =>
    execFileSync('git', args, { cwd: state.repo, stdio: ['ignore', 'pipe', 'pipe'] }),
  );
}

/**
 * The ignore file that keeps git from committing each repo path, as git names it: a repo path, or
 * the path of a file outside the repo. Paths git would commit are left out. Stops when git fails.
 *
 * Asked in a folder of its own, with the rules the next commit will have. The sync repo's folder
 * can hold what a stopped push left, and git refuses a path below a link.
 *
 * @param folder - Repo path of the synced folder. Above it, the rules on disk count.
 * @param changed - Its `.gitignore` files that push changes, by repo path; `undefined` for a deleted one.
 */
export function ignoreRules(
  state: SyncedState,
  folder: string,
  repoPaths: string[],
  changed: ReadonlyMap<string, Buffer | undefined>,
): Map<string, string> {
  return rulesFrom(state.repo, repoPaths, (path) => {
    if (!path.startsWith(`${folder}/`)) return rulesOnDisk(join(state.repo, path));
    return changed.has(path) ? changed.get(path) : upstreamRules(state, path);
  });
}

/** `ignoreRules` with the text of each `.gitignore` from `textOf`, by its repo path. */
export function rulesFrom(
  repo: string,
  repoPaths: string[],
  textOf: (path: string) => Buffer | undefined,
): Map<string, string> {
  const rules = new Map<string, string>();
  // Without its own .git, git would answer for a repo further up.
  if (repoPaths.length === 0 || !existsSync(join(repo, '.git'))) return rules;
  const dir = mkdtempSync(join(tmpdir(), 'nomad-ignore-'));
  try {
    for (const parent of new Set(repoPaths.flatMap((p) => parentsOf(p.split('/').join(sep))))) {
      const path = join(parent, '.gitignore');
      const text = textOf(path.split(sep).join('/'));
      // Also without rules: a rule like `name/` only hides what git sees is a folder.
      mkdirSync(join(dir, parent), { recursive: true });
      if (text !== undefined) writeFileSync(join(dir, path), text);
    }
    // Four fields per path: source, line, pattern, path. A `!` pattern is one that shows the path.
    const fields = orStop(
      repo,
      () => checkIgnore(repo, dir, repoPaths, [], ['-v']) ?? die('git check-ignore'),
    );
    for (let i = 0; i < fields.length; i += 4) {
      if (!fields[i + 2].startsWith('!')) rules.set(fields[i + 3].slice(2), fields[i]);
    }
    return rules;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
