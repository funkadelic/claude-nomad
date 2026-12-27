/**
 * Keeps the push manifest true to what was last in sync here: for each session file the version last
 * in sync (`blob`, missing if unknown), and how the file looked on this machine.
 */

import { existsSync, lstatSync, readlinkSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { manifestPath, MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists, statIfReachable } from '../core/fs-presence.ts';
import { gitCaptureRaw, warn } from '../core/utils.ts';
import {
  buildManifest,
  hashFile,
  knownFiles,
  readManifest,
  writeManifest,
  type Manifest,
  type ManifestEntry,
} from './manifest.ts';
import { isBehind, isOneFile, looseKey, upstreamReader } from './remap.head.ts';
import { type ProjectPush } from './remap.mirror.ts';
import { linkToSend } from './remap.selective.ts';
import { blobInRepo, blobsHere, SYNCED_REF, type Theirs } from './remap.theirs.ts';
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

/** Git blobs of a file before and after nomad changed it. */
export type Change = { from: string; to: string };

/** How Redact found and left each local file it rewrote, and its copy in the sync repo, by local path. */
export type Rewrites = Map<string, { before: Look; after: Look; staged?: Change }>;

/** Whether a file still looks as it did. */
export const isSameLook = (a: Look | undefined, b: Look): boolean =>
  a?.size === b.size && a.mtimeMs === b.mtimeMs;

/** Add one rewrite of `src`. A file rewritten twice keeps its first look if nothing came between. */
export function noteRewrite(rewrites: Rewrites, src: string, before: Look, after: Look): void {
  const prev = rewrites.get(src);
  rewrites.set(src, {
    before: prev !== undefined && isSameLook(prev.after, before) ? prev.before : before,
    after,
    staged: prev?.staged,
  });
}

/** Add what Redact did to the sync repo's copy of `src`. Two changes with nothing between are one. */
export function noteStaged(rewrites: Rewrites, src: string, { from, to }: Change): void {
  const rewrite = rewrites.get(src);
  if (rewrite === undefined) return;
  rewrite.staged = { from: rewrite.staged?.to === from ? rewrite.staged.from : from, to };
}

/** What a pull copied. */
export type PullCopy = {
  /** Local session folder of each project it copied, by logical name. */
  dirs: ReadonlyMap<string, string>;
  /** How each local file looked right after its copy, by absolute path. */
  looks: ReadonlyMap<string, Look>;
  /** Absolute local paths of transcripts it kept, as they grew here. */
  kept: readonly string[];
  /** Links to their own synced copy that it replaced (`ownLinks`), by absolute local path. */
  linked: readonly string[];
  /** Whether it got through every project. */
  isComplete: boolean;
};

/** Whether a link is at `path`. */
const isLink = (path: string): boolean => lexists(path) && lstatSync(path).isSymbolicLink();

/**
 * Whether a pull put the file `synced` at `src`. It leaves a file alone where the sync repo has a
 * link, and what was last in sync then stays on record.
 */
const isPulled = (src: string, synced: string): boolean =>
  statIfReachable(src)?.isFile() === true && (isLink(src) || !isLink(synced));

/** Whether a local file looked, right after its copy, like `synced`. A copied link always does. */
const isSyncedLook = (synced: string, look: Look | undefined): look is Look =>
  look !== undefined && (isLink(synced) || statSync(synced).size === look.size);

/** Entries for what a pull copied, by local path. Size -1 where the local file is not the synced one. */
function copiedFiles(
  repo: string,
  known: Manifest['files'],
  { dirs, looks, linked }: Pick<PullCopy, 'dirs' | 'looks' | 'linked'>,
): Manifest['files'] {
  const files: Manifest['files'] = {};
  const blobs = blobsAt(repo, '@{u}');
  const same = upstreamReader(repo)(repo, [...blobs.keys()]);
  for (const [path, blob] of blobs) {
    const [, , logical, ...rest] = path.split('/');
    const dir = dirs.get(logical);
    const src = dir === undefined ? undefined : join(dir, ...rest);
    if (src === undefined || !isPulled(src, join(repo, path))) continue;
    const look = looks.get(src);
    const isSynced = same.has(path) && isSyncedLook(join(repo, path), look);
    const old = known[src];
    // Where the sync repo still has an unsent copy from here, upstream's version never came here.
    // Unless Redact made that copy from it, and changed nothing else.
    const isTheirs = old?.theirs?.from === blob && old.theirs.to === blobInRepo(repo, path);
    // What was changed through a link was made on top of upstream's version.
    const base = same.has(path) || isTheirs || isBehind(src, linked) ? blob : old?.blob;
    const hash = old !== undefined && old.blob === base ? old.hash : '';
    files[src] = { size: isSynced ? look.size : -1, mtime: look?.mtimeMs ?? 0, hash, blob: base };
  }
  return files;
}

/**
 * Record what a pull brought here. A failure only warns, as the files are already in place.
 *
 * @param missing - Entries of files an earlier push had sent that were missing before the pull.
 *   Deleting one again goes out.
 */
export function recordPulled(repo: string, copy: PullCopy, missing: Manifest['files'] = {}): void {
  const { kept, linked, isComplete } = copy;
  try {
    const old = readManifest(manifestPath());
    // Without a scanner version, the first push still scans everything.
    const next = old ?? buildManifest({}, '', '');
    const isCurrent = hasUpstream(repo);
    const files = { ...next.files, ...missing };
    const copied = isCurrent ? copiedFiles(repo, knownFiles({ ...next, files }), copy) : {};
    const hadIt = new Set(Object.keys(files));
    // Without an entry the next push sends them.
    for (const src of kept) delete next.files[src];
    next.pulled = { ...next.pulled };
    for (const [src, entry] of Object.entries(copied)) {
      // This machine had the files behind a link, so deleting one now counts.
      (hadIt.has(src) || isBehind(src, linked) ? next.files : next.pulled)[src] = entry;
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
  return (
    rewrite !== undefined &&
    isSameLook(looked, rewrite.before) &&
    isSameLook(statIfReachable(src), rewrite.after)
  );
}

/** Whether the file at `path` still has the content that `entry` was made from. */
const isSameFile = (path: string, { size, hash }: ManifestEntry): boolean =>
  existsSync(path) && statSync(path).size === size && hashFile(path) === hash;

/** Whether `sent` is a copy of `src`, in the project folder `root`, as `entry` describes it. */
const isCopy = (src: string, sent: string, entry: ManifestEntry, root: string): boolean =>
  isLink(src)
    ? isLink(sent) && readlinkSync(sent) === linkToSend(src, root)
    : !isLink(sent) && isSameFile(sent, entry);

/** Whether the sync repo still has the version `entry` says was last in sync here. */
const isStillSynced = (sent: string, blob: string | undefined, entry: ManifestEntry): boolean =>
  // An older nomad recorded no blob.
  entry.blob === undefined ? isSameFile(sent, entry) : entry.blob === blob;

/** Whether no file or link is at `path`; a folder may be. */
const isNoFile = (path: string): boolean => !lexists(path) || lstatSync(path).isDirectory();

/** Git blobs of one repo path. They differ too when this push sent a commit an earlier one could not. */
type Blobs = { before?: string; now?: string };

/** Record that a local file, or its deletion, did not go out, so the next push looks at it again. */
function markUnsent(
  files: Manifest['files'],
  src: string,
  old: ManifestEntry | undefined,
  { before, now }: Blobs,
): void {
  if (now !== before) files[src] = { size: -1, mtime: 0, hash: '', blob: now };
  else if (old === undefined) delete files[src];
  else files[src] = old;
}

/** Record a file push copied to `sent`, unless Drop put another version back there. */
function markSent(
  files: Manifest['files'],
  src: string,
  sent: string,
  old: ManifestEntry | undefined,
  blobs: Blobs,
  root: string,
): void {
  // The copy also differs when lines came in after push looked. Those only get another look.
  if (isCopy(src, sent, files[src], root)) files[src] = { ...files[src], blob: blobs.now };
  else markUnsent(files, src, old, blobs);
}

/** Bring the entries of one project in line with the commit that was pushed. */
function settleProject(
  next: Manifest,
  project: ProjectPush,
  { repo, record, sessions }: Theirs,
  now: ReadonlyMap<string, string>,
  loose: ReadonlyMap<string, string>,
  rewrites: Rewrites,
): void {
  const { localDir, repoDst, logical, judged } = project;
  /** The repo path of a file, as HEAD spells it on a disk that ignores case. */
  const pathOf = (rel: string): string => {
    const path = `shared/projects/${logical}/${rel.split(sep).join('/')}`;
    const other = now.has(path) ? undefined : loose.get(looseKey(path));
    return other !== undefined && isOneFile(join(repo, path), join(repo, other)) ? other : path;
  };
  const blobsOf = (rel: string): Blobs => ({
    before: sessions.get(pathOf(rel)),
    now: now.get(pathOf(rel)),
  });
  // Remembered until a pull brings them back, so deleting them again goes out.
  for (const rel of project.gone.filter((r) => now.has(pathOf(r)))) {
    const src = join(localDir, rel);
    markUnsent(next.files, src, record[src], blobsOf(rel));
  }
  const looked = new Set(project.rels);
  for (const src of Object.keys(next.files).filter((abs) => abs.startsWith(`${localDir}${sep}`))) {
    const rel = relative(localDir, src);
    const path = pathOf(rel);
    const entry = next.files[src];
    const [sent, blob] = [join(repoDst, rel), now.get(path)];
    const wasSent = looked.has(rel) && !judged.keep.has(rel);
    if (
      blob === undefined &&
      (wasSent || sessions.has(path)) &&
      isNoFile(sent) &&
      entry.size <= MAX_SESSION_FILE_BYTES
    ) {
      // Dropped, also when it was redacted before, so the next push has to look at it again.
      delete next.files[src];
      continue;
    }
    const oldBlob = looked.has(rel) ? judged.keep.get(rel) : (entry.blob ?? '');
    if (
      oldBlob !== undefined &&
      isOnlyRedacted(rewrites, src, { size: entry.size, mtimeMs: entry.mtime }) &&
      !isStillSynced(sent, blob, entry)
    ) {
      // Still an old copy, only without the secret.
      const { size, mtimeMs } = statSync(src);
      next.files[src] = { size, mtime: mtimeMs, hash: '', blob: blobsHere(repo, [src]).get(src) };
    } else if (judged.keep.has(rel)) {
      next.files[src] = { ...entry, blob: oldBlob ?? record[src]?.blob };
    } else if (blob !== undefined && wasSent) {
      markSent(next.files, src, sent, record[src], blobsOf(rel), localDir);
    }
  }
}

/**
 * Correct the manifest a push is about to save. Call it once the push reached the remote.
 *
 * @param next - The new manifest, changed in place. It describes the local files before the push.
 * @param rewrites - What Redact rewrote during this push.
 */
export function settleManifest(
  next: Manifest,
  projects: ProjectPush[],
  theirs: Theirs,
  rewrites: Rewrites,
): void {
  const now = blobsAt(theirs.repo, 'HEAD');
  const loose = new Map([...now.keys()].map((path) => [looseKey(path), path]));
  for (const project of projects) settleProject(next, project, theirs, now, loose, rewrites);
  markSynced(theirs.repo, 'HEAD');
}
