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
- [Recovery flow: a secret in a project file](#recovery-flow-a-secret-in-a-project-file)
- [Recovery flow: a secret in a commit that was not sent](#recovery-flow-a-secret-in-a-commit-that-was-not-sent)
- [Recovery flow: an unpushed commit holds a file over 100 MiB](#recovery-flow-an-unpushed-commit-holds-a-file-over-100-mib)
- [.gitleaks.toml allowlist policy](#gitleakstoml-allowlist-policy)

## Pruning old backups

Pull and push copy each file they are about to overwrite to `~/.cache/claude-nomad/backup/<ts>/`, so
you can get it back. Nomad does not delete these by itself, apart from empty ones. They stay on this
machine.

`nomad clean --backups` deletes old ones. **Run it with `--dry-run` first** to see which:

```bash
$ nomad clean --backups --dry-run   # list what would be deleted, remove nothing
$ nomad clean --backups             # delete snapshots older than 14 days (the default)
```

Choose what counts as old in one of two ways:

- `--older-than <duration>` deletes backups older than that, such as `7d`, `24h` or `30m`. The
  default is `14d`.
- `--keep <N>` keeps the `N` newest backups and deletes the rest.

Empty backups are always deleted and do not count toward `--keep`. `nomad doctor` warns when there
are more than about 20 backups, or 200 MB.

## nomad drop-session

Takes a session out of the pending push, together with its subagent transcripts:

```bash
$ nomad drop-session <id>
```

`<id>` is the session's file name without `.jsonl`. Running it again is safe. It exits 1 if no
pending session matches, and 2 if the id is missing or not valid.

**Your local copy stays, so this is not a lasting fix for a real secret.** The next push copies the
session again, secret included. Redact or delete the local transcript too. Nomad prints its path.
Until then, `nomad doctor --check-shared` keeps reporting it.

If an earlier push already sent the session, the secret is still in the remote's history. Nomad
warns you when it can tell, but it cannot always tell. Revoke the secret, then rewrite the history
(for example with `git filter-repo`) and force-push, together with anyone else who cloned the repo.

## nomad redact

Replaces each secret that gitleaks finds in a session with `[REDACTED:<rule>]`. It covers the main
transcript and everything under `<session-id>/`, such as subagent transcripts and tool results. The
originals are backed up to `~/.cache/claude-nomad/backup/<timestamp>/` first.

```bash
$ nomad redact <session-id>
$ nomad redact <session-id> --rule github-pat   # one rule only
$ nomad redact <session-id> --dry-run           # preview without writing
```

Redacting changes your local transcript, so later pushes are clean too.

**It does not revoke the secret.** Do that at its provider first. It also does not change commits
that were already pushed; nomad warns you if the session was.

Good to know:

- Redact refuses a session that changed in the last 5 minutes, because Claude Code may still be
  writing to it, and exits with an error. Wait, or use `nomad drop-session`.
- If nomad cannot pinpoint the secret inside the text gitleaks flagged, it replaces all of that
  text. That can break the line's JSON. The backup has the original.
- A secret of several lines, such as a private key, leaves empty lines behind. The lines after it
  keep their numbers, so your allow entries for them still work.
- Before it changes anything, redact searches the session, and the other files your next push can
  send, for copies of the secret that gitleaks does not see: an API key without its name next to it,
  or the secret in base64 or hex with other text joined to it. If there is one, redact changes
  nothing, exits with an error and lists the file, line and rule, so that push keeps stopping on the
  secret. Remove those copies yourself, wait 5 minutes, then redact again. If the secret is not a
  real one, allow it instead: run `nomad push`, and when it stops, the `nomad allow` command that
  redact printed.
- A copy can also be in a commit that an earlier push made but could not send. Editing the file does
  not change that commit, so nomad says what to do first. That depends on the sync repo:
  - Usually it prints a `git reset --soft` command. If nothing was ever pushed, it prints
    `git update-ref -d HEAD` instead. Both take back what was not sent and keep your files. Run the
    command as printed, remove the copy from the file if it is still there, then try again.
  - In the middle of a rebase or merge, with files in conflict, or with no branch checked out, it
    prints no command. Finish or abort the rebase or merge, resolve the conflict, or switch back to
    your branch. Then try again.
  - If your branch does not follow a branch of the remote, it prints the `git config` commands that
    fix that, or asks you to run `nomad pull` and fix what it stops on. Then try again, and it prints
    the command that takes the commit back.
- A copy on a line with a `gitleaks:allow` comment counts as one that gitleaks does not see.
- If nomad cannot open a file that the next push can send, redact changes nothing and names it.
- **Copies in another encoding are not found**, such as percent encoding, base64 in base64, base64
  broken over several lines, or a compressed file. So replace every real secret that nomad finds with
  a new one at its provider.
- Values shorter than 8 characters are not searched for. Neither are values of 40 lowercase hex
  digits that only the `sourcegraph-access-token` rule found, because they are usually Git commit
  hashes. That rule finds them only if your sync repo has a `.gitleaks.toml` of its own. Redact then
  replaces such a value everywhere in the file it was found in. A real key can look like that too, so
  if the value was a key, search the other files for it yourself.
- Redact does not replace a secret that is encoded. Afterwards nomad scans each file it redacted
  again. If a secret is still there, redact exits with an error and lists the file, line and rule.
  Remove it yourself, then run `nomad push --full-scan`.
- It also exits with an error if that second scan fails. To redact again, wait 5 minutes first.
- Redact refuses a transcript that is a symbolic link, because the backup would hold only the link.
- With `--rule`, only secrets of that rule count. Others stay in the file, and push still stops on
  them.
- If any file in the session cannot be scanned at first, nothing is changed and redact exits with an
  error.
- Values you allowed in `.gitleaksignore` are left alone. To redact one, delete its lines there
  and run redact again.

## Recovery flow: gitleaks FATAL on a session JSONL

`nomad push` scans for secrets before it commits. To check without pushing, run
`nomad push --dry-run`, or `nomad doctor --check-shared` for sessions only. Neither one commits or
pushes. `nomad push --dry-run` does pull the latest changes into the sync repo first.

When push finds a secret and cannot ask you what to do, it stops and prints which sessions are
affected:

```text
✗ gitleaks detected secrets in 1 session transcript(s).

Session <sid-aaaa>:
  generic-api-key (14), aws-access-token (1)
  Recover with: nomad drop-session <sid-aaaa>

After recovery, run nomad push --full-scan.

Finding 1/15: generic-api-key
  file:  shared/projects/my-proj/<sid-aaaa>.jsonl:42
  value: 5857...a4d6       40 chars, hex, entropy 3.62
  near:  create-github-app-token  v3 ->
  allow: nomad allow "shared/projects/my-proj/<sid-aaaa>.jsonl:generic-api-key:42"
...
```

Below the sessions, it describes each finding as the [menu](#recovery-flow-push-time-interactive-menu)
does, up to 20 of them, with the command that allows it. It never prints the whole secret. This is
also what you see when Claude Code runs the push for you, so you can decide there, without a terminal.

As in the menu, it can show the first and last four characters of a secret and the text before it.
Without a terminal that output can end up in a CI log, or in a Claude Code session that you sync.

For a finding outside a session's main transcript, the report names the file to edit. For a memory
note, a skill, a project file, a tool result or a subagent transcript that is the file on this
machine, because push copies it to the sync repo again. The same goes for shared files such as
`CLAUDE.md` on native Windows.

If you remove a secret from a transcript, tool result or memory note by hand, then run
`nomad push --full-scan`. A plain push skips a file that is back to what it last sent, and the sync
repo keeps the copy with the secret. For other files a plain push is enough.

Files behind a Git filter (Git LFS, git-crypt) are scanned as they
are on disk, so a file the repo stores encrypted can be flagged too.

What to do:

1. **A real secret.** Revoke it at its provider and create a new one. Then run
   `nomad redact <sid-aaaa>`, or delete the local transcript
   `~/.claude/projects/<encoded>/<sid-aaaa>.jsonl` and the `<sid-aaaa>/` folder next to it and run
   `nomad drop-session <sid-aaaa>`. `nomad drop-session` alone is not enough, because the next push
   copies the local file again.
2. **A false positive.** Run the `nomad allow` command that push printed for it. To allow every
   finding of one rule, use `nomad push --allow <rule>`.
   For a pattern that keeps coming back, add it to an
   [overlay](#customizing-the-allowlist-with-an-overlay).

Then run `nomad push --full-scan`. A plain push skips a session file that is back to what it last
sent.

## Recovery flow: push-time interactive menu

In a terminal, `nomad push` asks what to do with each secret it finds. If the same secret appears
several times on one line, it asks once. It never prints the whole secret:

```text
Finding 3/3: generic-api-key           2 occurrences, 1 ignore entry
  file:  shared/projects/my-proj/abc123.jsonl:42
  value: 5857...a4d6       40 chars, hex, entropy 3.62
  near:  create-github-app-token  v3 ->
  [R]edact  [A]llow  [D]rop session  [S]kip (default)
>
```

- `file:` is where it was found, and `value:` describes it.
- `near:` is the text before it. Other secrets on the line are blanked out, but text that gitleaks
  did not flag can show.

An allow entry covers every finding of that rule on the line. If the line has another secret, you
see a warning:

```text
  warn:  Allow also suppresses 1 other distinct secret on this line
```

If you chose Allow for one of them, nomad writes the entry only when you allow the others too. It
also writes none when the file in the sync repo changed after the scan, for example because you
chose Redact for another secret in it. It then scans again and asks about what is left.

What the choices do:

- **Redact** replaces the secret in your local file, after a backup, and in the pending push. Files
  of the session without a secret stay as they are, and a newer version from another machine is
  redacted, not replaced.
  It works for sessions, memory notes, skills and a project's extras (`.planning/`, `.claude/` or
  `CLAUDE.md`). It replaces every secret gitleaks finds in the file or session, also ones you were
  not asked about or that you allow in the same round. The menu says so before you choose.
  For a file, nomad then says how many secrets it replaced and where the original is. If it cannot
  remove one, such as an encoded secret, it says so and the push stays blocked. It refuses a session
  that changed in the last 5 minutes or that cannot be scanned; choose Drop or Skip.
  If you edit the file while the menu is open, your new version is not sent. Nomad says so; run
  `nomad push` again before the next pull or sync, which can replace it.
- **Allow** adds the finding to `.gitleaksignore`. Use it for false positives only. It covers only
  the text that nomad scanned, on the lines it was found on. If those lines change to something you
  have not allowed, for example because a real token replaces an example, nomad asks again. It also
  asks again if the lines move and are scanned again.
- **Drop session** takes this machine's changes to the session out of this push. If the session was
  synced before, the synced copy stays as it was. Your local file stays too, so the next push finds
  the secret again, unless you redact or delete it, or a pull replaces the file first. Drop does not
  remove a secret that an earlier push already sent. Not offered for memory notes and skills.
- **Skip** (press Enter) leaves the finding for now.

After Drop, the next `nomad pull` or `nomad sync` can replace what you changed in that session. It
keeps lines added at the end of a conversation, unless another machine changed that conversation
too. Anything it replaces is in `~/.cache/claude-nomad/backup/<timestamp>/`.

**If you skip any finding, the push stops and none of your choices are applied, including Redact.**
Otherwise nomad scans again, and pushes when the scan is clean. If it finds something new, it asks
again.

Before Redact, also with `--redact-all`, push searches the files it is about to send for copies of the
secrets that gitleaks does not see, in the same way as [`nomad redact`](#nomad-redact). If there is
one, push carries out none of your choices, stops with exit code 5 and names the file and line. It
does so every time until you remove the copy. If the secret is not a real one, run the `nomad allow`
command that push prints instead. Drop session is no way around this: when the copy is in another
file, the push then sends it. Only a copy in a dropped session does not stop the push, if no other
file has the secret to redact. **Copies in other encodings are not found, so replace every real secret
that nomad finds with a new one.**

After Redact it searches the files once more for plain copies. That finds one only if a file changed
in the meantime. The next push does not know these values any more, so remove such a copy before you
push again.

Without a terminal there is no menu, and the push stops. These flags work without one:

- `nomad push --redact-all` redacts every finding, after a backup. If it cannot redact one of them
  (for example a secret in a settings file, or a session in use), it stops before changing
  anything. It also changes nothing when there is a copy that gitleaks does not see. If redacting
  fails later on, some files can already be redacted; their backups have the
  originals.
- `nomad push --allow <rule>` allows every finding of one gitleaks rule, such as `generic-api-key`.
- `nomad push --allow-all` allows every current finding.

You can also run the `nomad allow` commands that the stopped push printed, and then push again. If
some findings are real secrets, allow the false positives first, then run `nomad push --redact-all`.
Redacting changes the line, so when a false positive is on the same line as a redacted secret, the push
stops again and asks about it once more.

If a real secret and a false positive of the same rule are on one line, do not run the `nomad allow`
command: it would allow both. Redact them or remove the real one first.

After `--redact-all`, `--allow` or `--allow-all`, push scans again and stops if a finding is left.
The allow entries from that run are then removed again. You can use only one of these flags at a
time, and not with `--dry-run`.

### What an allow entry looks like

```text
# nomad-allow <hash> shared/skills/my-skill/SKILL.md:github-pat:12
shared/skills/my-skill/SKILL.md:github-pat:12
```

The hash is made from the file name, the rule and the text of the allowed lines. A second Allow for
the same line adds another comment, and both texts are then allowed. Nomad never removes an entry
from an earlier push. To take one back, delete its lines.

An entry without the comment, from an older nomad or written by hand, counts only while the line is
the same as in the last commit of the sync repo. If the line changed, nomad asks once and adds the
comment when you allow it.

Older versions of nomad, and gitleaks when you run it yourself in the sync repo, skip the comment.
They still hide anything that the rule finds on that line, so update nomad on every machine.

If two machines allow findings before either one has the other's entries, the next push or pull can
stop on a Git conflict in `.gitleaksignore`. Keep the lines of both sides.

## Recovery flow: a secret in a memory note

Claude Code keeps project memory in `memory/*.md` files next to your sessions, and `nomad push`
syncs them too. They do not belong to a session, so `nomad drop-session` and `nomad redact` do not
work on them.

Revoke the secret first. Then choose **Redact** in the push menu, or run `nomad push --redact-all`.
Both change your local file after a backup.

This does not remove a secret that an earlier push already sent. `nomad doctor --check-shared` warns
about secrets in memory notes that are already in the sync repo.

## Recovery flow: a secret in a synced skill

Nomad syncs your own skills, including their scripts, so a key pasted into one can end up in a push.
A skill does not belong to a session either, so do the same as for a memory note: revoke the secret,
then choose **Redact** in the push menu or run `nomad push --redact-all`.

`nomad doctor --check-shared` also warns about secrets in skills that are already in the sync repo.

## Recovery flow: a secret in a project file

If you sync a project's `.planning/`, `.claude/` or `CLAUDE.md`, a secret in one of those files stops
the push too. Revoke the secret, then choose **Redact** in the push menu or run
`nomad push --redact-all`. Both redact the file in your project and its copy in the sync repo, after a
backup to `~/.cache/claude-nomad/backup/<timestamp>/extras/`. If the two differ, nomad changes only a
copy that has a secret, and the backup of the sync repo's copy is in `<timestamp>/repo/`.

If the project has its own Git repo and the secret is committed there, it stays in that repo's
history. Nomad does not change that.

For some files the menu does not offer Redact. It then says why and which file to edit. This happens
for settings (`hosts/*.json`, `shared/settings.base.json`), `path-map.json`, shared files such as
`shared/CLAUDE.md`, and files that are missing on this machine, read-only or reached through a link.

## Recovery flow: a secret in a commit that was not sent

`nomad push` sends every commit on the current branch of the sync repo that is not on the remote
yet, also one you made by hand. If all of them are its own, it takes them back and scans their files
like any others, so you get the usual menu for a secret. The rest of this section is about commits
where you made at least one. Push scans each of them first, also when there is nothing else to send
and it only tells you to send them yourself. If one has a secret, push stops, sends nothing, and
names the file, the line and the commit. That includes a secret that a later commit takes out again,
because it would still be in the Git history, and a secret in a commit message. `nomad push
--dry-run` does the same check. Before the first push to an empty remote, push does not scan commits
you made by hand. It stops and tells you to review them.

`--redact-all` and `--allow-all` do not help here. Undo the commits first. The message gives the
command for that, a `git reset --soft`, which keeps the files. Then run `nomad push`. It scans the
files again, and there you can redact a secret or allow a false positive. Replace a real secret with
a new one at its provider.

Push also stops when it cannot scan such a commit, for example because Git LFS or git-crypt stores
one of its files converted. The way out is the same. If the push after that stops on a file nomad
does not sync, move the file out of the sync repo.

## Recovery flow: an unpushed commit holds a file over 100 MiB

`nomad push` leaves session files over 100 MiB out of new commits, and takes back a commit of its own
that was not sent, also one of an older version. A commit you made by hand can still hold one. GitHub
then rejects every push and says the file is over its 100 MB limit, even after the file itself is
gone from the sync repo.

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
  `git add` them, run `git rebase --continue`. If it stops because of your settings (exit code 6),
  save them as it says. Either way, then run the lines above again from `nomad pull` on, without the
  `git branch` line.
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

gitleaks can mistake harmless tool output for a secret. Nomad ships a `.gitleaks.toml` that allows
the common cases, so they do not block your pushes. Real key formats such as `ghp_*`, `sk_live_*`,
`xoxb-*` and `AKIA*` are still caught.

Allowed in session transcripts, and in other files where noted:

- Sonar issue keys (`AY` and 17 to 22 more characters)
- the GitHub token that nomad's own docs use as an example (also in memory notes)
- Claude Code's list of beta flags (`oauth-<date>` and similar; also in other session files such as
  tool results, in memory notes and skills, and in a project's `.planning/`, `.claude/` and
  `CLAUDE.md`)

Allowed in session transcripts and skills, only with the text that normally surrounds them:

- gitleaks fingerprints (`<path>.<ext>:<rule>:<line>`)
- npm audit advisory hashes
- coverage report line keys
- SonarCloud issue lists
- SSH public key fingerprints from `git log --show-signature` (also in memory notes)

Allowed in every file, but only for the `sourcegraph-access-token` rule:

- Git commit ids (exactly 40 lowercase hex digits). Without this, gitleaks reports each one in a
  file that also has the word "sourcegraph". A Sourcegraph token from before the `sgp_` prefix looks
  the same, so gitleaks no longer finds those, unless they are in an `Authorization` header. It
  still finds tokens that start with `sgp_`.

The rules look like this:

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

The file comes with the CLI, so `nomad update` updates it. If you put your own `.gitleaks.toml` in
the sync repo, nomad uses that one instead and no longer updates it for you.

### Customizing the allowlist with an overlay

To allow a few patterns of your own, create `.gitleaks.overlay.toml` in the sync repo with only your
extra `[[allowlists]]` (and `[[rules]]`, if you need them). Nomad adds them to the shipped rules for
both push and redact, and `nomad update` keeps the shipped part current.

Rules for the overlay. If you break one, `nomad push` and `nomad doctor --check-shared` stop with an
error:

- **No `[extend]` block.** Nomad adds it.
- **Every `[[allowlists]]` block needs `paths`**, and they must not match everything (`.*`) or every
  file of a common type (`\.md$`, `\.jsonl$`). The overlay syncs to all your machines, so a pattern
  that is too broad would hide real secrets on all of them.
- **A block with `regexes` also needs `condition = "AND"`.** Without it, gitleaks ignores every
  finding in those files.
- **Write `paths` and `regexes` in syntax JavaScript also accepts**, and `regexes` as a list.
  Classes like `[[:alpha:]]` and escapes like `\A` are refused.
- **Every `[[rules]]` block needs its own `id`**, and not one that gitleaks already uses, such as
  `github-pat`. That would replace the built-in rule.
- **At the top level, only `title`, `description` and `minVersion` are allowed**, as text. Key names
  must be plain ASCII, without a dot inside quotes. A single `[allowlist]` table works, but not
  together with `[[allowlists]]`.

If the sync repo also has a full `.gitleaks.toml`, the overlay is ignored. Use one or the other.

Example, limited to session transcripts:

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

Run `nomad push` to send the overlay to the sync repo, then `nomad pull` on your other machines.

To suggest a pattern for everyone, open a PR that changes `.gitleaks.toml` in the public repo. Write
each regex as a TOML literal string (`'''regex'''`), and check that it does not match real key
formats.
