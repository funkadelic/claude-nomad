/**
 * Multi-line help block printed on the `default:` arm of the dispatcher
 * (bare `nomad` and any unknown subcommand). Per-subcommand `usage:` lines
 * stay terse and live inside their own `case` arms; this block exists so a
 * cold invocation of `nomad` is self-describing without forcing the user
 * into the README. Channel is stderr, exit code is 1.
 */

import pkg from '../../package.json' with { type: 'json' };

/**
 * Column (0-indexed) at which every command and flag description starts. Sized
 * to clear the longest label (`--resume-cmd <id>`, which ends at column 24)
 * with a two-space gutter. A single constant is what keeps every row aligned;
 * padding lines by hand is how a description drifts out of column.
 */
const DESC_COL = 26;

/**
 * Render a `label` + `desc` help row, padding the label out to DESC_COL so the
 * description lands in the shared column. `padEnd` is a no-op when a label is
 * already at or past the column, so no row can throw or fall out of alignment.
 */
const row = (label: string, desc: string): string => label.padEnd(DESC_COL) + desc;

/**
 * Indent a continuation line (wrapped description text with no label of its
 * own) to DESC_COL so it sits directly under the description column.
 */
const cont = (text: string): string => ' '.repeat(DESC_COL) + text;

export const DEFAULT_HELP = [
  `claude-nomad v${pkg.version}`,
  '',
  'usage: nomad <command> [flags]',
  '',
  'Commands:',
  row('  pull', 'Sync ~/.claude/ from the shared repo (settings, symlinks, sessions).'),
  row('       --dry-run', 'Update the sync repo, then preview the rest without writing it.'),
  cont('The update can replace a private file that has the same name as a'),
  cont('synced one, after saving a copy.'),
  row('       --force-remote', 'Recover from a wedged repo (stuck mid-rebase or mid-merge):'),
  cont('save files with uncommitted changes to the backup folder, abort the'),
  cont('in-progress rebase/merge, park stranded commits on'),
  cont('nomad/stranded-<ts>, reset to origin/main, and re-pull. Refuses'),
  cont('if stranded or dirty tracked changes touch synced config (shared/,'),
  cont('hosts/, path-map.json). Cannot combine with --dry-run. On a clean'),
  cont('repo, reports nothing to recover and pulls normally.'),
  row('       --take-synced', 'For a machine you have not synced for a long time: replace every'),
  cont('.planning file and project CLAUDE.md that differs with the synced'),
  cont('version, also ones you edited, after saving a copy of yours. Files that'),
  cont('are only here stay, and private files are not replaced because of it.'),
  cont('With --dry-run, only names the files.'),
  '',
  row('  push', 'Rebase, run safety checks (gitleaks, gitlinks, allow-list), commit, push.'),
  row('       --dry-run', 'Run pre-checks (rebase, gitleaks probe, gitlink scan) and preview'),
  cont('remap, without staging or pushing.'),
  row('       --full-scan', 'Ignore the per-host push manifest and rescan all transcripts.'),
  cont('On a successful non-dry-run push, rewrite the manifest from that full'),
  cont('rescan. Use after a gitleaks upgrade or when in doubt. Composes freely'),
  cont('with --dry-run and all resolution modes.'),
  row('       --redact-all', 'Redact all findings non-interactively (backup, no prompt); no TTY'),
  cont('required. Does not auto-Allow. Mutually exclusive with --allow*.'),
  cont('Cannot combine with --dry-run.'),
  row(
    '       --allow <rule>',
    'Allow (append .gitleaksignore fingerprint for) findings matching a gitleaks',
  ),
  cont('rule id, then re-scan; proceeds only when no finding survives. No TTY'),
  cont('required. Never skips the scan. Mutually exclusive with --redact-all/--allow-all.'),
  cont('Cannot combine with --dry-run.'),
  row(
    '       --allow-all',
    'Allow every current finding non-interactively, then re-scan; proceeds only',
  ),
  cont('when no finding survives. No TTY required. Never skips the scan.'),
  cont('Mutually exclusive with --redact-all/--allow. Cannot combine with --dry-run.'),
  '',
  row('  sync', 'Pull (retain-merge), then push, under one lock. One-shot; hides ordering.'),
  cont('While a push of nomad waits that could not go out, pushes that first.'),
  cont('Compact by default: prints only the Sync summary.'),
  row('       --dry-run', 'Update the sync repo, then show the pull preview and the push preview.'),
  cont('While such a push waits, shows only the preview of that one.'),
  cont('Fails fast on a pull-half error; a wedged repo hints at nomad pull --force-remote'),
  cont('(sync itself takes no --force-remote). Mid-push leak recovery behaves exactly'),
  cont('like nomad push.'),
  row(
    '       --verbose, --all, -v',
    'Show the full merged tree; default output is the Sync summary only.',
  ),
  '',
  row('  diff', 'Offline preview of what `pull` would change against local repo state.'),
  cont('No git pull, no lock acquired.'),
  '',
  row(
    '  init',
    'Create a private GitHub repo via gh (if none exists), scaffold shared/, hosts/, path-map.',
  ),
  row('       --snapshot', 'Seed shared/ from the current ~/.claude/. Without this flag, init'),
  cont('offers the same seed interactively when it detects existing config.'),
  row('       --keep-actions', 'Skip auto-disabling GitHub Actions on the private repo.'),
  row(
    '       --repo <name>',
    'Name for the new GitHub repo (default: claude-nomad-config). No-op when origin exists.',
  ),
  row(
    '       --remote <url>',
    'Use your own empty, private repo on any Git host instead of GitHub (no gh needed).',
  ),
  cont('Cannot be combined with --repo.'),
  '',
  row('  doctor', 'Read-only health check (symlinks, host file, path-map,'),
  cont('gitleaks, gitlinks). Compact by default: shows problems plus a verdict.'),
  row('       --verbose, --all, -v', 'Show the full per-check tree, including passing checks.'),
  row('       --check-shared', 'Preflight gitleaks scan of the session transcripts a'),
  cont('`nomad push` would stage (a temp copy, never the live dir).'),
  row('       --check-schema', 'Flag settings.json keys absent from both the live Claude'),
  cont('Code settings schema and settings docs (needs network; degrades offline).'),
  row('       --check-remote', 'Verify origin/main has shared/ and a valid path-map.json'),
  cont('(reads locally-cached remote ref; skips with a warning if unavailable).'),
  row('       --resume-cmd <id>', 'Print `cd <abspath> && claude --resume <id>` for a session id'),
  cont('from ~/.claude/projects/.'),
  '',
  row(
    '  drop-session <id>',
    'Unstage shared/projects/<logical>/<id>.jsonl from the staged tree (local ~/.claude/projects is never touched).',
  ),
  '',
  row(
    '  adopt <name>',
    'Move a pre-existing ~/.claude/<name> dir into shared/<name>, recreate the',
  ),
  cont('symlink, and stage for push. <name> must be in SHARED_LINKS or sharedDirs.'),
  row('       --dry-run', 'Preview backup, move, and git-add without writing.'),
  '',
  row('  eject', 'Materialize every managed ~/.claude/ symlink into a real copy so the'),
  cont('setup keeps working after deleting the sync repo. Prints a'),
  cont('manual-remainder checklist (uninstall CLI, drop env vars, optional deletes).'),
  row('       --dry-run', 'List what would be materialized without writing anything.'),
  '',
  row(
    '  capture-settings',
    'Promote local-only settings.json keys into the shared repo so they survive',
  ),
  cont('the next pull. Backs up the destination, writes atomically, then regenerates'),
  cont('settings.json so local matches. Idempotent when no local-only keys remain.'),
  cont('Also saves a hook added under an event the repo already has.'),
  cont('Also saves an entry added inside an object setting the repo already has.'),
  cont('Prompts for confirmation before writing (shows the destination and keys).'),
  row('       --host', 'Write into hosts/<HOST>.json (host-specific values) instead of'),
  cont('shared/settings.base.json (default; normalizes absolute node launcher paths).'),
  row(
    '       --dry-run',
    'Show the destination and keys that would be written without changing anything.',
  ),
  row('       --yes, -y', 'Skip the confirmation prompt (required in a non-interactive shell).'),
  '',
  row(
    '  redact <session-id>',
    'Rewrite the secret span in the local source transcript for a session,',
  ),
  cont('backed up to ~/.cache/claude-nomad/backup/. Safe to re-run.'),
  row('       --rule <id>', 'Limit redaction to one gitleaks rule id.'),
  row('       --dry-run', 'Show what would change without writing.'),
  '',
  row(
    '  allow <fingerprint>...',
    'After a push that stopped, record a gitleaks false positive: append one or',
  ),
  cont('more fingerprints to REPO_HOME/.gitleaksignore without the interactive menu.'),
  cont('Covers only the text that push scanned; a changed line is asked about again.'),
  cont('Idempotent: a fingerprint already present is silently skipped.'),
  '',
  row('  update', 'Update the claude-nomad CLI to the latest npm release.'),
  '',
  row('  clean', 'Prune old backup snapshots under ~/.cache/claude-nomad/backup/.'),
  row('       --backups', 'Required: confirm backup pruning is the intended target.'),
  row('       --dry-run', 'List the snapshots that would be removed without deleting.'),
  row('       --older-than <dur>', 'Delete snapshots older than a duration (e.g. 14d, 24h, 30m).'),
  cont('Default when no retention flag is given: 14d. A snapshot holding'),
  cont('nothing is removed in every mode, whatever its age, and never'),
  cont('uses up one of the --keep slots.'),
  row('       --keep <N>', 'Keep the N most-recent snapshots, delete the rest. Mutually'),
  cont('exclusive with --older-than.'),
  '',
  row('  --version', 'Print the installed CLI version as bare semver to stdout; exits 0.'),
  '',
  'You edit the sync repo (~/claude-nomad/); nomad regenerates ~/.claude/ on every',
  'pull. Run `nomad doctor` to validate your setup. Edit shared/ or hosts/<HOST>.json',
  'in the repo, never ~/.claude/settings.json directly (it is regenerated on',
  'every pull).',
].join('\n');
