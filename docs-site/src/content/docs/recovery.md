---
title: Recovery flows
description: Pruning backups, dropping sessions, redacting secrets, and managing the gitleaks allowlist.
---

## Table of contents

- [Pruning old backups](#pruning-old-backups)
- [nomad drop-session](#nomad-drop-session)
- [nomad redact](#nomad-redact)
- [Recovery flow: gitleaks FATAL on a session JSONL](#recovery-flow-gitleaks-fatal-on-a-session-jsonl)
- [Recovery flow: push-time interactive menu](#recovery-flow-push-time-interactive-menu)
- [Recovery flow: a secret in a memory note](#recovery-flow-a-secret-in-a-memory-note)
- [Recovery flow: a secret in a synced skill](#recovery-flow-a-secret-in-a-synced-skill)
- [Recovery flow: an unpushed commit holds a file over 100 MiB](#recovery-flow-an-unpushed-commit-holds-a-file-over-100-mib)
- [.gitleaks.toml allowlist policy](#gitleakstoml-allowlist-policy)

## Pruning old backups

Every `nomad pull` and `nomad push` copies any file it is about to overwrite into a timestamped
snapshot under `~/.cache/claude-nomad/backup/<ts>/`. That is what makes an unexpected overwrite
recoverable, but the snapshots are never deleted automatically, so over many
syncs the folder slowly grows. It lives in your local cache and is never synced to the shared
repo, so cleaning it up is purely local disk housekeeping.

`nomad clean --backups` prunes those snapshots. **Always run it with `--dry-run` first** so you
can see exactly which snapshots it would delete before anything is removed:

```bash
$ nomad clean --backups --dry-run   # list what would be deleted, remove nothing
$ nomad clean --backups             # delete snapshots older than 14 days (the default)
```

You choose what counts as "old" in one of two ways (you cannot use both at once):

- `--older-than <duration>` deletes snapshots older than that duration. A duration is a number
  plus a unit: `d` for days, `h` for hours, `m` for minutes (for example `7d`, `24h`, `30m`).
  With no retention flag at all, the default is `--older-than 14d`.
- `--keep <N>` keeps the `N` most recent snapshots and deletes the rest, regardless of age.

A snapshot that holds nothing at all is removed in either mode, whatever its age, and it does not
use up one of the `--keep` slots. Most syncs do save something, so an empty one is unusual: it
means either the sync stopped before it had anything to save, or it was your first sync on this
machine. A sync now clears its own folder in those cases, so any empty ones you still have are
leftovers from earlier versions. There is nothing in one to recover either way.

`nomad clean` only ever touches the timestamped snapshot directories directly inside the backup
folder; it never follows symlinks out of it and never removes the backup folder itself. `nomad
doctor` shows a warning when the backup folder grows past roughly 20 snapshots or 200 MB, nudging
you to run `nomad clean --backups`. That warning is informational only and never changes the doctor
exit code.

## nomad drop-session

Surgically unstages every `shared/projects/*/<id>.jsonl` plus the sibling
`shared/projects/*/<id>/` subagent directory (whose nested transcripts are keyed by the same
session id) from the staged tree of `~/claude-nomad/`. The local
`~/.claude/projects/<encoded>/<id>.jsonl` and the local `<id>/` tree are never touched.

```bash
$ nomad drop-session <id>
```

Single positional id (the session filename minus `.jsonl`). Anything else (missing id, leading
dash, extra arg) exits 2 with a `usage:` line.

For each match in the staged tree, `cmdDropSession` (in `src/commands/drop-session/drop-session.ts`) classifies
the entry as tracked-in-HEAD vs newly staged and unstages it via
`git restore --staged --worktree --` or `git rm --cached -f --` respectively. The `<id>/`
subagent directory is expanded into its staged entries via `git ls-files -z` so every nested
transcript flows through the same per-entry classification; a session that has only a subagent
directory (no flat `<id>.jsonl`) is still droppable. Idempotent: a second run on the same id sees
no matching staged entries and exits 0.

Exit codes:

- `0` on any drop, including an idempotent re-run.
- `1` with `✗ no staged session matches <id>` on stderr when neither a
  `shared/projects/*/<id>.jsonl` nor a `shared/projects/*/<id>/` directory with staged entries
  matches.

What it does NOT do: touch the local `~/.claude/projects/<encoded>/<id>.jsonl` file or the local
`<id>/` subagent tree. The local copies are preserved for `claude --resume`, grep recovery, or
whatever the user wants. If the underlying secret is real, scrubbing or removing the local files
is REQUIRED for durability, not optional housekeeping: `remapPush` (in `src/sync/remap.ts`)
re-mirrors the local content into the staged tree on the next push, so a drop without a local
scrub re-stages the same secret.

A successful drop prints this reminder inline, pointing at the live transcript that still needs
scrubbing (the exact path when `path-map.json` maps the project to the current host, a generic
`~/.claude/projects/<encoded>/<id>.jsonl` template otherwise). This is why a
`nomad doctor --check-shared` run still reports the session after a drop: that scan reads the live
`~/.claude/projects/` source, not the staged tree, so it keeps flagging the secret until the local
transcript is scrubbed.

If the session was already shipped by an earlier push, `nomad drop-session` also prints a warning
that un-staging it locally does not remove the secret from commits already on the remote. Full
remediation in that case means rotating the credential and rewriting history (for example with
`git filter-repo`) then force-pushing, coordinating with anyone else who has cloned the repo. The
check is best-effort: it looks at the upstream tracking ref, so it only fires once that session is
in pushed history.

## nomad redact

Rewrites the secret span in the local source transcripts for a session in place, replacing each
flagged secret value with `[REDACTED:<rule>]`. If gitleaks does not report the value on its own, the
reported value is not found in the flagged text, or it appears there more than once, the whole
flagged text is replaced. That can also remove the key name and quotes around it and leave the line
as invalid JSON (the backup below lets you restore the file). This covers the whole session subtree:
the main transcript at `~/.claude/projects/<encoded>/<session-id>.jsonl` and every nested file under
`~/.claude/projects/<encoded>/<session-id>/` (subagent transcripts, tool results), so a secret that
lives only in a subagent transcript is redacted too. Before rewriting, the original files are backed
up to `~/.cache/claude-nomad/backup/<timestamp>/`.

```bash
$ nomad redact <session-id>
$ nomad redact <session-id> --rule github-pat   # one rule only
$ nomad redact <session-id> --dry-run           # preview without writing
```

What it does: rewrites the LOCAL source transcript (not just the staged copy). This is the durable
fix for a gitleaks finding: `nomad drop-session` only removes the staged copy, but `remapPush`
re-copies from local on the next push, so the secret resurfaces. Redacting the local source means
future pushes carry clean content.

What it does NOT do: rotate credentials. Always rotate the secret at its provider first. It also
does not rewrite commits already on the remote: if the session was published by an earlier push,
`nomad redact` prints a warning that rewriting the local copy does not scrub pushed history, which
still needs a history rewrite plus force-push after you rotate.

Safety checks:

- A session is treated as potentially active (Claude Code may still be writing to it) when any
  file in its subtree (main transcript or any nested subagent file) was modified within the last
  5 minutes. `nomad redact` refuses to touch it and suggests `nomad drop-session` or waiting for
  the session to end.
- Before every rewrite, a backup is written to `~/.cache/claude-nomad/backup/<timestamp>/`, so
  the original content is recoverable.
- If a finding's flagged text cannot be located verbatim in the file (for example the scanner
  reported a truncated or normalized span), the file is left unchanged and a `no redaction applied`
  warning is printed instead of a silent success. This differs from a missing secret value, which
  falls back to replacing the whole flagged text as described above. Inspect it by hand; the push re-scan still blocks
  a real leak.
- If any file in the session cannot be scanned (git or gitleaks is missing, or the scan errors),
  nothing is rewritten and `nomad redact` exits with an error, since an unscanned file may still
  hold a secret.
- Values you already allowed in `.gitleaksignore` are left alone, since the push scan skips them
  too. To scrub one after all, delete its line from `.gitleaksignore` and run `nomad redact` again.
- `--dry-run` prints the planned redactions and writes nothing.

This command is safe to re-run: if the span was already redacted (the replacement token is already
present), the content is unchanged.

## Recovery flow: gitleaks FATAL on a session JSONL

`nomad push` runs `gitleaks protect --staged` before commit. To catch the same findings before
you push (and without mutating anything), two read-only options are available:
`nomad doctor --check-shared` scans the session transcripts a push would publish;
`nomad push --dry-run` runs the same scan AND also covers opted-in extras (`.planning`,
`CLAUDE.md`, `.claude`), which `--check-shared` does not. Both stage content into a throwaway temp
copy and
never write to the sync repo. A leak-scan finding is the contrast to an early, pre-tree fatal:
because the scan runs after the tree is built, the push aborts but the grouped tree still renders
in full, with a `✗ gitleaks detected secrets in N session transcript(s)` row in its `Leak scan`
section, and then the full recovery block prints below it, naming every affected session id and
the recovery command:

```text
✗ gitleaks detected secrets in 1 session transcript(s).

Session <sid-aaaa>:
  generic-api-key (14), aws-access-token (1)
  Recover with: nomad drop-session <sid-aaaa>

After recovery, re-run nomad push.
```

Changed files that use a git clean filter (Git LFS or git-crypt, for example) are scanned as they
are on disk, so the scan can flag content that the repo stores encrypted or as an LFS pointer. A
filtered file this push does not change is not scanned again.

When a leak appears only in non-session paths (a subagent transcript under
`shared/projects/<logical>/<id>/subagents/`, or an opted-in extra such as `.planning` or
`CLAUDE.md`), the row reads `✗ gitleaks detected secrets in N location(s)` instead, and the recovery
block lists each location with its own hint: a `nomad drop-session <id>` / `nomad redact <id>` line
for a subagent transcript (the session id is recovered from the path), or a manual-review line for
an extra you must edit at its source.

Two branches from here:

1. **Real secret.** Rotate the credential at its provider first (revoke in dashboard, issue
   replacement) before touching anything else. Running `nomad drop-session <sid-aaaa>` clears the
   contaminated copy from the current staged tree, but that alone is NOT durable: `remapPush` (in
   `src/sync/remap.ts`) does a full rm-and-copy mirror of your LOCAL transcripts into
   `shared/projects/` on every push, so the next `nomad push` re-copies the un-scrubbed local
   file forward and re-stages the same secret. The durable fix is to rotate AND scrub the local
   transcript. The easiest way is `nomad redact <sid-aaaa>` (see above), which rewrites the secret
   span in place with a backup. Alternatively, remove the local transcript at
   `~/.claude/projects/<encoded>/<sid-aaaa>.jsonl` (plus the sibling `<sid-aaaa>/` subagent
   directory, if present). Do not leave the local file un-scrubbed and expect the staged-tree drop
   to hold.

2. **False positive.** Add an allowlist regex to `.gitleaks.toml` at the repo root that matches
   the noise pattern but not real-secret formats, commit it, then re-run `nomad push`. The new
   allowlist propagates to other hosts when they run `nomad update` (CLI upgrade) or when you push
   the updated file to your data repo.

`nomad drop-session` only acts on the staged tree of `~/claude-nomad/`. Active Claude Code
sessions writing to the local file are not disturbed.

## Recovery flow: push-time interactive menu

When `nomad push` detects a secret and the process is running on an interactive TTY, it presents a
menu instead of aborting immediately, with one prompt per distinct secret rather than one per
finding: several occurrences of the same value on one line ask a single question, and Allow writes
at most one `.gitleaksignore` entry for them, or none at all if another secret sharing that entry
was left unresolved (see below). Two findings are only ever merged when they share
both a gitleaks fingerprint and the same resolved value, so two different secrets that happen to
sit on the same line still get their own prompts. Each prompt shows a `file:` / `value:` / `near:`
block: `file:` names the location, `value:` describes the secret's shape (a short head/tail
fragment plus its character count, character class, and entropy) without ever printing it in full,
and `near:` shows the label text immediately preceding it. Any other finding on that same line is
blanked out of `near:` by position, so triaging one secret never displays another. Text that
gitleaks did not report as a secret can still appear on that line. The scan uses `--redact`, so the
raw secret value is never printed.

```text
Finding 3/3: generic-api-key           2 occurrences, 1 ignore entry
  file:  shared/projects/my-proj/abc123.jsonl:42
  value: 5857...a4d6       40 chars, hex, entropy 3.62
  near:  create-github-app-token  v3 ->
  [R]edact  [A]llow  [D]rop session  [S]kip (default)
>
```

The `(session: <id>)` suffix on the `file:` line appears only when the session id is not already
the file's own name: a flat `<id>.jsonl` transcript omits it as redundant, while a nested subagent
file (whose name differs from its session id) shows it.

A `warn:` line appears when another distinct secret shares the same ignore fingerprint. Because a
fingerprint is `file:rule:line` with no column, an Allow covers every finding on that line for that
rule, including secrets shown under a separate prompt. The warning names how many:

```text
  warn:  Allow also suppresses 1 other distinct secret on this line
```

The Allow itself is held back until every secret sharing that fingerprint has been resolved, which
means allowed in its own right, redacted successfully, or dropped from the push. If one of them was
set to Redact and the redaction did not apply (an active session, or a span that could not be
located verbatim), no `.gitleaksignore` entry is written and the push stays blocked, rather than the
entry silently suppressing a secret that is still present. A dropped session likewise needs no
entry, since its content never reaches the push.

What the actions do:

- **Redact** rewrites the secret span in the LOCAL source transcript in place (same flow as
  `nomad redact`), backs up first, then re-copies the file to the staged tree. Refuses if the
  session was modified in the last 5 minutes (potential active session), or if any file in the
  session cannot be scanned: choose Drop or Skip instead. Redact also handles a non-session finding, a
  project-level `memory/*.md` note or a user skill file under `shared/skills/<name>/`, rewriting
  that local file in place the same way (the 5-minute active-session guard does not apply to those).
- **Allow** appends the finding's fingerprint to `.gitleaksignore` at the repo root, but only once
  the gate described above passes. Use this for confirmed false positives. The fingerprint format (`file:rule:line`) is tied to the current
  line, so if the content moves gitleaks re-prompts rather than silently suppressing a new hit.
  The embedded path also uses the scanning host's separators, so an entry recorded on native Windows
  (backslashes) does not suppress the same finding scanned from macOS, Linux, or WSL2, and vice
  versa; allow it again from the other host when that happens.
- **Drop session** excludes this session from the current push by unstaging it from the repo's git
  index (same as `nomad drop-session <id>`). The local `~/.claude/projects/.../` transcript is
  kept intact and any running Claude session is not stopped. Not durable: the next push re-copies
  from local unless you also redact or remove the local transcript. `[D]rop` is offered only for
  session findings; a finding with no session to drop (a project `memory/*.md` note or a user
  skill under `shared/skills/`) shows a reduced `[R]edact  [A]llow  [S]kip` menu with no Drop
  option, so choose Redact or Skip for those.
- **Skip** (default on bare Enter) leaves the finding unresolved for now.

After you respond to every finding, the menu applies your choices. If any finding was Skipped, the
push aborts with the session-aware FATAL (same exit as a non-interactive push with findings). If
all findings were resolved, the staged tree is updated and re-scanned. A clean re-scan proceeds to
commit and push. If new findings appear after the first round of actions, the menu loops on the
new set.

On a non-TTY (CI, piped input, or scripted `nomad push`), the menu never appears and the push
aborts with the existing session-aware FATAL unchanged.

**Batch redact without a TTY:** `nomad push --redact-all` redacts every finding
non-interactively (backup written first) without prompting and without requiring a TTY, session
transcripts and `memory/*.md` notes alike. It does not auto-Allow. After redaction the staged tree
is re-scanned; any surviving finding aborts with the FATAL. Use this in scripts or when every
finding is a real secret that should be scrubbed. For a single session, `nomad redact <session-id>`
gives you per-session control with `--rule` and `--dry-run` options.

**Non-interactive allowlist:** three paths let you record false positives and proceed without the
interactive menu, all without requiring a TTY:

- `nomad push --allow <rule>` appends the fingerprints of every finding whose gitleaks rule id
  matches `<rule>` to `<REPO_HOME>/.gitleaksignore`, re-stages, and re-scans. Proceeds only when
  no finding survives the re-scan. Use this when you know a specific rule is producing noise
  (for example `generic-api-key`) but want to keep other rules active. If no finding matches the
  rule, a notice is logged and the re-scan still runs.
- `nomad push --allow-all` appends the fingerprints of ALL current findings to
  `.gitleaksignore`, re-stages, and re-scans. Proceeds only when the re-scan is clean. Use this
  to clear a batch of known false positives in one shot.
- `nomad allow <fingerprint>...` records specific fingerprints in `.gitleaksignore` ahead of a
  push, without triggering a push cycle. The fingerprint is the `file:rule:line` string shown in
  the scan output.

All three write to the same `.gitleaksignore` file described in the
[.gitleaks.toml allowlist policy](#gitleakstoml-allowlist-policy) section. The allowlist never
skips the re-scan: the decision to proceed or abort is always the re-scan result. If the re-scan
still reports a leak, the push aborts AND the entries the `--allow*` run just wrote are rolled
back, so an aborted push leaves no allowlist lines behind. `--redact-all`, `--allow-all`, and
`--allow <rule>` are mutually exclusive with each other, and none of them can be combined with
`--dry-run` (a dry-run resolves nothing). See [Commands](/claude-nomad/commands/) for the full flag reference.

## Recovery flow: a secret in a memory note

Claude Code keeps project memory in `memory/*.md` files that sit alongside your session
transcripts, and `nomad push` copies them to the sync repo just like a transcript. If gitleaks
flags a secret in one, it appears as a finding with no session id (a memory note is not tied to a
session), so the session-only tools do not apply to it:

- `nomad drop-session` and `nomad redact <session-id>` both operate on a session subtree, so
  neither one touches a `memory/*.md` file. In the push-time menu, choosing Drop on a memory
  finding is refused with a note to use Redact or Skip instead.
- Redact is the fix. In the interactive menu, Redact rewrites the flagged span in the local
  `memory/*.md` file in place (with a backup first), the same way it does for a transcript, then
  re-copies the cleaned file to the staged tree. `nomad push --redact-all` scrubs memory findings
  the same way in one non-interactive pass.

As with any redaction, rotate the credential at its provider first, and remember that scrubbing the
local copy does not remove a secret that a previous push already sent to the remote. To catch a
memory secret that already slipped through, `nomad doctor --check-shared` runs a read-only advisory
over the `memory/*.md` files already committed to the sync repo and points you back at this Redact
step; it warns only (`⚠︎`) and never fails the doctor run.

## Recovery flow: a secret in a synced skill

Your own skills under `~/.claude/skills/` are copy-synced to the sync repo (only `gsd-`prefixed
skills and Claude Code's own `skills/synced/`, `skills/.trash/` and `skills/.staging/` folders are
excluded). Skill content is executable (`SKILL.md`, helper scripts in `references/` or `scripts/`,
dotfiles), so it is a plausible place for a pasted API key or token to end up. A gitleaks finding in
a skill file, like a memory note, has no session id, so it gets the same treatment:

- `nomad drop-session` and `nomad redact <session-id>` do not touch skill files. In the push-time
  menu, choosing Drop on a skill finding is refused with a note to use Redact or Skip instead.
- Redact is the fix. In the interactive menu, Redact rewrites the flagged span in the local
  `~/.claude/skills/<name>/...` file in place (with a backup first), then re-copies the cleaned
  file to the staged tree. `nomad push --redact-all` scrubs skill findings the same way in one
  non-interactive pass.

The same caveats apply: rotate the credential at its provider first, and scrubbing the local copy
does not remove a secret a previous push already sent to the remote. `nomad doctor --check-shared`
runs a read-only advisory over the `shared/skills/` files already committed to the sync repo and
points you back at this Redact step; it warns only (`⚠︎`) and never fails the doctor run.

## Recovery flow: an unpushed commit holds a file over 100 MiB

`nomad push` leaves session files over 100 MiB out of new commits. A commit made by an older nomad
version, or by hand, can still hold one. GitHub then rejects every push and says the file is over its
100 MB limit, even after the file itself is gone from the sync repo.

To recover, undo the commits that never reached GitHub and let nomad commit your changes again. Use
Git Bash on native Windows:

```bash
cd "${NOMAD_REPO:-$HOME/claude-nomad}" &&
  git branch before-reset &&
  nomad pull &&
  git reset --soft origin/main &&
  nomad push
```

- `git branch before-reset` keeps your old commits under another name, in case you need them.
- `nomad pull` gets what your other machines pushed. If it stops on a conflict, fix the named files,
  `git add` them, run `git rebase --continue`, then start again from `nomad pull`.
- `git reset --soft` undoes the unpushed commits and keeps every file as it is.
- `nomad push` makes one new commit from all those changes, without any oversized session file. That
  session stays on this machine under `~/.claude/projects/`.

If push stops, it names the files in the way:

- **Over 100 MiB and not a session from this machine:** remove or shrink the file as the message
  says, then push again.
- **Not a file nomad syncs**, such as a `README.md` you committed by hand: send just that file with
  `git commit -m "docs: update readme" -- README.md && git push`, then run `nomad push` again. A
  plain `git push` skips nomad's secret scan, so read the file first and make sure it holds no
  passwords or keys.

If nothing has ever been pushed to this repo, `origin/main` does not exist yet. Run `nomad push` on
its own first. If it stops because of commits that were never sent, replace the `nomad pull` and
`git reset` lines above with `git update-ref -d HEAD`, which undoes every local commit and also keeps
your files.

Once the push succeeds, delete the old commits with `git branch -D before-reset`.

## .gitleaks.toml allowlist policy

`gitleaks protect` runs against the staged tree on every `nomad push` and can flag
structurally distinguishable tool-output noise as `generic-api-key`. The repo-root
`.gitleaks.toml` pre-allows several such patterns so routine pushes are not blocked. Every
allowlist block uses `condition = "AND"` and is path-scoped, so a pattern can only suppress a
finding inside an allowed path, never a bare token in a source file or anywhere else in the repo.
The blocks fall into two scopes:

Transcript-only suppressions, scoped to synced session transcripts
(`shared/projects/<project>/.../*.jsonl`) and NOT to skill content:

- Sonar issue keys (`AY` prefix + 17-22 url-safe chars). This shape is context-free, so it is kept
  out of skill scope on purpose: a real `AY`-prefixed credential pasted into an executable skill
  file must still fire.
- The documented test-fixture GitHub PAT literal and its scrub placeholders, which accumulate in
  transcripts whenever a conversation touches the docs that quote them.
- Claude Code's beta-flag list (`oauth-<date>` followed by another dated flag such as
  `interleaved-thinking-2025-05-14`), recorded on every turn, which `generic-api-key` reads as a key
  name and a secret.

Structurally anchored suppressions, scoped to both synced transcripts and committed skill content
(`shared/skills/<name>/...`, any nesting depth). Each carries surrounding structure a bare
credential does not, so widening it to skills cannot mask a context-free secret token:

- gitleaks fingerprint format (`<path>.<ext>:<rule>:<line>` emitted by gitleaks's own reports).
- npm audit advisory hashes (anchored on the JSON shape `"id":"<40..64 hex>"`).
- Coverage-report line-keys (`key=<hex> <path>:<line>`).
- SonarCloud issue-listing output (`key: <id>` immediately followed by `rule: <lang>:S<n>`), the
  shape produced by dumping Sonar API results during a PR review.
- SSH public-key fingerprints in git signature-verification output (`with <keytype> key
  SHA256:<43-char base64>`, as printed by `git log --show-signature`). A fingerprint is a hash of
  a public key, not a credential.

The PAT-fixture entry matches exact documented literals, and the SonarCloud issue-listing and SSH
public-key fingerprint entries are additionally anchored on their surrounding output structure via
`regexTarget = "line"`, so none can allow a bare token even within their allowed paths. The file
extends the default gitleaks ruleset, so real high-entropy secrets like `ghp_*`, `sk_live_*`,
`xoxb-*`, and `AKIA*` still fire. The allowlist patterns are structurally distinguishable from
real-secret formats: a malformed credential cannot accidentally match an allowlist regex.

```toml
[extend]
useDefault = true

# Context-free AY token shape: transcripts only, deliberately NOT skills.
[[allowlists]]
description = "claude-nomad: Sonar issue-key token shape (AY-prefixed) in synced session transcripts only, NOT skills"
regexes = ['''\bAY[A-Za-z0-9_-]{17,22}\b''']
paths = ['''^shared/projects/[^/]+/.*\.jsonl$''']
condition = "AND"

# Structurally-anchored noise: transcripts AND skill content.
[[allowlists]]
description = "claude-nomad: structurally-anchored tool-output noise in synced session transcripts and skills"
regexes = [
    '''[\w./-]+\.[A-Za-z0-9]+:[\w-]+:\d+''',
    # ...see .gitleaks.toml at the repo root for the full list
]
paths = [
    '''^shared/projects/[^/]+/.*\.jsonl$''',
    '''^shared/skills/[^/]+/.*$''',
]
condition = "AND"
```

File location: `.gitleaks.toml` ships bundled with the CLI binary. At runtime both `probeGitleaks`
(in `src/commands/push/checks.ts`) and `runGitleaksScan` (in
`src/commands/push/gitleaks.ts`) try
`<REPO_HOME>/.gitleaks.toml` first and fall back to the package-bundled copy when the repo-level
file is absent. So when you have no repo-level copy the allowlist tracks the installed binary, and
running `nomad update` (to get the latest CLI) is enough to receive allowlist updates. If you do
place a `<REPO_HOME>/.gitleaks.toml`, it takes precedence and `nomad update` will not change it;
you maintain that file yourself.

### Customizing the allowlist with an overlay

What this means for you: if you only want to allow a couple of extra patterns of your own (say, an
internal tool that emits a structured token that keeps tripping the scan), you do not have to copy
the whole bundled allowlist into your sync repo and keep it in step by hand. Instead, drop a small
`<REPO_HOME>/.gitleaks.overlay.toml` containing only your extra `[[allowlists]]` tables (and
optionally `[[rules]]`). nomad layers your entries on top of the bundled allowlist at scan time,
so the shipped Sonar / gitleaks / npm-audit / coverage noise allows stay in effect, the gitleaks
default ruleset stays in effect, and your additions are appended to all of them.

Why this is better than a full `.gitleaks.toml`: a full repo-level `.gitleaks.toml` replaces the
bundled allowlist outright, so the shipped noise allows are lost and `nomad update` can no longer
refresh them (you own that file). The overlay is additive instead: it never drops the bundled
base, and because the base still ships with the CLI, `nomad update` keeps the base current while
your overlay rides on top.

How it works, briefly: on `nomad push`, when the overlay is present, nomad generates a throwaway
config that extends the bundled `.gitleaks.toml` (which itself extends the gitleaks default),
appends your overlay body, scans with that combined config, then deletes the throwaway file. The
merge is gitleaks' own `[extend]` append, so your allowlist entries add to the shipped and default
ones rather than replacing them. Redact uses the same combined config. Its re-scan checks one
local file at a time (a session transcript, memory file, or skill file under `~/.claude/`), but it
places that file at the same repo path push uses, such as
`shared/projects/<project>/<session>.jsonl` or `shared/skills/<name>/<file>`. So the re-scan sees
the same paths and the same allowlists as the push scan, and Redact leaves alone any value your
overlay allows at push. You do not need a second copy of a block for Redact. If you added one with
an absolute local path for an older version, it no longer matches anything and you can delete it.

Five rules:

- Your overlay must NOT contain its own `[extend]` block. nomad writes the `extend` setting for you;
  if the overlay includes one, the push aborts with a clear error rather than scanning with a config
  you did not intend.
- If you keep BOTH a full `<REPO_HOME>/.gitleaks.toml` AND an overlay, the full `.gitleaks.toml`
  wins and the overlay is ignored (a full repo toml means you have taken complete manual control).
  Pick one approach: the overlay for additive tweaks, or a full `.gitleaks.toml` for total control.
- Each top-level `[[allowlists]]` block must list the files it applies to in `paths`, and must not
  use a pattern that matches anything (such as `.*`) or every file of a common synced type (such as
  `\.md$` or `\.jsonl$`). The overlay syncs to every host, so an allowlist without that
  limit would hide real secrets on all of them; `nomad push` stops with an error instead, and so
  does `nomad doctor --check-shared`. A block that also has `regexes` must set `condition = "AND"`,
  as in the example below: without it gitleaks ignores every finding in the listed files, not just
  the ones your `regexes` describe, so nomad stops on that too. Write `regexes` as a list, and write
  `paths` and `regexes` patterns in syntax JavaScript also accepts: nomad checks each one and stops
  on a pattern it cannot read, such as `[[:alpha:]]` classes or Go-only escapes like `\A`. Keys with
  a dot inside quotes (`"allowlist.regexes"`) are refused too; use a `[[allowlists]]` header. So are
  key names with any character outside plain ASCII, since gitleaks can read a look-alike such as
  `"ruleſ"` as `rules`.
- Each overlay `[[rules]]` block needs its own `id`, and that `id` must not be the id of one of
  gitleaks' built-in rules (such as `github-pat`). A rule with a built-in id replaces that built-in
  rule on every host and could stop real secrets from being caught, so `nomad push` stops with an
  error instead, and so does `nomad doctor --check-shared`.
- Outside its blocks, the overlay may only set `title`, `description`, and `minVersion`, each as
  text. Any other top-level setting (such as `disabledRules`) stops `nomad push` and
  `nomad doctor --check-shared` with an error. A legacy `[allowlist]` table is accepted on its own,
  but not mixed with `[[allowlists]]` blocks: gitleaks cannot load that overlay.

Example `<REPO_HOME>/.gitleaks.overlay.toml` (note: no `[extend]` block, and `paths` limits it to
synced session transcripts):

```toml
[[allowlists]]
description = "my-org: internal build-token noise"
regexes = [
    '''BUILDTOK-[A-Za-z0-9]{24}''',
]
paths = [
    '''^shared/projects/[^/]+/.*\.jsonl$''',
]
condition = "AND"
```

The overlay file is push-allowed (it is an exact-name entry in `PUSH_ALLOWED_STATIC` in
`src/core/config.ts`, alongside `.gitleaksignore`), so you can commit `.gitleaks.overlay.toml` to your
sync repo and it travels to your other hosts on the next `nomad pull`.

Editing: amend `.gitleaks.toml` in the public repo, open a PR, and merge to `main`. Use TOML
literal strings (triple single quotes, `'''regex'''`) for new regex entries so backslashes do not
need escaping. Verify the new pattern does not match real-secret formats (`ghp_<36>`,
`sk_live_*`, `xoxb-*`, `AKIA[A-Z0-9]{16}`, etc.) before merging. The allowlist ships with the
binary, so `nomad update` on each host picks up the new file.
