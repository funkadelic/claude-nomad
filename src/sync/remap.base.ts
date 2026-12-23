/**
 * Keeps the push manifest true to what was last in sync here: for each session file its content in
 * the sync repo (`blob`), and how the file looked on this machine.
 */

import { existsSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { manifestPath, MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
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

/** How a file looked at one moment. */
export type Look = { size: number; mtimeMs: number };

/** How Redact found and left each local file it rewrote, by absolute path. */
export type Rewrites = Map<string, { before: Look; after: Look }>;

const isSameLook = (a: Look | undefined, b: Look): boolean =>
  a?.size === b.size && a.mtimeMs === b.mtimeMs;

/** Add one rewrite of `src`. A file rewritten twice keeps its first look if nothing came between. */
export function noteRewrite(rewrites: Rewrites, src: string, before: Look, after: Look): void {
  const prev = rewrites.get(src);
  rewrites.set(src, {
    before: prev !== undefined && isSameLook(prev.after, before) ? prev.before : before,
    after,
  });
}

/** What a pull copied. */
export type PullCopy = {
  /** Local session folder of each project it copied, by logical name. */
  dirs: ReadonlyMap<string, string>;
  /** How each local file looked right after its copy, by absolute path. */
  looks: ReadonlyMap<string, Look>;
  /** Absolute local paths of transcripts it kept, as they grew here. */
  kept: readonly string[];
  /** Whether it got through every project. */
  isComplete: boolean;
};

/** Entries for what a pull copied, by local path. Size -1 where the local file is not the synced one. */
function copiedFiles(
  repo: string,
  known: Manifest['files'],
  { dirs, looks }: Pick<PullCopy, 'dirs' | 'looks'>,
): Manifest['files'] {
  const files: Manifest['files'] = {};
  const blobs = blobsAt(repo, '@{u}');
  const same = upstreamReader(repo)(repo, [...blobs.keys()]);
  for (const [path, blob] of blobs) {
    const [, , logical, ...rest] = path.split('/');
    const dir = dirs.get(logical);
    const src = dir === undefined ? undefined : join(dir, ...rest);
    if (src === undefined || !existsSync(src) || !statSync(src).isFile()) continue;
    const look = looks.get(src);
    const isSynced = same.has(path) && statSync(join(repo, path)).size === look?.size;
    const hash = known[src]?.blob === blob ? known[src].hash : '';
    files[src] = { size: isSynced ? look.size : -1, mtime: look?.mtimeMs ?? 0, hash, blob };
  }
  return files;
}

/** Record what a pull brought here. A failure only warns, as the files are already in place. */
export function recordPulled(repo: string, copy: PullCopy): void {
  const { kept, isComplete } = copy;
  try {
    const old = readManifest(manifestPath());
    // Without a scanner version, the first push still scans everything.
    const next = old ?? buildManifest({}, '', '');
    const isCurrent = hasUpstream(repo);
    const copied = isCurrent ? copiedFiles(repo, knownFiles(old), copy) : {};
    const hadIt = new Set(Object.keys(next.files));
    // Without an entry the next push sends them.
    for (const src of kept) delete next.files[src];
    next.pulled = { ...next.pulled };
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

/** Whether Redact alone made `src` what it is now, starting from what the push looked at. */
function isOnlyRedacted(rewrites: Rewrites, src: string, looked: Look): boolean {
  const rewrite = rewrites.get(src);
  const now = statSync(src, { throwIfNoEntry: false });
  return (
    rewrite !== undefined && isSameLook(looked, rewrite.before) && isSameLook(now, rewrite.after)
  );
}

/** Bring the entries of one project in line with the commit that was pushed. */
function settleProject(
  next: Manifest,
  project: ProjectPush,
  { repo, record, sessions }: Theirs,
  now: ReadonlyMap<string, string>,
  rewrites: Rewrites,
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
    const wasSent = looked.has(rel) && !judged.keep.has(rel);
    if (
      blob === undefined &&
      (wasSent || sessions.has(path)) &&
      !lexists(sent) &&
      entry.size <= MAX_SESSION_FILE_BYTES
    ) {
      // Dropped, also when it was redacted before, so the next push has to look at it again.
      delete next.files[src];
      continue;
    }
    const oldBlob = looked.has(rel) ? judged.keep.get(rel) : (entry.blob ?? '');
    if (
      oldBlob !== undefined &&
      isOnlyRedacted(rewrites, src, { size: entry.size, mtimeMs: entry.mtime })
    ) {
      // Still an old copy, only without the secret.
      const { size, mtimeMs } = statSync(src);
      next.files[src] = { size, mtime: mtimeMs, hash: '', blob: blobsHere(repo, [src]).get(src) };
    } else if (judged.keep.has(rel)) {
      next.files[src] = { ...entry, blob: oldBlob ?? record[src]?.blob };
    } else if (blob !== undefined && looked.has(rel)) {
      // What went out, which can have more lines than when the push first looked.
      next.files[src] = { ...entry, blob };
    }
  }
}

/**
 * Give the files of dropped sessions the entries they had before the push, as nothing of them went
 * out. The next push then looks at them again, and sends again what was deleted here.
 */
function settleDropped(
  next: Manifest,
  { localDir, gone, judged }: ProjectPush,
  record: Theirs['record'],
  dropped: ReadonlySet<string>,
): void {
  const here = Object.keys(next.files).filter((abs) => abs.startsWith(`${localDir}${sep}`));
  for (const rel of [...here.map((abs) => relative(localDir, abs)), ...gone]) {
    const sid = rel.split(sep)[0].replace(/\.jsonl$/, '');
    if (!dropped.has(sid) || judged.keep.has(rel)) continue;
    const src = join(localDir, rel);
    if (record[src] === undefined) delete next.files[src];
    else next.files[src] = record[src];
  }
}

/**
 * Correct the manifest a push is about to save. Call it once the push reached the remote.
 *
 * @param next - The new manifest, changed in place. It describes the local files before the push.
 * @param rewrites - What Redact rewrote during this push.
 * @param dropped - Ids of the sessions Drop took out of this push.
 */
export function settleManifest(
  next: Manifest,
  projects: ProjectPush[],
  theirs: Theirs,
  rewrites: Rewrites,
  dropped: ReadonlySet<string>,
): void {
  const now = blobsAt(theirs.repo, 'HEAD');
  for (const project of projects) {
    settleProject(next, project, theirs, now, rewrites);
    settleDropped(next, project, theirs.record, dropped);
  }
  markSynced(theirs.repo, 'HEAD');
}
