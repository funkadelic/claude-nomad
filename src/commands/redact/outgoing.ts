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
import { claudeExtraRoot, eachExtrasTarget } from '../../sync/extras/core.ts';
import { sharedNameRoot } from '../../sync/links.mirror.ts';
import { knownFiles } from '../../sync/manifest.ts';
import { isOversize, listFiles } from '../../sync/remap.size.ts';
import { skillsRoot } from '../../sync/skills-sync.ts';
import { readPushStatus } from '../held-files.ts';
import { isGsdDropped, parsePorcelainZ } from '../push/allowlist.ts';
import { enumerateSourceFiles, readManifest } from '../push/manifest.ts';
import type { ScanFn } from '../push/gitleaks.scan.ts';
import { listPlaces } from './copies.ts';
import { hiddenCopies, type Place } from './hidden.ts';

/** A folder that push copies, and where to. */
type Source = Pick<Place, 'path' | 'stagedRel'> & { skip?: (rel: string) => boolean };

/** The session files that changed since the last push. */
function sessionPlaces(map: PathMap): Omit<Place, 'isRedacted'>[] {
  const sent = knownFiles(readManifest(manifestPath()));
  return Object.entries(map.projects).flatMap(([logical, hosts]) => {
    const project = hosts[HOST];
    const dir = join(claudeHome(), 'projects', encodePath(project ?? ''));
    if (!project || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    return enumerateSourceFiles(dir)
      .filter((path) => {
        const { size, mtimeMs } = lstatSync(path);
        return sent[path]?.size !== size || sent[path].mtime !== mtimeMs;
      })
      .map((path) => ({
        path,
        stagedRel: join('shared', 'projects', logical, relative(dir, path)),
      }));
  });
}

/** The other folders and files push copies: skills, project files, and shared names if they are copies. */
function sources(map: PathMap): Source[] {
  const extras = eachExtrasTarget(
    { map, extrasMap: map.extras ?? {} },
    { unmapped: 0, skipped: 0 },
  );
  const shared = process.platform === 'win32' ? allSharedLinks(map, { quiet: true }) : [];
  const roots = [skillsRoot(), ...shared.map(sharedNameRoot)];
  return [
    ...roots.map((r) => ({ path: r.local, stagedRel: r.repo, skip: r.isExcluded })),
    ...[...extras].map(({ logical, localRoot, dirname }) => ({
      path: join(localRoot, dirname),
      stagedRel: join('shared', 'extras', logical, dirname),
      skip: dirname === '.claude' ? claudeExtraRoot(logical, localRoot, map).isExcluded : undefined,
    })),
  ];
}

/** Every file here that the next push can send, except those it leaves out for their size. */
function outgoingFiles(): Omit<Place, 'isRedacted'>[] {
  const repo = repoHome();
  const map = readPathMap(join(repo, 'path-map.json'));
  const copied = sources(map).flatMap(({ path, stagedRel, skip }) =>
    listFiles(path, skip).map((rel) => ({
      path: join(path, rel),
      stagedRel: join(stagedRel, rel),
    })),
  );
  // What push copies is looked at where it comes from; a copy of it in the repo can be an old one.
  const own = parsePorcelainZ(readPushStatus(repo).status)
    .filter((name) => !/^shared\/(projects|extras|skills)\//.test(name) && !isGsdDropped(name))
    .map((name) => ({ path: join(repo, name), stagedRel: name }));
  return [...sessionPlaces(map), ...copied, ...own].filter(
    ({ path }) => lstatSync(path, { throwIfNoEntry: false })?.isFile() && !isOversize(path),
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
    outgoingFiles()
      .filter(({ path }) => !files.includes(path))
      .map((place) => ({ ...place, isRedacted: false }));
  const hidden = hiddenCopies(own, scan, { rule, others });
  if (hidden.length === 0) return '';
  return (
    'there are copies of its secrets that gitleaks does not see:\n' +
    `${hidden.map((e) => listPlaces(e.path, e.findings)).join('\n')}\n` +
    '  With the secret gone, nothing would stop a push from sending them. Remove them yourself, ' +
    `wait 5 minutes, then run nomad redact ${id} again`
  );
}
