/** Scans the commits of the sync repo that a push sends along although it did not make them. */

import { errorText } from '../../core/error-text.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { gitCaptureRaw, NomadFatal } from '../../core/utils.ts';
import { unsentCommits } from '../../sync/synced-history.ts';
import { emptyRemote, gitLine, upstreamRef } from '../../sync/synced-state.ts';
import { textsInGit, withoutAllowed } from './allow-entries.ts';
import { transformedPaths } from './gitleaks.filtered.ts';
import { ScanTimeout } from './gitleaks.run.ts';
import { type Finding, scanFile, scanWith } from './gitleaks.scan.ts';

/** How many places the message names. */
const MAX_PLACES = 10;

/** Options that keep the settings of the sync repo from changing what gitleaks reads. */
const LOG = '--root --pretty=medium --no-abbrev-commit --date=default --no-decorate --no-notes';

/** What `previewPushLeaks` scans itself on every system. */
const IN_PREVIEW = /^shared\/(?:projects|extras|skills)\//;

/** The commits after `sent`, each with the number of its parents. */
function commitsAfter(repo: string, sent: string): Map<string, number> {
  const rows = gitCaptureRaw(['rev-list', '--parents', `${sent}..HEAD`], repo).split('\n');
  return new Map(
    rows
      .filter((row) => row !== '')
      .map((row) => row.split(' '))
      .map(([commit, ...parents]) => [commit, parents.length]),
  );
}

/** Stop on a file that git stores converted, as with Git LFS: its history does not show the text. */
function assertReadable(repo: string, range: string): void {
  const args = ['log', '-m', '--root', '--format=', '--name-only', '--no-renames', '-z', range];
  const paths = gitCaptureRaw(args, repo).split('\0');
  const files = [...new Set(paths.map((path) => path.replace(/^\n/, '')))].filter((p) => p !== '');
  const [first] = transformedPaths(
    repo,
    files.map((path) => Buffer.from(path)),
  );
  if (first !== undefined) {
    throw new NomadFatal(`git stores ${escapeUnsafe(first)} converted, so its text is not there`);
  }
}

/**
 * Findings in the files of `commits`, each commit on its own: a later one can take a secret out of
 * a file, but not out of the history. Allowed findings are left out.
 */
function scanFiles(repo: string, commits: Map<string, number>, sent: string): Finding[] | null {
  const range = `${sent}..HEAD`;
  // Without it git shows nothing for a merge, also not what was added there. With it, once per parent.
  const merges = [...commits.values()].some((parents) => parents > 1)
    ? '--diff-merges=separate '
    : '';
  const log = `${merges}${LOG} --no-show-signature --no-ext-diff ${range}`;
  const found = scanWith(repo, ['detect', `--log-opts=${log}`], true);
  if (found === null) return null;
  const times = new Map<string, Finding[]>();
  for (const f of found) {
    // Without the column, which gitleaks can give differently for each parent.
    const key = [f.Commit, f.File, f.RuleID, f.StartLine].join('\0');
    times.set(key, [...(times.get(key) ?? []), f]);
  }
  const added: Finding[] = [];
  for (const same of times.values()) {
    const parents = commits.get(String(same[0].Commit));
    // gitleaks could not read which commit it is in, so nothing here can be relied on.
    if (parents === undefined) return null;
    // New in a merge is only what no parent has. The rest is synced, or found in its own commit.
    if (same.length < parents) continue;
    const [f] = same;
    added.push({ ...f, Fingerprint: `${f.File}:${f.RuleID}:${f.StartLine}` });
  }
  const synced = textsInGit(repo, sent);
  return [...commits.keys()].flatMap((commit) => {
    const own = added.filter((f) => f.Commit === commit);
    return withoutAllowed(own, repo, textsInGit(repo, commit), synced);
  });
}

