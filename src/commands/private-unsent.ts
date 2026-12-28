/**
 * Names the session files that push leaves out only because of the sync repo: a `.gitignore` that is
 * missing here never counts as deleted, as it can be lost with its folder.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { gitCaptureRaw, warn } from '../core/utils.ts';
import { rulesFrom, rulesOnDisk } from '../sync/synced-ignore.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { orStop } from './held-files.ts';
import {
  copiedRoots,
  localFiles,
  type LocalFile,
  rulesHere,
  trackedFiles,
} from './local-copies.ts';
import { placeOf, rulesInRepo, rulesOnceCopied, type WouldCopy } from './private-staged.ts';

const SESSIONS = 'shared/projects/';

/** The session `.gitignore` files in the sync repo folder with another text than here, by repo path. */
function otherRules(repo: string): Map<string, string> {
  const list = ['ls-files', '-z', '--cached', '--others', '--', `:(glob)${SESSIONS}**/.gitignore`];
  const paths = new Set(gitCaptureRaw(list, repo).split('\0').filter(Boolean));
  const roots = copiedRoots(repo);
  const places = [...paths].map((path) => [path, placeOf(roots, path)] as const);
  return new Map(
    places.filter(([path, here]) => {
      const text = rulesOnDisk(join(repo, path));
      return here !== '' && text !== undefined && rulesHere(here)?.equals(text) !== true;
    }),
  );
}

/** The files here that only a `.gitignore` of the sync repo hides, and those `.gitignore` files' places here. */
function hiddenThere(
  repo: string,
  rulesAt: (path: string, here: string) => Buffer | undefined,
): { files: LocalFile[]; places: string[] } {
  // Without its own .git, git would answer for a repo further up.
  const others = existsSync(join(repo, '.git')) ? otherRules(repo) : new Map<string, string>();
  if (others.size === 0) return { files: [], places: [] };
  const tracked = trackedFiles(repo);
  const folders = [...others.keys()].map((path) => path.slice(0, -'.gitignore'.length));
  const files = localFiles(repo, tracked).files.filter(
    ({ path }) => !tracked.has(path) && folders.some((folder) => path.startsWith(folder)),
  );
  const roots = copiedRoots(repo);
  const paths = files.map(({ path }) => path);
  const there = rulesFrom(repo, paths, (path) => rulesAt(path, placeOf(roots, path)));
  const here = rulesFrom(repo, paths, (path) => {
    const place = path.startsWith(SESSIONS) ? placeOf(roots, path) : '';
    return place === '' ? rulesOnDisk(join(repo, path)) : rulesHere(place);
  });
  const found = files.filter(({ path }) => others.has(there.get(path) ?? '') && !here.has(path));
  const rules = new Set(found.map(({ path }) => others.get(there.get(path)!)!));
  return { files: found, places: [...rules] };
}

/**
 * Name the session files that a push leaves out although no rule here hides them. Call it once push
 * has copied.
 *
 * @param unsent - The files `neverSent` cannot explain.
 * @param would - What a dry run would have copied.
 * @param opts.isPulledFirst - The push half of a sync dry run: the pull brings a missing `.gitignore`.
 * @returns Repo paths of those a `.gitignore` of the sync repo hides.
 */
export function reportUnsent(
  repo: string,
  unsent: readonly LocalFile[],
  would: WouldCopy,
  { dryRun = false, isPulledFirst = false }: { dryRun?: boolean; isPulledFirst?: boolean },
): string[] {
  const rulesAt = dryRun ? rulesOnceCopied(would) : rulesInRepo;
  const { files, places } = orStop(repo, () =>
    hiddenThere(repo, (path, here) => rulesAt(repo, path, here)),
  );
  const what = dryRun ? 'would not send' : 'did not send';
  if (files.length > 0 && !isPulledFirst) {
    warn(
      `${what} ${fileCount(files.length)} that only a .gitignore in the sync repo hides: ${nameList(files.map(({ abs }) => abs))}. ` +
        `To keep them private without this message, run \`nomad pull\`, which brings that .gitignore here. To share them, put an empty or edited one here and push: ${nameList(places)}`,
    );
  }
  if (unsent.length > 0) {
    warn(
      `${what} ${fileCount(unsent.length)} that no push ever sent, although no .gitignore hides them now: ${nameList(unsent.map(({ abs }) => abs))}. ` +
        'To send them, run `nomad push --full-scan`. To keep them private, add a rule for them to a .gitignore in that folder',
    );
  }
  return files.map(({ path }) => path);
}
