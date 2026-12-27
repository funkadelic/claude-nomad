/** Finds the folders of the sync repo that hold copies, and where each lives on this machine. */

import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { HOST, type PathMap } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { readPathMap } from '../core/utils.json.ts';
import { planningRoots } from './extras/core.ts';
import { isOneFile, looseKey } from './remap.head.ts';
import { obstruction } from './remap.selective.ts';
import { recordedRoots } from './synced-record.ts';

/** A folder on this machine. */
export type Place = {
  /** Absolute path, `''` for nowhere. */
  local: string;
  /** Whether nomad syncs it. If not, only a link here can make a file in the sync repo the original. */
  isSynced: boolean;
};

/** Whether a real folder is at `path`. */
export const isFolder = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * Repo folders that hold copies of this machine's files, of projects it no longer maps too. None
 * below a link: what is there is outside the sync repo.
 */
export function copyFolders(repo: string): string[] {
  const namesIn = (dir: string): string[] =>
    isFolder(join(repo, dir)) ? readdirSync(join(repo, dir)) : [];
  // Elsewhere a shared name is a link into the sync repo, so what is there is no copy.
  const shared =
    process.platform === 'win32'
      ? namesIn('shared').filter((name) => !['extras', 'projects', 'skills'].includes(name))
      : [];
  return [
    'shared/skills',
    ...namesIn('shared/extras').flatMap((name) =>
      ['.claude', '.planning'].map((extra) => `shared/extras/${name}/${extra}`),
    ),
    ...shared.map((name) => `shared/${name}`),
  ].filter((folder) => {
    const path = join(repo, folder);
    // For a real folder that nothing is in the way of, `obstruction` names the folder itself.
    return obstruction(join(repo, 'shared'), path) === path;
  });
}

/** Whether a repo folder is a project's `.planning`. */
export const isPlanning = (folder: string): boolean => folder.endsWith('/.planning');

/** The `.planning` of each project with a path here, whether it is synced or not. */
const planningPlaces = (map: PathMap): [string, Place][] =>
  Object.entries(map.projects)
    .filter(([, hosts]) => hosts[HOST] && hosts[HOST] !== 'TBD')
    .map(([logical, hosts]) => [
      `shared/extras/${logical}/.planning`,
      { local: join(hosts[HOST], '.planning'), isSynced: false },
    ]);

/**
 * Where each repo folder lives here. `undefined` for the `.planning` of a project without a path here:
 * a link to it can be anywhere, so its files may be the originals. Throws when path-map.json cannot be
 * used: without it, a private file in use looks the same as an old copy.
 */
export function localPlaces(repo: string): (folder: string) => Place | undefined {
  const path = join(repo, 'path-map.json');
  const map: PathMap = lexists(path) ? readPathMap(path) : { projects: {} };
  const synced = [...recordedRoots(map).map(({ root }) => root), ...planningRoots()];
  // The synced ones last, so that they replace the others.
  const places = [
    ...planningPlaces(map),
    ...synced.map((root): [string, Place] => [root.repo, { local: root.local, isSynced: true }]),
  ];
  const exact = new Map(places);
  const loose = Map.groupBy(places, ([name]) => looseKey(name));
  /** Whether the disk has one folder for both. */
  const isOne = (name: string, folder: string): boolean =>
    lexists(join(repo, name)) && isOneFile(join(repo, name), join(repo, folder));
  return (folder) => {
    const near = (loose.get(looseKey(folder)) ?? []).filter(([name]) => isOne(name, folder));
    // Another spelling counts only when it leads to one place here.
    const spelled = [...new Map(near.map(([, place]) => [place.local, place])).values()];
    const found = exact.get(folder) ?? (spelled.length === 1 ? spelled[0] : undefined);
    return found ?? (isPlanning(folder) ? undefined : { local: '', isSynced: false });
  };
}
