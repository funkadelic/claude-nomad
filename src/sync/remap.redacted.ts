/** Remembers what Redact changed when the push stops after it. */

import { statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { backupBase, claudeHome, manifestPath } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { warn } from '../core/utils.ts';
import {
  buildManifest,
  hashFile,
  readManifest,
  writeManifest,
  type ManifestEntry,
} from './manifest.ts';
import { isSameLook, type Look, type Rewrites } from './remap.base.ts';
import type { ProjectPush } from './remap.mirror.ts';
import { blobsHere, type Theirs } from './remap.theirs.ts';
import { escapeUnsafe } from './settings-classify.ts';

/** Whether `saved` is the backup of how Redact found a file. A copy can lose a fraction of a millisecond. */
function isBackupOf(saved: string, { before }: { before: Look }): boolean {
  const st = statSync(saved, { throwIfNoEntry: false });
  return st?.size === before.size && Math.abs(st.mtimeMs - before.mtimeMs) < 2;
}

/**
 * For a push that stopped after Redact: mark the files that were old copies when Redact changed
 * them, so that the next push does not take them for changes made here.
 *
 * @param rewrites - What Redact rewrote.
 * @param ts - Backup timestamp of the push, to find the originals.
 */
export function recordRedacted(
  projects: ProjectPush[],
  { repo, record, sessions }: Theirs,
  rewrites: Rewrites,
  ts: string,
): void {
  try {
    // Without a scanner version, the first push still scans everything.
    const next = readManifest(manifestPath()) ?? buildManifest({}, '', '');
    const pulled = { ...next.pulled };
    let isAnyOld = false;
    for (const [src, rewrite] of rewrites) {
      const saved = join(backupBase(), ts, relative(claudeHome(), src));
      const now = statSync(src, { throwIfNoEntry: false });
      if (!isSameLook(now, rewrite.after) || !isBackupOf(saved, rewrite)) continue;
      const project = projects.find(({ localDir }) => src.startsWith(`${localDir}${sep}`));
      const rel = relative(project?.localDir ?? '', src);
      const kept = project?.judged.keep.get(rel);
      const path = `shared/projects/${project?.logical}/${rel.split(sep).join('/')}`;
      const upstream = sessions.get(path);
      const old = record[src] as ManifestEntry | undefined;
      const blobs = blobsHere(repo, [saved, src]);
      const synced = [kept, upstream, old?.blob, old?.redacted];
      if (!synced.includes(blobs.get(saved)) && hashFile(saved) !== old?.hash) continue;
      const files = src in next.files ? next.files : pulled;
      const entry = old ?? { size: -1, mtime: 0, hash: '', blob: kept ?? upstream };
      const theirs = rewrite.staged?.from === upstream ? rewrite.staged : undefined;
      files[src] = { ...entry, redacted: blobs.get(src), theirs };
      isAnyOld = true;
    }
    if (isAnyOld) writeManifest(manifestPath(), { ...next, pulled });
  } catch (err) {
    warn(
      `could not record what Redact changed (${escapeUnsafe(errorText(err))}), so the next push may replace a newer session from another machine`,
    );
  }
}
