/** Asks git which files of a synced folder its ignore rules hide. */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { die, gitCaptureRaw } from '../core/utils.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { orStop } from './synced-state.ts';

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

/** `git check-ignore -v` for repo paths, with `dir` as the work tree. */
const askRules = (repo: string, dir: string, paths: string[]): string[] =>
  paths.length === 0
    ? []
    : orStop(repo, () => checkIgnore(repo, dir, paths, [], ['-v']) ?? die('git check-ignore'));

/** `askRules` for paths below a link: in a folder with only the ignore files above the link. */
function askBelowLinks(repo: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const dir = mkdtempSync(join(tmpdir(), 'nomad-ignore-'));
  try {
    for (const parent of new Set(paths.flatMap((p) => parentsOf(p.split('/').join(sep))))) {
      const from = join(repo, parent, '.gitignore');
      if (obstruction(repo, from) !== undefined) continue;
      if (!lstatSync(from, { throwIfNoEntry: false })?.isFile()) continue;
      mkdirSync(join(dir, parent), { recursive: true });
      copyFileSync(from, join(dir, parent, '.gitignore'));
    }
    return askRules(repo, dir, paths);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The ignore file that keeps git from committing each repo path, as git names it: a repo path, or
 * the path of a file outside the repo. Paths git would commit are left out. Stops when git fails.
 */
export function ignoreRules(repo: string, repoPaths: string[]): Map<string, string> {
  const rules = new Map<string, string>();
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git'))) return rules;
  // Git refuses a path below a link, and then answers for none of them.
  const isBelowLink = (path: string): boolean => {
    const target = join(repo, path);
    return ![undefined, target].includes(obstruction(repo, target));
  };
  const below = repoPaths.filter(isBelowLink);
  const plain = repoPaths.filter((path) => !below.includes(path));
  // Four fields per path: source, line, pattern, path. A `!` pattern is one that shows the path.
  const fields = [...askRules(repo, repo, plain), ...askBelowLinks(repo, below)];
  for (let i = 0; i < fields.length; i += 4) {
    if (!fields[i + 2].startsWith('!')) rules.set(fields[i + 3].slice(2), fields[i]);
  }
  return rules;
}
