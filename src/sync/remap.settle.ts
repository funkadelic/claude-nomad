/** Keeps the push manifest true to what a push really sent. */

import { existsSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import { hashFile, type Manifest } from './manifest.ts';
import { type ProjectPush } from './remap.mirror.ts';
import { type Theirs } from './remap.theirs.ts';

/** Record what leak recovery left of one project in the sync repo, not what it was before. */
function settleRecovered(next: Manifest, project: ProjectPush, theirs: Theirs): void {
  const { localDir, repoDst, logical, rels, judged } = project;
  const root = `shared/projects/${logical}/`;
  for (const path of theirs.sessions.keys()) {
    // Dropped with its session, so the next push has to look at it again.
    if (path.startsWith(root) && !existsSync(join(theirs.repo, path))) {
      delete next.files[join(localDir, path.slice(root.length))];
    }
  }
  for (const rel of rels) {
    const [src, sent] = [join(localDir, rel), join(repoDst, rel)];
    // Redact also rewrites a file that is not sent, and may have dropped one that is.
    if (judged.keep.has(rel) || !existsSync(sent)) delete next.files[src];
    else if (statSync(sent).isFile()) {
      // No time, so the next push compares the content: lines may have come in since.
      next.files[src] = { size: statSync(sent).size, mtime: 0, hash: hashFile(sent) };
    }
  }
}

/**
 * Correct the manifest a push is about to save.
 *
 * @param next - The new manifest, changed in place. It describes the local files before the push.
 * @param hadLeak - Whether leak recovery ran, which can drop and rewrite files.
 */
export function settleManifest(
  next: Manifest,
  projects: ProjectPush[],
  theirs: Theirs,
  hadLeak: boolean,
): void {
  for (const project of projects) {
    // Remembered until a pull brings them back, so deleting them again goes out.
    for (const rel of project.judged.spared.keys()) {
      const src = `${project.localDir}${sep}${rel}`;
      next.files[src] = theirs.record[src];
    }
    if (hadLeak) settleRecovered(next, project, theirs);
  }
}
