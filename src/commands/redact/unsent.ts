/** Reads the files in commits of the sync repo that an earlier push made and could not send. */

import { join } from 'node:path';

import { eachBlob } from '../../core/git-blobs.ts';
import { die, gitCaptureRaw } from '../../core/utils.ts';
import { blobsEver } from '../../sync/synced-history.ts';
import { gitLine, orStop, upstreamRef } from '../../sync/synced-state.ts';
import { headResolves } from '../push/first-push.ts';
import { repoExecOpts } from '../push/gitleaks.stage.ts';

/** A file in a commit: where it is in the sync repo, as a full path and as a repo path. */
type UnsentFile = { path: string; stagedRel: string };

/**
 * Call `use` with each file content that the next push sends with the commits that are there now.
 *
 * @throws {NomadFatal} When git cannot read all of them.
 */
export function unsentFiles(repo: string, use: (file: UnsentFile, bytes: Buffer) => void): void {
  if (!headResolves(repo)) return;
  const hasUpstream = upstreamRef(repo) !== undefined;
  const range = hasUpstream ? '@{u}..HEAD' : 'HEAD';
  const listed = orStop(repo, () => gitCaptureRaw(['rev-list', '--objects', range], repo));
  // Of what those commits changed, a merge can have brought what the other machines already have.
  const isNew = new Set(listed.split('\n').map((line) => line.split(' ')[0]));
  const names = new Map(
    blobsEver(repo, range, [], '').flatMap(([name, id]) => (isNew.has(id) ? [[id, name]] : [])),
  );
  eachBlob([...names.keys()], repoExecOpts(repo), (id, bytes) => {
    const stagedRel = names.get(id)!;
    names.delete(id);
    use({ path: join(repo, stagedRel), stagedRel }, bytes);
  });
  if (names.size > 0) die('could not read the commits that were not sent yet. Try again');
}

/** The command that takes back the commits that were not sent, and changes no file. */
export function takeBackCommand(repo: string): string {
  if (upstreamRef(repo) === undefined) return `${gitLine(repo)} update-ref -d HEAD`;
  const sent = orStop(repo, () => gitCaptureRaw(['merge-base', 'HEAD', '@{u}'], repo)).trim();
  return `${gitLine(repo)} reset --soft ${sent.slice(0, 12)}`;
}
