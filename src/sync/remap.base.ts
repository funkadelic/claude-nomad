/**
 * Keeps the push manifest true to what was last in sync here: for each session file its content in
 * the sync repo (`blob`), and how the file looked on this machine.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { manifestPath, MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { gitCaptureRaw, warn } from '../core/utils.ts';
import {
  buildManifest,
  knownFiles,
  readManifest,
  writeManifest,
  type Manifest,
} from './manifest.ts';
import { upstreamReader } from './remap.head.ts';
import { type ProjectPush } from './remap.mirror.ts';
import { blobsHere, SYNCED_REF, type Theirs } from './remap.theirs.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { lsTree } from './synced-state.ts';

/** Git blobs of the session files in `ref`, by repo path. */
const blobsAt = (repo: string, ref: string): Map<string, string> =>
  new Map(lsTree(repo, ref, 'shared/projects').map(({ path, blob }) => [path, blob]));

/** Whether the sync repo has all of its upstream branch, so what a pull copied is current. */
function hasUpstream(repo: string): boolean {
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git'))) return false;
  try {
    return gitCaptureRaw(['rev-list', '-n', '1', 'HEAD..@{u}'], repo) === '';
  } catch {
    return false;
  }
}

/** What a pull copied. */
export type PullCopy = {
  /** Local session folder of each project it copied, by logical name. */
  dirs: ReadonlyMap<string, string>;
  /** Absolute local paths of transcripts it kept, as they grew here. */
  kept: readonly string[];
  /** Whether it got through every project. */
  isComplete: boolean;
};

/** Entries for what a pull copied, by local path. Size -1 where the local file is not the synced one. */
function copiedFiles(
  repo: string,
  known: Manifest['files'],
  dirs: PullCopy['dirs'],
): Manifest['files'] {
  const files: Manifest['files'] = {};
  const blobs = blobsAt(repo, '@{u}');
  const same = upstreamReader(repo)(repo, [...blobs.keys()]);
  for (const [path, blob] of blobs) {
    const [, , logical, ...rest] = path.split('/');
    const dir = dirs.get(logical);
    const src = dir === undefined ? undefined : join(dir, ...rest);
    if (src === undefined || !existsSync(src) || !statSync(src).isFile()) continue;
    const { size, mtimeMs } = statSync(src);
    const isSynced = same.has(path) && statSync(join(repo, path)).size === size;
    const hash = known[src]?.blob === blob ? known[src].hash : '';
    files[src] = { size: isSynced ? size : -1, mtime: mtimeMs, hash, blob };
  }
  return files;
}

/** Record what a pull brought here. A failure only warns, as the files are already in place. */
export function recordPulled(repo: string, { dirs, kept, isComplete }: PullCopy): void {
  try {
    const old = readManifest(manifestPath());
    // Without a scanner version, the first push still scans everything.
    const next = old ?? buildManifest({}, '', '');
    const isCurrent = hasUpstream(repo);
    const copied = isCurrent ? copiedFiles(repo, knownFiles(old), dirs) : {};
    const hadIt = new Set(Object.keys(next.files));
    // Without an entry the next push sends them.
    for (const src of kept) delete next.files[src];
    next.pulled ??= {};
    for (const [src, entry] of Object.entries(copied)) {
      (hadIt.has(src) ? next.files : next.pulled)[src] = entry;
    }
    if (old === null && Object.keys(copied).length === 0) return;
    writeManifest(manifestPath(), next);
    if (isComplete && isCurrent) markSynced(repo, '@{u}');
  } catch (err) {
    warn(
      `could not record which sessions this pull brought (${escapeUnsafe(errorText(err))}), so the next push may name or leave out more files than it needs to`,
    );
  }
}

/** Remember the commit of a finished pull or push, for a later pull that stops partway. */
const markSynced = (repo: string, commit: string): string =>
  gitCaptureRaw(['update-ref', SYNCED_REF, commit], repo);

/** Whether Redact rewrote `src` since the push looked at it. */
const isRedacted = (src: string, size: number, mtime: number): boolean => {
  const st = statSync(src, { throwIfNoEntry: false });
  if (st === undefined || (st.size === size && st.mtimeMs === mtime)) return false;
  return readFileSync(src, 'utf8').includes('[REDACTED:');
};

/** Bring the entries of one project in line with the commit that was pushed. */
function settleProject(
  next: Manifest,
  project: ProjectPush,
  { repo, record, sessions }: Theirs,
  now: ReadonlyMap<string, string>,
  hadLeak: boolean,
): void {
  const { localDir, repoDst, logical, judged } = project;
  // Remembered until a pull brings them back, so deleting them again goes out.
  for (const rel of judged.spared.keys())
    next.files[join(localDir, rel)] = record[join(localDir, rel)];
  const looked = new Set(project.rels);
  for (const src of Object.keys(next.files).filter((abs) => abs.startsWith(`${localDir}${sep}`))) {
    const rel = relative(localDir, src);
    const path = `shared/projects/${logical}/${rel.split(sep).join('/')}`;
    const entry = next.files[src];
    const [sent, blob] = [join(repoDst, rel), now.get(path)];
    if (judged.keep.has(rel)) {
      next.files[src] = { ...entry, blob: judged.keep.get(rel) ?? record[src]?.blob };
      if (!hadLeak || !isRedacted(src, entry.size, entry.mtime)) continue;
      // Still the older copy, only without the secret.
      const { size, mtimeMs } = statSync(src);
      next.files[src] = { size, mtime: mtimeMs, hash: '', blob: blobsHere(repo, [src]).get(src) };
    } else if (blob !== undefined && looked.has(rel)) {
      // What went out, which can have more lines than when the push first looked.
      next.files[src] = { ...entry, blob };
    } else if (
      blob === undefined &&
      (looked.has(rel) || sessions.has(path)) &&
      !existsSync(sent) &&
      entry.size <= MAX_SESSION_FILE_BYTES
    ) {
      // Dropped, so the next push has to look at it again.
      delete next.files[src];
    }
  }
}

/**
 * Correct the manifest a push is about to save. Call it once the push reached the remote.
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
  const now = blobsAt(theirs.repo, 'HEAD');
  for (const project of projects) settleProject(next, project, theirs, now, hadLeak);
  markSynced(theirs.repo, 'HEAD');
}