/** Places of the findings in the commit messages of `range`, or `null` when the scan failed. */
function scanMessages(repo: string, range: string): string[] | null {
  // All in one scan, so that many commits do not take many times the time limit.
  const args = ['log', '--no-show-signature', '--encoding=UTF-8', '--format=%x00%H%n%B', range];
  const lines = gitCaptureRaw(args, repo)
    .split('\0')
    .slice(1)
    .flatMap((text) => {
      const [commit, ...message] = text.split('\n');
      return message.map((line, i) => ({ line, at: `${commit.slice(0, 8)}, line ${i + 1}` }));
    });
  const content = lines.map(({ line }) => line).join('\n');
  const found = scanFile('commit-message', { content, redact: true });
  if (found === null) return null;
  return found.map(
    (f) => `  the message of commit ${lines[f.StartLine - 1].at}  ${escapeUnsafe(f.RuleID)}`,
  );
}

/** For commits of nomad itself, which a push takes back by itself. */
const OWN_NEXT = 'nomad made these commits, so the push takes them back and keeps their files.';

/**
 * What to tell the user about the secrets at `places`.
 *
 * @param next - How the commits are undone.
 */
function describe(places: string[], next: string): string {
  const more = places.length - MAX_PLACES;
  const rows = [...places.slice(0, MAX_PLACES), ...(more > 0 ? [`  and ${more} more`] : [])];
  return (
    `the sync repo has commits that were not sent yet, and gitleaks detected secrets in them:\n${rows.join('\n')}\n` +
    `A push would send these commits too, so nothing was sent. ${next}\n` +
    'Then run `nomad push` again. It scans the files, and says what you can do about a secret in them. Replace a real secret with a new one at its provider'
  );
}

/** How to undo the commits after `sent`. Not `@{u}`, which can have moved on by then. */
const undo = (repo: string, sent: string): string =>
  `To undo them and keep their files, run:${gitLine(repo)} reset --soft ${sent.slice(0, 12)}`;

/**
 * Why the commits that were not sent yet must not go out, or `null` when they can. Fails closed: a
 * scan that did not work is a reason too.
 *
 * @param repo - Sync repo root, after the rebase, so that its upstream is current.
 * @param isOwn - For the preview of a push that takes these commits back: only what the preview does
 *   not scan itself.
 */
export function unsentLeak(repo: string, isOwn = false): string | null {
  let sent: string | undefined;
  try {
    // `prepareFirstPush` takes care of commits that are there before the first push.
    if (emptyRemote(repo) !== undefined) return null;
    sent = gitCaptureRaw(['merge-base', '@{u}', 'HEAD'], repo).trim();
    const commits = commitsAfter(repo, sent);
    if (commits.size === 0) return null;
    if (!isOwn) assertReadable(repo, `${sent}..HEAD`);
    const files = scanFiles(repo, commits, sent)?.filter((f) => !isOwn || !IN_PREVIEW.test(f.File));
    // The take-back drops the messages.
    const messages = isOwn ? [] : scanMessages(repo, `${sent}..HEAD`);
    if (files === undefined || messages === null) throw new NomadFatal('gitleaks failed');
    const places = files.map((f) => {
      const commit = String(f.Commit).slice(0, 8);
      return `  ${escapeUnsafe(f.File)}:${f.StartLine}  ${escapeUnsafe(f.RuleID)}  (commit ${commit})`;
    });
    places.push(...messages);
    if (places.length === 0) return null;
    return describe(places, isOwn ? OWN_NEXT : undo(repo, sent));
  } catch (err) {
    if (err instanceof ScanTimeout) return err.message;
    const why = `nomad could not scan the commits in the sync repo that were not sent yet: ${escapeUnsafe(errorText(err))}. Nothing was sent.`;
    return sent === undefined ? why : `${why} ${undo(repo, sent)}\nThen run \`nomad push\` again`;
  }
}

/**
 * As {@link unsentLeak}, for a preview. The real push takes its own commits back when they have a
 * secret (`takeBackUnsent`), and then scans their files.
 */
export const previewUnsentLeak = (repo: string): string | null =>
  unsentLeak(repo, upstreamRef(repo) !== undefined && unsentCommits(repo).isOwn);
