/** Searches what the next push can send from this machine for copies that keep Redact from working. */

import { lstatSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import {
  allSharedLinks,
  claudeHome,
  HOST,
  manifestPath,
  type PathMap,
  repoHome,
} from '../../core/config.ts';
import { encodePath, readPathMap } from '../../core/utils.json.ts';
import { errorText } from '../../core/error-text.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { claudeExtraRoot, eachExtrasTarget, extrasDenySet } from '../../sync/extras/core.ts';
import { sharedNameRoot } from '../../sync/links.mirror.ts';
import { hashFile, isChanged, knownFiles } from '../../sync/manifest.ts';
import { isOversize, listFiles } from '../../sync/remap.size.ts';
import { skillsRoot } from '../../sync/skills-sync.ts';
import { hasRealFolder, type SyncedRoot, syncedRoot } from '../../sync/synced-roots.ts';
import { readPushStatus } from '../held-files.ts';
import { isGsdDropped, parsePorcelainZ } from '../push/allowlist.ts';
import { isSystemError } from '../push/copy-step.ts';
import { enumerateSourceFiles, readManifest } from '../push/manifest.ts';
import type { ScanFn } from '../push/gitleaks.scan.ts';
import { allowCommand, listHidden, undoUnsent } from './hidden-note.ts';
import { type Hidden, hiddenCopies, type Place } from './hidden.ts';

/** The session files that changed since the last push. */
function sessionPlaces(map: PathMap): Omit<Place, 'isRedacted'>[] {
  const sent = knownFiles(readManifest(manifestPath()));
  return Object.entries(map.projects).flatMap(([logical, hosts]) => {
    const project = hosts[HOST];
    const dir = join(claudeHome(), 'projects', encodePath(project ?? ''));
    if (!project || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    return enumerateSourceFiles(dir)
      .filter((path) => {
        const st = lstatSync(path);
        const now = { size: st.size, mtime: st.mtimeMs };
        return isChanged(sent[path], now, () => hashFile(path));
      })
      .map((path) => ({
        path,
        stagedRel: join('shared', 'projects', logical, relative(dir, path)),
      }));
  });
}

/**
 * The other folders and files push copies: skills, project files, and shared names if they are
 * copies. `mirrored` are those where push removes from the sync repo what this machine does not have
 * and was not sent yet. It only adds to the `others`.
 */
function sources(map: PathMap): { mirrored: SyncedRoot[]; others: SyncedRoot[] } {
  const extras = eachExtrasTarget(
    { map, extrasMap: map.extras ?? {} },
    { unmapped: 0, skipped: 0 },
  );
  const shared = process.platform === 'win32' ? allSharedLinks(map, { quiet: true }) : [];
  const mirrored = [skillsRoot(), ...shared.map(sharedNameRoot)];
  const others: SyncedRoot[] = [];
  for (const { logical, localRoot, dirname } of extras) {
    const repo = `shared/extras/${logical}/${dirname}`;
    if (dirname === '.claude') mirrored.push(claudeExtraRoot(logical, localRoot, map));
    else others.push(syncedRoot(join(localRoot, dirname), repo, extrasDenySet(dirname)));
  }
  return { mirrored, others };
}

/** Every file that the next push can send besides `own`, except those it leaves out for their size. */
function outgoingFiles(own: readonly Omit<Place, 'isRedacted'>[]): Omit<Place, 'isRedacted'>[] {
  const repo = repoHome();
  const map = readPathMap(join(repo, 'path-map.json'));
  const { mirrored, others } = sources(map);
  const isSendable = ({ path }: { path: string }): boolean =>
    lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && !isOversize(path);
  const copied = [...mirrored, ...others].flatMap((root) =>
    listFiles(root.local, root.isExcluded).map((rel) => ({
      path: join(root.local, rel),
      stagedRel: join(root.repo, rel),
    })),
  );
  const nameOf = (place: { stagedRel: string }): string => place.stagedRel.replaceAll('\\', '/');
  const ownNames = new Set(own.map(nameOf));
  const here = [...sessionPlaces(map), ...copied].filter(
    (place) => isSendable(place) && !ownNames.has(nameOf(place)),
  );
  // Push replaces these with the version here. Others that a stopped push left can still go out.
  const replaced = new Set([...ownNames, ...here.map(nameOf)]);
  const cleared = mirrored.filter(hasRealFolder).map((root) => `${root.repo}/`);
  const inRepo = parsePorcelainZ(readPushStatus(repo).status)
    .filter(
      (name) =>
        !replaced.has(name) && !isGsdDropped(name) && !cleared.some((dir) => name.startsWith(dir)),
    )
    .map((name) => ({ path: join(repo, name), stagedRel: name }));
  const ownPaths = new Set(own.map(({ path }) => path));
  return [...here, ...inRepo.filter((p) => isSendable(p) && !ownPaths.has(p.path))];
}

/** What to do about hidden copies in a session or in what goes out with it. */
function describe(id: string, hidden: readonly Hidden[]): string {
  return (
    `there are copies of its secrets that gitleaks does not see:\n${listHidden(hidden)}\n` +
    '  With the secret gone, nothing would stop a push from sending them. ' +
    `${undoUnsent(hidden)}Remove them yourself, wait 5 minutes, then run nomad redact ${id} again. ` +
    `If the secret is not a real one, run nomad push, and when it stops, ${allowCommand(hidden)}`
  );
}

/**
 * Which copies keep a session from being redacted, in it and in what the next push can send, and what
 * to do about them; `''` when there is none.
 *
 * @param id Session id.
 * @param files The session's files, the main transcript first.
 * @param stagedDir Repo path push stages the transcript's folder at.
 * @param scan Scan function that reports real values.
 * @param rule The only rule to redact, if there is one.
 */
export function hiddenNote(
  id: string,
  files: readonly string[],
  stagedDir: string,
  scan: ScanFn,
  rule: string | undefined,
): string {
  const own = files.map((path) => ({
    path,
    stagedRel: join(stagedDir, relative(dirname(files[0]), path)),
    isRedacted: true,
  }));
  const others = (): Place[] =>
    outgoingFiles(own).map((place) => ({ ...place, isRedacted: false }));
  try {
    const hidden = hiddenCopies(own, scan, { rule, others });
    return hidden.length === 0 ? '' : describe(id, hidden);
  } catch (err) {
    if (!isSystemError(err)) throw err;
    return (
      `nomad could not look for copies of its secrets in every file that the next push can send: ${escapeUnsafe(errorText(err))}. ` +
      'Make sure that you can open the file, then try again'
    );
  }
}
