---
title: Commands
description: Full CLI command reference for claude-nomad.
---

Every command is invoked as `nomad <command>`. Each section below names the command, shows its
full invocation, and lists any flags in its own table.

## `init`

`nomad init [--repo <name> | --remote <url>] [--snapshot] [--keep-actions]`

Create a private GitHub repo via `gh`, wire it as `origin`, disable Actions, and scaffold `shared/`,
`hosts/`, `path-map.json`, and a root `.gitattributes` (`* -text`) that stops Git from rewriting
line endings between hosts (what would otherwise happen on a native Windows checkout with the common
`core.autocrlf=true` default; `nomad doctor` warns when an older repo lacks the guard). Does not
commit or push; run `nomad push` afterward to publish. The repo is named `claude-nomad-config`
unless you pass `--repo`. `gh`
must be installed and authenticated; exits with FATAL otherwise, unless you pass `--remote <url>`
to use your own repo on any Git host, in which case `gh` is not needed. Refuses to clobber existing
scaffold. Without `--snapshot`, an interactive `init` that finds an existing `~/.claude/` (a
`settings.json` or any non-empty shared source) offers to seed the repo from it; declining keeps the
empty scaffold, and a non-interactive shell skips the prompt and prints a tip on sharing it later with
`nomad adopt`. See
[Quickstart](/claude-nomad/quickstart/) for privacy details.

| Flag             | Description                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--repo <name>`  | Use `<name>` as the private repo name instead of `claude-nomad-config`.                                                                                          |
| `--snapshot`     | Overlay current host's `~/.claude/` into `shared/` and write `~/.claude/settings.json` verbatim into `hosts/<NOMAD_HOST>.json`. Originals not modified. Same auto-disable behavior. An interactive `init` offers this automatically when it detects existing config. |
| `--remote <url>` | Use your own empty, private repo on any Git host (GitLab, Codeberg, Gitea, or a bare repo on your own server) as `origin`, instead of creating a GitHub repo. `gh` is not needed. Refuses a remote that already has branches, and cannot be combined with `--repo`. For a `github.com` repo, nomad stops if `gh` says it is not private. For any other host, or without `gh`, it cannot check and reminds you to. See [Using a Git host other than GitHub](/claude-nomad/quickstart/#using-a-git-host-other-than-github). |
| `--keep-actions` | Skip the Actions-disable step. Combinable with `--snapshot` and `--repo`. Use when an org policy already governs Actions, or you intentionally want CI on the private repo.           |

## `pull`

`nomad pull [--dry-run] [--force-remote]`

`git pull --rebase --autostash`, apply symlinks (real copies on native Windows), regenerate
`settings.json`, remap session paths, and pull opted-in per-project extras. Errors out if scaffold
missing. Non-destructive: unpushed local-only session transcripts are retained, a transcript that
kept growing on this machine after its last push is kept instead of being replaced by the older
synced copy (push to reconcile), and a `.planning/` file or a project's root `CLAUDE.md` you have
edited locally is kept (not overwritten) when it differs from the incoming copy, with a warning to
push and reconcile.

Your own skills and a project's `.claude` work differently: pull takes the synced version. A file
you changed here is replaced, and a file the sync repo does not have is removed, even if you only
just added it. A new skill of your own, in its own folder, stays. Pull saves what was there in
`~/.cache/claude-nomad/backup/<timestamp>/` first. To keep your changes, push before you pull.

Pull does not name every one of these files. It warns about each `.claude` file that differs from
the synced copy. It does not name a skill file it replaces, or a file it removes from a folder that
other synced files are still in. When another machine deleted a whole skill or everything in a
project's `.claude`, and you pushed before pulling, pull names up to ten of the files it removes and
counts the rest. It leaves such a skill alone if you changed or added a file in it. `nomad diff` and
`--dry-run` do not list removals.

Files that exist only on this machine and that a `.gitignore` inside one of these folders hides are
never removed or replaced. The same goes for shared folders on native Windows. If another machine
changed or deleted that `.gitignore`, or added one, so that they would no longer be hidden, pull does
not take that change, tells you so, and how many files it concerns. To take the new version, move or delete
those files and pull again. Other changes to a `.gitignore` arrive as usual.

On native Windows, where shared config is a real copy rather than a symlink, pull first mirrors
those copies into the repo, before the rebase, and reports what it took in a leading `Symlinks`
section (one `captured  <local> -> <repo>` row per name), so the copy is visible rather than
silent. Without that step the rebase-then-overlay sequence would overwrite an edit you had not
published yet. That mirror skips your Claude login and credential files, your per-host settings,
your local history and stats cache, and any file that looks like a credential by name (a `.env`, a
private key, a `.netrc`); see `src/core/config.never-sync.ts` for the exact lists. An ordinary directory
of your own inside a shared name is carried, not skipped. A name whose `shared/<name>` counterpart
is in the repo but leads nowhere, or cannot be read at all, is left alone too, and the pull warns
naming it, so a local edit does not quietly stop being captured; the `nomad diff` and `--dry-run`
previews say the same in read-only wording. A counterpart that leads nowhere asks you to remove the
entry from the sync repo or restore what it points at, by hand; one that could not be read asks you
to check its permissions there instead, because nothing established where it leads. If a
skipped path is already sitting in the sync repo working tree, pull removes it when git does not
track it (snapshotting it to the backup dir first, unless it is a symlink whose target is already
gone and there is no content to save) and otherwise leaves it exactly as it found it, warning with
the file name and the git command that
clears it. Neither case fails the pull. The same pre-rebase step also removes a file
you deleted from a shared directory from the repo, the same as deleting inside a symlinked directory
already removes it on macOS or Linux, and the pull names that removal too, as a
`removed  <repo> (gone from <local>)` row in the same `Symlinks` section, right after any captured
rows; the removal is left uncommitted (it publishes on your next
push, through the same secret scan as everything else) and the repo copy is snapshotted to the
backup dir first, gated on a per-host record of what this machine last had, so a repo file this
machine has never synced is never touched. That record is also why the first pull after a host
upgrades to this version is an exception: there is nothing to compare against yet, so a deletion
made before that pull is restored once and has to be repeated. On macOS and Linux the symlink
already makes a local edit (and a local deletion) an uncommitted change in the sync repo, so the
step is a no-op there and both platforms behave the same way. It is also skipped under `--dry-run`,
which writes nothing to `~/.claude/` or to your shared config (though it still runs the
`git pull --rebase` that refreshes the sync repo, so the preview reflects the remote), and under
`--force-remote`, but only when that flag actually recovers a repo stuck mid-rebase or mid-merge:
that recovery resets the sync repo to `origin/main`, and re-staging local copies right after the
reset would immediately undo it. On a repo that is not wedged, `--force-remote` no longer skips the
mirror, so an unpublished edit is captured exactly as on a plain pull, and the command prints an
info line reporting there was nothing to recover before continuing. When the mirror is skipped
because recovery genuinely ran, the pull also prints a warning naming how many shared names it
restored from the repo copy, and where their previous host copies were saved. If the mirror or
removal step itself fails (an antivirus lock, or a path over the native Windows length limit), the
pull warns and carries on instead of aborting, so you can still fetch; your unpublished edit or
deletion stays pending on the host. A file you had just created inside a shared directory is the
exception: the repo-to-local overlay later in the same pull removes it from `~/.claude/`, after
snapshotting it to the backup dir, so recover it from there and pull again. Separately, if a file
you created inside a shared directory has the same name as one the incoming update adds, the pull
stops before applying anything and, underneath git's own untracked-file error, prints the file under
`~/.claude/` to move or rename plus the two ways to finish; nothing is lost either way, since your
file is untouched, the update simply has not landed yet, and the copy nomad had made in the sync
repo is cleaned up for you.

If pull finds settings on this machine that the sync repo does not track, it leaves
`~/.claude/settings.json` as it is, so those settings are not lost. It lists the settings by name
and suggests two fixes: run `nomad capture-settings` to save them to the repo (add `--host` for
values that belong to this machine only), or delete them from `~/.claude/settings.json` if you no
longer want them. Shared files, skills, sessions, and extras still update in the same run, and the
command exits with a non-zero status (6) so a scripted or cron-driven pull does not report success.
Pulling again after you save or delete the settings proceeds normally.

When the repo already carries a `hooks` key and this machine's live settings add another entry
under it, pull stops the same way. It names the hook by its event, and by its command too when it
is short enough to show, for example `PreToolUse hook 'python3 ~/x.py'`.
`nomad capture-settings` saves it, the same command used for local-only keys. A hook another machine
removed from the repo is removed and named the same way as a removed setting, and capture does not
save it back.

When the repo already carries a setting that holds named entries, such as `extraKnownMarketplaces`,
and this machine's live settings add another entry inside it, pull stops the same way and names it
as `extraKnownMarketplaces.<name>`. A new field counts at any depth, as long as every level above it is an object (for example `extraKnownMarketplaces.<name>.source.ref`). A new item in a list the repo also has counts too, such as a rule added to `permissions.allow`, and pull names it like `permissions.allow["Bash(ls:*)"]`. An item longer than 200 characters, or one holding control or invisible characters (such as text-direction marks or line separators), is named by its position and a short hash instead, such as `permissions.allow[item 4, a48bcc82]`. A key name holding such characters is shown as a hash too, such as `(key 1f3a9c2e)`. An item is new when the repo's list has no identical one, so pull treats an edited item as a new one. Reordering a list or removing an item does not stop the pull. `nomad capture-settings` adds it to the repo's copy of that setting (with `--host`, to
this machine's host file) and never changes an entry the repo already has. When only this machine's
host file has that setting, capture saves the entry only with `--host`. An entry another machine
removed from the repo is removed here too and named by the pull, or by capture when it updates
`settings.json`.

Credential settings are the one exception. Keys that can hold a secret (`env`, `apiKeyHelper`,
`awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`) are never printed, so pull cannot list
them and will not stop for them. When it finds some the repo does not track, it writes
`settings.json` as usual and tells you how many it replaced. Keep values like these in
`~/.claude/settings.local.json`, which nomad never touches.

A setting that another machine removed from the repo is removed here too. After each successful
settings write, pull records in `~/.cache/claude-nomad/` the top-level settings it wrote on this
machine, with a fingerprint of each value and of each hook. A setting in that record that the repo
no longer carries, and that still has the value pull wrote, is one pull put there, so it is
removed. The pull names each setting it removes (so does `nomad pull --dry-run`), and the file from
before the pull stays in `~/.cache/claude-nomad/backup/`. A setting missing from the record is one
you added, and one you changed since is yours now, so either is kept and listed as above. A removal
is handled the same whether it arrives with the pull or reached your repo earlier through an edit
you made, a `nomad push`, or a `nomad pull --dry-run`. The record is one per machine, never synced,
and holds setting names and a fingerprint of each value rather than the values themselves.

A machine with no record yet, either before its first successful pull or after the cache folder is
cleared, keeps the older behavior. A removal already present in the repo is listed as a setting you
added and the pull exits 6. Save or delete the setting as above and pull again.

| Flag             | Description                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dry-run`      | Network-aware preview: acquire lock + `git pull --rebase`, print planned changes (symlink moves, `settings.json` diff, transcript overwrites, an `Extras` section listing every `<logical>/<dirname>` a wet pull would copy including extras with no local copy yet, a count of retained local-only sessions and of transcripts kept because they grew locally, and any extras-divergence warning). When the settings refusal above would fire, the preview reports it (naming the settings and both fixes) instead of showing a settings diff, since pull would never write it; the preview itself still exits 0. On native Windows the same tree also shows every shared-config capture the pre-rebase mirror would perform and every removal the same step would make in the repo, so the preview matches the wet run in both directions. Writes nothing to `~/.claude/`, but the `git pull --rebase` above updates the sync repo (`~/claude-nomad/`) first so the preview reflects the remote.                                                                            |
| `--force-remote` | Recover from a wedged sync repo. Two recovery paths depending on state: (1) stuck mid-rebase or mid-merge: abort the in-progress operation, park stranded commits on `nomad/stranded-<ts>`, reset to `origin/main`, and re-pull; refuses if stranded or dirty tracked changes touch synced config (shared/, hosts/, path-map.json). (2) unmerged index with no active rebase or merge: clear the stuck index via `git reset --mixed HEAD` (preserves working-tree edits), surface any orphaned autostash entry with a hint, and re-pull; no abort, no park step. On a repo that is not wedged, prints an info line reporting there is nothing to recover and continues as a normal pull (exit status success); when the check for a stuck index cannot run at all (git missing, or the index lock still held when the check times out), it reports that it could not determine whether the repo is wedged instead of claiming the repo is clean, and continues the same way. On native Windows, when recovery genuinely runs via path (1), the pre-pull shared-config mirror is skipped because the reset to `origin/main` would otherwise be undone immediately after; the pull warns, naming how many shared names were restored from the repo copy and the backup directory holding their previous host copies. Cannot combine with `--dry-run` (it performs mutations incompatible with preview mode). |

## `diff`

`nomad diff`

Offline, lockless twin of `pull --dry-run`. No network, no lock. Works against the current local
repo state. The `settings.json` diff filters gsd-owned hook entries from both sides before
comparing, so GSD's per-session hook self-heal does not show up as a phantom `hooks` change; the
preview reflects what a real pull would write. Also renders the same `Extras` section as
`pull --dry-run`, listing every `<logical>/<dirname>` a pull would copy, including extras with no
local copy yet, and the same counts of retained local-only sessions and of transcripts kept because
they grew locally. On native Windows it shows the same shared-config capture and removal rows
`pull --dry-run` shows, reading the host-local record those rows are gated on without ever writing
to it, so `nomad diff` stays fully read-only.

## `push`

`nomad push [--dry-run] [--full-scan] [--redact-all] [--allow <rule>] [--allow-all]`

Export local sessions and opted-in per-project extras to logical names, commit (`chore: sync from
<NOMAD_HOST>`), push. Steady-state pushes scan only the transcripts that changed since the last
successful push (incremental); a cold start, a gitleaks version change, a gitleaks config change, or
`--full-scan` forces a full rescan of all transcripts. While scanning, push adds a `* diff` line to
the sync repo's local `.git/info/attributes`, and the scan ignores your global and system git
config, so settings like `-diff`, `binary`, `color.ui = always` or `diff.orderFile` cannot hide a
file's text from gitleaks. The attributes file is put back as it was once the scan ends. If a
setting in the sync repo's own git config still stops gitleaks from reading your changes (a
`diff.orderFile` naming a missing file, say), push stops with a scan error rather than pushing
unscanned.

If another machine continued a session that is unchanged here and pushed it, push keeps that longer
copy, and the next pull brings it to this machine. When push would otherwise have sent the shorter
version, it says how many such files it kept. If you cut lines from the end of a session yourself,
push sends the shorter version when the file is now smaller than at the last push from this machine.
Otherwise push cannot tell a cut from lines another machine added, and the old lines stay in the
sync repo. If a session was continued on both machines, push replaces the synced copy with this
machine's.

Removing a secret from a session does not remove it from the sync repo's git history, so revoke the
secret too. [`nomad redact`](#redact) only finds secrets that gitleaks detects.

A full rescan copies the other sessions on this machine into the sync repo again. Sessions that were
never on this machine stay there, even if you have not pulled them yet. A session you deleted here
is removed from the sync repo only if it was on this machine at your last push that sent something.
Otherwise it stays, for example when you pulled it and deleted it before pushing, and it comes back
on the next pull. If nothing has been sent from this machine yet, or its record of the last push is
gone, push cannot tell what you deleted: it keeps every session already synced and, for projects
that still have a folder here, tells you how many files that is.
One exception: if a folder inside a project's session folder is a link here (a linked `memory/`, for
example), a full rescan replaces that folder in the sync repo with the link, which removes any files
only another machine had in it. The backup push makes first still has them.

A full rescan stops, before it changes any session in the sync repo, if a project's own folder under
`~/.claude/projects/` is a link or a file. Put the real folder at that path and push again. If the
link points to a folder that is missing, such as one on an unplugged disk, an ordinary push stops
too if this machine has pushed sessions from that project before. Reconnect the folder or remove the
link.

For your own skills, a project's `.claude` extra and, on native Windows, shared config, push sends
only what you changed or deleted on this machine since it last synced. To tell, it keeps a record on
this machine of which files were last the same here and in the sync repo:

- A file another machine added stays in the sync repo.
- A file another machine changed or deleted, and you did not touch, stays the way they left it. Push
  tells you how many there are; run `nomad pull` to get those changes.
- If you deleted a file here and another machine changed it since, their version stays.
- If you and another machine both changed a file, push sends yours. It names up to ten such files
  and counts the rest. The other versions stay in the sync repo's git history. Skills have more
  rules, below.
- A file that a `.gitignore` in one of these folders hides stays on this machine, even if it was
  synced before or the sync repo has another file of that name. It also stays when another machine
  changed or deleted that `.gitignore`, or added one that would show the file. [`pull`](#pull) does
  not take such a change for as long as you have the file. Older versions of nomad left copies of
  such files in the sync repo folder on this machine. Push and pull remove them, also with
  `--dry-run`, and first save and name those without an identical file here. A version that was
  synced before stays in the sync repo and its git history. To find such files, run `git ls-files
  -ci --exclude-standard` there. If one holds a secret, replace that secret, as deleting the file
  does not remove it from the history.
- If another machine's new or changed `.gitignore` hides a file you added, push does not send that
  file, and names it. It keeps that `.gitignore`, even if you changed yours.

Push never sends part of a skill. This covers your own skills and those in a project's `.claude`.
When you and another machine both changed the same skill:

- If neither of you removed a file, both changes are kept.
- If one of you removed files, one copy replaces the other as a whole: theirs if only
  their `SKILL.md` is new or was moved, otherwise yours. A folder without a `SKILL.md` never
  replaces a copy that has one. A link or a single file in place of the folder can.
- If you only deleted files, or put back versions that were synced before, their copy stays. Push
  names your changes that were not sent, and the next pull replaces them, after saving a copy.
- If one of you deleted the skill and the other changed or added a file in it, the skill stays, and
  push names the file. A skill that writes files in its own folder can come back this way. Files in
  `__pycache__` do not count, and neither do new files that git ignores.

Push your changes before you pull or sync. A pull takes the deletion of a skill, and removes a
skill in a project's `.claude` that was never sent. It names such a skill if it had changes you
never sent, and keeps your version only in the backup folder.

Push stops while `path-map.json` is damaged. Pull first fetches, in case another machine pushed a
repair, and stops if the file is still damaged. If the sync repo folder on this machine still has
copies of private files, pull stops before it fetches, and its message says how to take a repair
another machine pushed. If there is none, fix the file by hand.

Without a record (the first push after you install or upgrade nomad, switch to another sync repo,
or map a project to another folder), push deletes nothing. If there is no record at all, it tells
you how many files it kept that this machine does not have. Any you deleted yourself come back on
the next pull; delete them again then, and the next push removes them. Push also sends every file
that differs, even if yours is the older copy, and names up to ten of those. Skills are the
exception: push finds old copies through the sync repo's history and leaves the newer ones alone,
and a copy that replaces another as a whole can still remove files. Running `nomad pull` once
creates the record, but it replaces edits to these files that you have not pushed (it backs them up
first). A machine that still runs an older nomad replaces these folders in the sync repo with its
own copy on every push, so upgrade all of your machines.

If GitHub refuses a push, change or undo the files on this machine and run `nomad push` again; it
sends what you have now. If push finds nothing new to commit, it tells you to review the waiting
commits with `git log "@{u}.."` and then send them with `git push`. Run both in the sync repo; the
commands push prints already name its folder. Do review the commits: nomad has not scanned commits
you made by hand for secrets. Run `nomad push` once more after that, so nomad records what was sent.

Make changes to these files in their own folders too, not in the sync repo: a commit you make there
by hand and have not sent yet is undone by the next push, and then exists only in the git history.
If `~/.claude/skills`, a project's `.claude` or, on native Windows, a shared name is missing or is a
link on this machine, push sends nothing from it, and undoes unsent changes to its copy in the sync
repo. It says how many and where it saved them. A link to that copy itself is left alone.

Before it commits anything, push asks GitHub (through `gh`) whether your sync repo is private, and
stops if it is not. There is no flag to override this: make the repo private and push again. When
push cannot check (`gh` is missing, logged out or offline, or the repo is not on `github.com`), it
goes ahead and says nothing; `nomad doctor` tells you the privacy was not checked.

A session file over 100 MiB is left out of the sync, and any copy of it already in the sync repo is
removed, because GitHub rejects files over 100 MiB. Push warns and names the file under
`~/.claude/projects/`; it stays on this machine, and the rest of the push goes ahead. If any other
staged file is over 100 MiB, push stops before committing and names it. For a file under
`shared/extras/`, remove or shrink the original in your project, since push copies it from there
every time. For anything else, remove or shrink it in the sync repo (or run
`nomad drop-session <id>` for a session) and push again. If GitHub still rejects the push, an earlier
commit holds the file: see
[Recovery flows](/claude-nomad/recovery/#recovery-flow-an-unpushed-commit-holds-a-file-over-100-mib).

On native Windows, push also carries your local edits to shared config back into the sync repo, for
names the repo already shares. A directory the repo does not carry yet stays on this machine until
you run `nomad adopt <name>`, the same as on macOS, Linux, and WSL2: publishing a directory to every
other host is something you ask for, not a side effect of the next push. A name you have already
shared is unaffected and keeps publishing your edits on every push.

If a name you have already shared ends up with a broken pointer in the sync repo instead, for
example because a machine that shared it no longer has the original, push skips writing through it
exactly as it did before, but now also prints a warning naming the entry so your local edit does not
silently stop reaching the repo. Push does not repair the broken pointer for you: remove it from the
sync repo, or restore what it pointed at, by hand. An entry push could not read at all is skipped
and named the same way, but the warning points at its permissions in the sync repo rather than at a
broken pointer, because nothing checked where that entry leads. Neither warning fails the push.

| Flag               | Description                                                                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dry-run`        | Run pre-push safety checks (gitleaks probe, rebase, remap preview, gitlink scan, allow-list) and a read-only gitleaks leak preview over a throwaway temp copy of the sessions, extras, and non-gsd user skills this host would stage. Exits with code 5 if a leak is found, or if the staged tree cannot be scanned cleanly (the scan ran but produced no parseable report); both fail closed with the same leak-blocked code a real push uses, so a scripted `$? == 5` pre-flight buckets them the same way. Only a scan that could not run at all (gitleaks or git missing, or the temp copy could not be written) exits 1. Also exits 1, and says a real run would be refused, when GitHub says the repo is not private. Writes nothing to `~/.claude/` and commits/pushes nothing, but the rebase above updates the sync repo (`~/claude-nomad/`) first.    |
| `--full-scan`      | Ignore the per-host push manifest and rescan all transcripts, then rewrite the manifest on success. Use after a gitleaks upgrade, after editing a gitleaks config file, after a push that stopped partway (it copies every session on this machine into the sync repo again, except those another machine continued and pushed, and drops what the stopped push left there uncommitted for sessions that are gone here, as long as the project is mapped on this machine and its folder under `~/.claude/projects/` is still there and is not a link), or when in doubt. Composes freely with `--dry-run` and all resolution modes. |
| `--redact-all`     | Redact all findings non-interactively (backup written first) without a TTY. Does not auto-Allow findings. After redaction re-stages and re-scans; aborts with the session-aware FATAL if any finding survives. Mutually exclusive with `--allow*`; cannot combine with `--dry-run`. See [Recovery flows](/claude-nomad/recovery/). |
| `--allow <rule>`   | Append the fingerprint of every finding whose gitleaks rule id matches `<rule>` to `.gitleaksignore`, re-stage, and re-scan. Proceeds only when no finding survives. Never skips scanning. No TTY required. Mutually exclusive with `--redact-all` and `--allow-all`; cannot combine with `--dry-run`. See [Recovery flows](/claude-nomad/recovery/). |
| `--allow-all`      | Append the fingerprint of every current finding to `.gitleaksignore`, re-stage, and re-scan. Proceeds only when no finding survives. Never skips scanning. No TTY required. Mutually exclusive with `--redact-all` and `--allow`; cannot combine with `--dry-run`. See [Recovery flows](/claude-nomad/recovery/). |

## `sync`

`nomad sync [--dry-run] [--verbose|--all|-v]`

The recommended everyday command: pulls first, then pushes, under a single lock, so you never
have to reason about which one to run first. The pull half is the same retain-merge overlay
`nomad pull` runs (local-only work is kept, a diverged extras file is kept local with a warning),
so it is safe to run first; the push half then reconciles everything local, including any
local-only sessions and diverged extras files the pull half just retained, to the remote. The one
exception is a `.claude` extra: a real sync's pull half backs up a diverged file there and takes
the repo copy (`--dry-run` only warns), so run `nomad push` first if you edited one.

On native Windows the pull half also mirrors your shared-config copies into the repo before it
fetches, and removes a file you deleted from a shared directory from the repo the same way (see
[`pull`](#pull) below), so pulling first cannot overwrite an edit, or resurrect a deletion, you have
not published yet. Under `--dry-run` that mirror and removal pass is skipped along with every other
write.

Output is compact by default, matching `nomad doctor`: a run prints its `sync on host=<HOST>`
header, then a single Sync summary composed from the run's outcome, not the full status tree.
Pass `--verbose` (or `--all` / `-v`) to also print the full merged status tree (on native Windows a
leading `Symlinks` section naming what the pre-fetch mirror captured and what it removed, then
Settings, Global config, Sessions, Extras, and Leak scan, as applicable) before the summary, the
same tree every `nomad sync` run used to print unconditionally.

Sync first checks that your sync repo is private, the same way [`push`](#push) does. If GitHub says
it is not, sync stops before the pull half, so nothing changes in `~/.claude/` or in the repo.

A pull-half failure (for example a wedged repo) stops the run immediately; no push is attempted. Run
`nomad pull --force-remote` to recover, then re-run `nomad sync` (`sync` itself has no
`--force-remote` flag; that recovery stays on the low-level `pull` command). A push-half failure
after a successful pull reports `pull: applied, push: failed (<reason>)` and exits non-zero; there
is no rollback, since the pull half already retained everything and made local state strictly better
than before. A run where neither half changed anything
prints a single compact `already in sync` line. If the pull half refused to overwrite `settings.json` (see [`pull`](#pull)), the run never
claims to be in sync: the Sync summary reads `settings.json not written` and the run exits 6. If the
sync repo holds commits that never reached the remote (for example a push interrupted mid-run), the
run does not claim to be in sync either; the Sync summary adds a `sync repo has unpushed commits`
note instead. A run where the pull half retained diverged extras or local-only sessions and the push
half then reconciled them still exits 0, with the push row's own parenthetical naming how many items
were reconciled (this is treated as resolved work, not a standing problem). If `nomad push`'s secret
scan finds something mid-sync, the same interactive Redact/Allow/Drop/Skip menu you would see from a
plain `nomad push` opens; recovery behaves identically either way.

`--dry-run` previews both halves: the pull preview renders first, then a one-line note that the
push preview below is computed against pre-pull state (a real sync runs the push half after the
pull half has already applied, so its staging set can differ slightly), then the push preview.
Both previews are the same ones `nomad pull --dry-run` and `nomad push --dry-run` render, so the
pull preview also surfaces the wedged-repo check and the diverged-extras warnings.

What this means for you: a dry run never touches `~/.claude/` and never commits or pushes
anything, but it is not a completely offline, zero-effect command. Like `nomad pull --dry-run`
and `nomad push --dry-run`, it contacts the remote and brings your sync repo
(`~/claude-nomad/`) up to date with it first. That is deliberate: a preview computed before
fetching would describe the state you are about to leave rather than the changes a real sync
would apply.

`nomad push` and `nomad pull` remain available as lower-level commands for cases `sync` does not
cover, such as `--force-remote` wedge recovery or the non-interactive leak-resolution flags
(`--redact-all`, `--allow`, `--allow-all`, `--full-scan`).

| Flag                     | Description                                                                     |
| ------------------------ | -------------------------------------------------------------------------------- |
| `--dry-run`              | Stack the pull preview then the push preview; acquires the lock. Writes nothing to `~/.claude/` and commits/pushes nothing, but both halves fetch and rebase the sync repo first so each preview reflects the remote (same contract as `pull --dry-run` and `push --dry-run`). When GitHub says the repo is not private, it says a real run would be refused, still shows both previews, and exits 1. |
| `--verbose`, `--all`, `-v` | Print the full merged status tree before the Sync summary; default output is the summary alone. |

## `drop-session`

`nomad drop-session <id>`

Surgically unstage every `shared/projects/*/<id>.jsonl` and the sibling `shared/projects/*/<id>/`
subagent directory from the staged tree of `~/claude-nomad/`. Idempotent; the local
`~/.claude/projects/<encoded>/<id>.jsonl` and `<id>/` tree are preserved. See
[Recovery flows](/claude-nomad/recovery/).

## `adopt`

`nomad adopt <name> [--dry-run]`

Back up, then move a pre-existing `~/.claude/<name>` directory into `shared/<name>`, recreate the
symlink so this host keeps working, and stage the result for push. `<name>` must already be listed
in `SHARED_LINKS` or in the `sharedDirs` field of `path-map.json`; adopt is a mover, not a config
editor, so it never writes `path-map.json` itself. A credential-shaped `<name>` is refused
outright, before the membership check and before `--dry-run` takes effect: `.env`, `id_rsa`,
`credentials`, `*.pem`, `*.key` and similar shapes stop the command with an error and exit code 1,
since adopting one would move a secret into the sync repo. On native Windows adopt recreates the
name as a real copy instead of a symlink (the win32 copy-sync modality). There, a name whose
`shared/<name>` counterpart already exists and resolves to something real is reported as already
adopted and skipped (with a `nomad pull` hint to refresh the local copy), where macOS, Linux, and
WSL2 would refuse with a would-clobber error. If that counterpart is there but does not lead to
anything usable, either because it points at content another host shared that never reached this
one, or because it could not be read at all, adopt now stops with an error naming the entry and
exits 1, rather than the older behavior of reporting it already adopted and pointing you at a
`nomad pull` that could not have fixed that state either. If the entry does not resolve, remove it
from the sync repo or restore what it points at, then run `nomad adopt <name>` again. If it could
not be read, check its permissions in the sync repo before you rerun the command. On macOS, Linux,
and WSL2, a `shared/<name>` that is still the empty starter content from `nomad init` is replaced
rather than refused. Otherwise the would-clobber refusal says which of those three it found, so it never claims
there is content in the way when all it saw was a pointer leading nowhere, or a path it could not
read. The same state is also called out, on every platform, when your local `~/.claude/<name>` is
already a symlink into the sync repo: adopt used to report a plain already-adopted success there
too, and now prints a warning saying the link is broken, or, when the sync repo entry could not be
read at all, that it could not tell whether the link works. A symlink with no `shared/<name>` in the
repo behind it at all is called out the same way, since a link the sync repo has no counterpart for
is not adopted either: remove `~/.claude/<name>` and run adopt again, or run `nomad pull` if another
machine already shares the name. It still exits 0 in all three cases, since it is reporting rather
than writing and nothing is silently lost. The warning goes to standard error with the same warning
marker `nomad push` and `nomad doctor` use for that state, so all three surfaces are greppable the
same way. If that copy cannot be written, because another program has the path open or its
permissions block it, adopt stops with an error naming the path and exits 1. The content itself is
not lost: it is already in `shared/<name>`, and staged unless the same error also reports that
staging failed. Run `nomad pull` to recreate the local copy before your next `nomad push`, because a
push copies the local name back over `shared/<name>` first, so publishing while the local copy is
missing is what would undo the adopt. If the error says a partial copy is still at the path, hold
off on `nomad sync` too, since it pushes in the same run: pull on its own first, and check it does
not warn about that name again, because a pull that still cannot read the path warns and carries on
rather than stopping.

Three earlier steps can fail the same way. The first is the snapshot adopt takes before it moves
anything, which fails when the backup cache cannot be written. Adopt stops there and exits 1:
nothing has been removed from `~/.claude/` and nothing has been written to the sync repo. A partial
snapshot may be left behind in the backup cache, which is harmless, and `nomad clean --backups`
prunes it.

If the copy INTO `shared/<name>` fails, nothing has been removed from `~/.claude/`: adopt clears
whatever partial copy reached the repo and asks you to run the command again once the path is
readable. Should it report a partial `shared/<name>` it could not clear, remove that one yourself
before re-running. On macOS, Linux, and WSL2 adopt would otherwise turn the re-run away with the
would-clobber error. On native Windows removing it matters more, because there a name whose
`shared/<name>` exists is reported as already adopted, so the re-run would claim success over a
half-copied fragment, and the `nomad pull` that reply suggests would copy that fragment over the
local directory this failure left whole.

If the copy succeeds but the original cannot be removed, the answer depends on the platform. On
native Windows a real local copy sitting beside a populated `shared/<name>` is exactly what an
adopted name looks like, so adopt warns, refreshes the local copy from the repo, and finishes
normally. On macOS, Linux, and WSL2 the same leftover is a real directory where the symlink
belongs, so adopt stops with an error and exits 1, having staged `shared/<name>` anyway: run
`nomad pull`, which backs that directory up and replaces it with the symlink.

When there is a real `~/.claude/<name>` to move, adopt also stops, with exit code 1 and before
anything is backed up or copied, if `shared` in the sync repo is itself a symlink. Git cannot stage
files through a symlink, and the link may lead outside the repo. Replace the link with a real
directory and run adopt again.

Before touching anything, adopt checks the whole `~/.claude/<name>` tree against two separate lists,
both in `src/core/config.never-sync.ts`. The first is a list of exact names, `ALWAYS_NEVER_SYNC`, and it
is narrower than you might expect: it holds only the credential and per-host settings files
(`.claude.json`, `.credentials.json`, `settings.local.json`, `history.jsonl`, `stats-cache.json`).
Your own folders named `plans`, `tasks`, `cache`, `sessions` or `todos` inside the directory you are
adopting are carried into the sync repo like anything else, because you asked for that directory to
be shared. The second is a list of credential filename shapes, `SECRET_FILE_PATTERNS`, which catches
`.env` and `.env.local`, `id_rsa`, `credentials`, `.netrc`, `.npmrc`, and anything ending in
`.pem`, `.key`, `.p12` or `.pfx`. Neither list looks inside a file, so a directory of your own that
happens to be spelled exactly like a credential name is refused too: that is a name collision, not a
secret it found. Both kinds are exactly what the sync repo refuses to publish, so moving them into
`shared/<name>` would only defer the failure to your next `nomad push`.

The two lists answer two different questions, and adopt uses both. Is `<name>` itself, the directory
you are pointing adopt at, safe to share at all? That is checked against the full set in
`src/core/config.never-sync.ts`, so `nomad adopt sessions` or `nomad adopt cache` is still refused as a
NAME, unchanged by any of this. Is the CONTENT inside a directory you have already chosen to share
safe to carry? That is the narrower check above, and it is what changed: a `sessions/` or `plans/`
folder inside your own `my-tools/` now adopts along with everything else.

If the content check finds anything, adopt stops before the backup and before anything is copied or
moved, so nothing on your machine or in the repo has changed; the error lists every offending path
relative to `~/.claude/<name>/`, says which of the two lists caught it, and exits 1. `--dry-run`
answers exactly the same way, with the same exit code, rather than previewing a move it would
refuse. To clear it, move those paths out of `~/.claude/<name>/` and run `nomad adopt <name>` again.
Renaming works too for a name collision, since the spelling is the whole of the match and the error
quotes the name to rename away from. It does not work for a credential filename shape, where the
extension or the whole filename is what matched, so a new name in the same shape is refused
identically.

| Flag        | Description                                                                            |
| ----------- | -------------------------------------------------------------------------------------- |
| `--dry-run` | Preview the planned backup, move, and `git add` without touching the filesystem or the git index. |

## `eject`

`nomad eject [--dry-run]`

Replace every managed `~/.claude/` symlink with a real dereferenced copy so your setup keeps
working after you delete the `~/claude-nomad/` checkout and uninstall the CLI. The set of managed
names is the union of `SHARED_LINKS` and validated `sharedDirs` entries that `nomad pull` manages
(the authoritative list is `allSharedLinks` in `src/core/config.ts`), widened with anything an older
version of nomad already linked under a looser rule. That widening is deliberate: eject
materializes what this host already has, so a name sync now refuses is still dereferenced into a
real copy rather than left as a symlink into a checkout you are about to delete. Names that are
already real files or directories are reported as skipped and left unchanged; absent names are also
skipped. A managed name that is a symlink pointing outside the sync repo's `shared/` directory is
skipped as not nomad-managed and left untouched, so eject only materializes links it owns. A
dangling symlink (the target is missing) causes the whole command to abort before any
copy is written, with a hint to run `nomad pull` first to restore the missing target. After all
copies succeed, eject deletes the records nomad keeps about this machine in
`~/.cache/claude-nomad/`, so a later setup on this machine starts fresh instead of trusting them.
`--dry-run` lists those records without deleting them. Eject then prints
a checklist of the manual steps remaining: uninstall the CLI, remove `NOMAD_HOST` and `NOMAD_REPO`
from your shell rc, and optionally delete the local sync checkout and the rest of
`~/.cache/claude-nomad/` (backups and crash reports) once you no longer need the backups in it.
`eject` never writes to the sync repo, never invokes git, and never touches
`~/.claude/projects/` (session transcripts are already real files). On native Windows there is
usually nothing to materialize: under the win32 copy-sync modality the managed names are already
real copies, so each is reported as `already a real copy (win32 copy-sync)` and only the manual
checklist remains.

| Flag        | Description                                                                  |
| ----------- | ---------------------------------------------------------------------------- |
| `--dry-run` | List what would be materialized without touching the filesystem.             |

## `capture-settings`

`nomad capture-settings [--host] [--dry-run] [--yes]`

Promote local-only `~/.claude/settings.json` keys into the shared repo so they survive the next
`nomad pull`. Use this when an external tool (such as Claude Code or GSD) added new keys to your
live settings file that are not yet in `shared/settings.base.json` or your host override. After
writing the destination file, `capture-settings` calls `regenerateSettings` so the local
`settings.json` immediately matches the updated repo state. Idempotent: when no local-only keys
remain the command exits cleanly with a message and writes nothing.

It also saves an entry added inside an object setting the repo already carries, such as a new
marketplace under `extraKnownMarketplaces` or a new field nested inside one, without changing the
entries already there. A new list item is added to the end of the repo's list. When this machine's
host file sets that list itself, a plain capture skips it and tells you to add `--host`. A `--host` capture of a list only the shared file has copies the whole list into the host file and warns that
later shared edits to it will not reach this machine.

Because the default destination (`shared/settings.base.json`) syncs to every host, the command
shows the destination and the keys it will promote and asks for confirmation before writing. Pass
`--yes` to skip the prompt; in a non-interactive shell the prompt cannot be answered, so the
command refuses to write unless `--yes` is given.

Credential- and secret-bearing keys (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
`otelHeadersHelper`, and `env`) are never promoted, so a secret placed in live settings cannot ride
into the shared repo.

When `nomad pull` stops because it found settings on this machine the sync repo does not track,
this command saves them so the next pull goes through (deleting them from
`~/.claude/settings.json` is the other way out). Use `--host` for machine-specific values, such as
absolute paths, that should not sync to every machine.

It also saves a hook this machine added under an event the repo already tracks. By default it
appends the hook to the shared hooks for that event. With `--host`, it writes that event's whole
hook list, shared entries included, into `hosts/<NOMAD_HOST>.json`, and warns that later edits to
that event's hooks in the shared base will stop reaching this machine. If the host file already
sets its own hooks for that event, or sets `hooks` to `null`, the default (non-`--host`) capture
skips saving the hook there and points you at `--host` instead. A `--host` capture over
`hooks: null` writes the hooks in its place and warns that the shared hooks for every other event
reach this machine again.

| Flag        | Description                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host`    | Write into `hosts/<NOMAD_HOST>.json` instead of `shared/settings.base.json`. Use for host-specific values (absolute paths, machine-local model preferences). |
| `--dry-run` | Show the destination file and keys that would be written without changing anything.                                                                           |
| `--yes`, `-y` | Skip the confirmation prompt. Required when running without an interactive terminal.                                                                        |

## `redact`

`nomad redact <session-id> [--rule <id>] [--dry-run]`

Rewrite the secret span across a session's local source transcripts (the main transcript plus any
subagent transcripts under `<session-id>/`), backed up to `~/.cache/claude-nomad/backup/`. Refuses
to touch a session that was modified recently (potential active session). Safe to re-run. See
[Recovery flows](/claude-nomad/recovery/).

| Flag          | Description                                            |
| ------------- | ----------------------------------------------------- |
| `--rule <id>` | Limit redaction to findings of one gitleaks rule id only. |
| `--dry-run`   | Show what `nomad redact` would change without writing anything. |

## `allow`

`nomad allow <fingerprint>...`

Append one or more gitleaks fingerprints to `<REPO_HOME>/.gitleaksignore` without going through a
push cycle. Use this to pre-record confirmed false positives so the next `nomad push` does not
prompt for them. Fingerprints come from a previous `nomad push` finding report or a
`nomad doctor --check-shared` scan; the format is `file:rule:line` (the opaque string gitleaks
emits, shown in the scan output).

Idempotent: a fingerprint already present in `.gitleaksignore` is silently skipped. All inputs are
validated up front: a single invalid fingerprint (empty, containing a newline, or over 512
characters) aborts the whole command with exit 2 and writes nothing. No flags are accepted.

See [Recovery flows](/claude-nomad/recovery/) for the non-interactive push allow paths
(`nomad push --allow <rule>` and `nomad push --allow-all`), which record fingerprints AND
re-scan in a single step.

## `clean`

`nomad clean --backups [--older-than <dur>] [--keep <N>] [--dry-run]`

Delete old backup snapshots under `~/.cache/claude-nomad/backup/`. The `--backups` flag is required.
By default (no retention flag) removes snapshots older than 14 days. A snapshot that holds nothing
is removed in every mode, whatever its age and whatever `--keep` says, since there is no content in
it to protect. Always preview with `--dry-run` first. See
[Recovery flows](/claude-nomad/recovery/).

| Flag                | Description                                                                            |
| ------------------- | ------------------------------------------------------------------------------------- |
| `--backups`         | Required: confirm backup pruning is the intended target.                              |
| `--older-than <dur>`| Delete snapshots older than this age (e.g. `7d`, `24h`). Default when omitted: 14 days. |
| `--keep <N>`        | Keep the N newest snapshots that hold something and delete the rest. Cannot be combined with `--older-than`. |
| `--dry-run`         | List the snapshots that would be removed without deleting.                             |

## `update`

`nomad update`

Update the `nomad` CLI binary from npm (`npm update -g claude-nomad`). Does NOT pull your sync data;
run `nomad pull` separately for that. Finishes with a link to the release notes for the version you
ended up on. See [Usage](/claude-nomad/usage/).

## `doctor`

`nomad doctor [--check-shared] [--check-schema] [--check-remote] [--verbose|--all|-v]`

`nomad doctor --resume-cmd <id>`

Read-only health check. Each line carries a status glyph (`✓` pass, `✗` fail, `⚠︎` warn); any `✗`
sets `process.exitCode = 1` (`⚠︎` does not). Output ends with a **Summary** section that repeats
every warning and failure and closes with a one-line verdict (`✓ healthy`, or warning/failure
counts), so the last line always answers "am I healthy?". By default the report is compact: only the
version line, the Environment repo-state line, any section carrying a warning or failure (passing
rows removed), a note when your repo's privacy was not checked, the two Windows-only info rows
described below, and the Summary are shown. Add
`--verbose` (alias `--all`, `-v`) to print the full
per-check tree, including everything that passed. The exit code is identical in both modes. Includes
a release-version staleness check (an info line says when the latest version could not be
determined, so a skipped check is not mistaken for "current"), a Hook targets check that fails (`✗`,
exit 1) when `settings.json` references a hook command whose script under `~/.claude/` is missing on
this host, a wedged-repo check that fails (`✗`, exit 1) in two cases: the sync repo is stuck
mid-rebase or mid-merge from a previous failed pull, OR the git index has unmerged entries with no
active rebase or merge (the sibling state where the operation was torn down but the index was left
stuck); both FAIL lines carry a `nomad pull --force-remote` recovery hint. A separate `⚠︎` warn
fires when an orphaned autostash entry is found in `git stash list` (a stash entry left by a
`--autostash` rebase that was interrupted before completion); the warn is non-blocking and points at
the `git stash pop` or `git stash drop` runbook. Other `⚠︎`-only checks: gitleaks version drift; on
a private GitHub repo, re-enabled Actions; optional-dependency presence (`gh` and the curl-or-wget
HTTP fetcher); a backups-cache size/count nudge toward `nomad clean --backups`; an ESM/CommonJS
hook-scope mismatch; a Node-engine floor check; a hook command that runs a Node script under a
synced (symlinked) directory without `--preserve-symlinks-main`; a denylisted path git already tracks under `shared/` (a `git ls-files` walk filtered through the same never-sync check the push gate and the pull-side backstop use, naming the path, the segment that matched, and the `git rm --cached` that stops tracking it while leaving the file on disk; a committed path is invisible to that backstop, which reads `git status` and so reports changes rather than contents); and, when `NOMAD_HOST` is unset on
a repo that already configures other hosts, a hostname-derived host key that matches neither a
`hosts/<NOMAD_HOST>.json` override nor a path-map entry (the silent-misalignment nudge: per-host
settings and session sync key off this label, so set `NOMAD_HOST` to the label this host should use
when the warning fires; a single-host or fresh repo stays silent). The Environment section prints an
informational sync-modality row (`symlink (posix)` or `copy-sync`). On native Windows that row also
names when a local edit reaches the repo (the next pull or push, since the host-side and repo-side
files are distinct there) and is kept in the default compact view; the posix row stays verbose-only.
On native Windows, the per-name shared-link row (the same one covering `CLAUDE.md`, `commands/`,
`rules/`, and any `sharedDirs` entries) also byte-compares the real copy against its `shared/`
counterpart and warns (`⚠︎`, exit code untouched) with the diverging files listed when it has
drifted, instead of reporting it healthy on presence alone; a matching copy still reads `✓`. Paths
the mirror will never sync (now the narrower credential and per-host-settings floor) are thrown out
of that comparison rather than reported as drift, since no command could reconcile them; when any
were excluded, the passing row carries a dim `(N never-synced path(s) not compared)` note under
`--verbose`. On native Windows, a real local copy the sync repo does not carry (never published,
since `nomad push` no longer creates a repo counterpart on its own) gets its own info row naming
`nomad adopt <name>`; it never fails the check and, unlike other informational Links rows, it stays
in the default compact view, so you see it without `--verbose`. On native Windows, when a real
local copy sits beside a `shared/<name>` counterpart that leads nowhere, doctor now warns and names
the broken repo pointer, instead of the older behavior of reporting the name as never published and
pointing you at `nomad adopt <name>`, a command that now refuses that exact state. On every
platform, when your local entry is missing entirely, or your local symlink into the sync repo is
itself broken, and the repo's own `shared/<name>` pointer also leads nowhere, doctor now warns that
`shared/<name>` does not resolve and that there is nothing to restore from either side. This
replaces two older lines that no longer fit that state: one saying the name was simply never shared,
and one saying the dangling local symlink was stale and safe to remove, neither of which named the
real problem, that the repo's own copy is unusable too. When the repo's entry cannot be read at all,
rather than pointing nowhere, doctor now says exactly that and points you at its permissions, where
it used to report the name as never shared, on a quiet informational line the default view hides. On
macOS, Linux, and WSL2, when a real file or directory sits at `~/.claude/<name>` where a link into
the sync repo belongs, the failing row only tells you to run `nomad adopt <name>` when that command
could actually help. When the sync repo entry is unusable it names the entry to clear up first,
since adopt would refuse. When the sync repo entry already holds content, adopt refuses for a
different and deliberate reason, that it will not choose between two copies of the name that have
drifted apart on different machines, so the row says so and names both ways out: compare the two,
then either remove the local copy and run `nomad pull`, or remove the repo entry and run `nomad
adopt <name>`. Either direction discards one copy, which is why nothing does it for you. Native
Windows reports the same situation through its own copy-model rows, which list the files that
differ. All of these are failing rows, so they do set the exit code; the warning rows above leave it
untouched, so a script that only checks the exit code should still read those lines. If the sync repo
entry is still the empty one from `nomad init`, pull keeps your own files, so doctor only warns and
names `nomad adopt <name>` as the way to share them. A CRLF-guard
check on every platform warns when the sync repo has no `.gitattributes` `* -text` line (the wording
names whether `core.autocrlf` is actively converting, explicitly `false` on this host, or unset). On
native Windows two further warn-only rows check long-path support (`git config core.longpaths` and
the OS `LongPathsEnabled` registry value), since deep encoded session paths under
`~/.claude/projects/` can exceed the legacy 260-character `MAX_PATH`; the gitleaks-missing install
hint also switches to `winget`/`scoop` there. The Path map section lists both the projects mapped
for this host and any local project directories with no path-map entry (what `nomad push` counts as
"unmapped"; they are left alone in both directions). Both lists show only with `--verbose` (`-v`).

| Flag                | Description                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--resume-cmd <id>` | Print a host-local `cd ... && claude --resume <id>` line for a session. Used on its own, not with other flags. See [Usage](/claude-nomad/usage/).                                                                                         |
| `--check-shared`    | Read-only gitleaks preflight: stages the session transcripts a `push` would publish into a temp tree and scans them, failing (`✗`, exit 1) per affected session. Skips with a `⚠︎` when gitleaks is not on PATH. Also runs two separate, WARN-only advisories (`⚠︎`, exit code untouched) over content already committed to the sync repo: `memory/*.md` files and `shared/skills/**` files, both pointing at the push-recovery Redact step; a latent memory or skill secret never fails this check. See [Recovery flows](/claude-nomad/recovery/). |
| `--check-schema`    | Read-only: fetches the live Claude Code settings schema and settings reference docs and lists any `~/.claude/settings.json` key documented by neither the schema nor the settings docs. Non-fatal and offline-tolerant: skips with a `⚠︎` when neither curl nor wget is available or the schema is unreachable, and checks against the schema alone when the docs page is unreachable or no longer parses. |
| `--check-remote`    | Read-only: verifies `origin/main` has `shared/` and a valid `path-map.json`. Reads the locally cached remote-tracking ref (no network required when the ref is already cached); skips with a `⚠︎` when the ref is unavailable or `git` is not on PATH. Non-fatal in all cases. |
| `--verbose`, `--all`, `-v` | Print the full per-check tree, including passing checks. Without it, `doctor` shows only checks that need action plus the Summary verdict. `--check-shared` / `--check-schema` / `--check-remote` sections always render in full when their flag is set, in either mode. |

### Output details

The version-check emits a warning when the local install is behind the latest upstream release,
and a pass line when current. It silently skips on network failures.

The Hook targets check reads the live `~/.claude/settings.json` `hooks` block and fails (`✗`,
exit 1) when a hook command points at a script under `~/.claude/` that is missing on this host
(the freshly configured-host symptom that motivated syncing `hooks/`). It deliberately skips any
command it cannot resolve to a `~/.claude/` path (bare binaries like `jq`, unresolved env vars),
so it never false-fails on a command that does not reference a local script.

The preserve-symlinks check (`⚠︎`-only) catches a hook that would crash on every session start:
when a hook command runs a Node script that lives under one of the directories claude-nomad
symlinks into `~/.claude/`, Node resolves the script into the sync repo, and any
`require('../...')` of a `~/.claude/` neighbor breaks with `MODULE_NOT_FOUND` (see the
[FAQ](/claude-nomad/faq/) for a real-world walkthrough). The warning line names the fix: add
`--preserve-symlinks-main` to the hook command in `shared/settings.base.json`. It is deliberately
conservative: only clear `node <script-under-symlinked-dir>` shapes are flagged, and a bounded,
never-executed peek at the script's first 64 KB suppresses the warning when the script's relative
requires all resolve (or it has none), so self-contained hooks stay silent.

Two further warning-only drift checks run in `nomad doctor`. The gitleaks version-drift line fires
when the local gitleaks major.minor differs from the CI-pinned `GITLEAKS_PINNED_VERSION` (gitleaks
rule and allowlist behavior tracks the minor line, so a patch-only difference stays as a pass),
and is silent when gitleaks is not on PATH. The Actions-drift line (carrying a
`gh api --hostname github.com -X PUT repos/<owner>/<repo>/actions/permissions -F enabled=false` remediation hint) fires
when origin is a private GitHub repo that is gh-authed with Actions re-enabled, complementing
the auto-disable that runs on `nomad init` (see [Quickstart](/claude-nomad/quickstart/)); it is silent on every
prerequisite miss (non-GitHub origin, `gh` unauthed, public repo, or Actions already off).

The repo privacy check asks GitHub, through `gh`, whether each repo your pushes go to is private. It
fails (`✗`, exit 1) when one is not. Until you make it private, `nomad push` and
`nomad sync` refuse to run; `nomad pull` still works. When it cannot check (`gh` is missing, logged out or
offline, or the repo is not on `github.com`, which includes an SSH host alias), an info line says so
and the exit code does not change. Push says nothing in that case.

The settings merge-drift check (`⚠︎`-only, never exit 1) runs in the Settings section of
`nomad doctor` immediately after the host-overrides row. It recomputes the same
`deepMerge(shared/settings.base.json, hosts/<NOMAD_HOST>.json)` that `nomad pull` would write,
then deep-compares the result against `~/.claude/settings.json`. A `⚠︎` warning fires when
merged keys are missing from the live file, the signature of an external
writer (for example a Claude Code onboarding flow) silently clobbering `settings.json` and
dropping managed keys; the fix is `nomad pull`. A second warning fires when a key is present on
both sides but its value diverged: this is genuinely ambiguous (the repo or your local file could
be the newer one), so the hint points at `nomad diff` to inspect, and notes that `nomad pull` would
overwrite local with the repo while editing the base/host file keeps the local value. The
comparison normalizes node launcher paths first, so a hook that differs only by a bare `node`
versus an absolute `/.../bin/node` (host-specific churn an installer writes) does not register as
drift. A separate info line lists local-only keys
absent from the merge as promotion candidates for `shared/settings.base.json` or
`hosts/<NOMAD_HOST>.json`, since those are typically transient state written between pulls (for
example notification toggles), not an error; when this host has no `hosts/<NOMAD_HOST>.json` at
all, that info line is withheld because the host-overrides row above it already flags the same
keys as a failure. A local-only key that nomad itself wrote on an earlier pull, and that the repo
has since dropped, gets a `⚠︎` warning instead, shown with or without a host file: the next
`nomad pull` removes it, which is what you want if it was removed from the repo on purpose. To keep
it on this machine only, run `nomad capture-settings --host`; a plain `nomad capture-settings`
would put it back in the repo for every machine. If other local-only keys are present too, the
pull refuses until those are captured or deleted, and the warning says so. With no host file, the
failure row names ordinary keys but only counts credential and host-local ones. A `⚠︎` warning
also fires when `hosts/<NOMAD_HOST>.json` exists but does not parse, since `nomad pull` would stop on that file. The check reports key names only and never
leaks values. It skips with a `ℹ︎` when `settings.json` is absent or when
`shared/settings.base.json` is absent or unparseable; a malformed `settings.json` is skipped
silently, since doctor's settings load already fails (`✗`, exit 1) on the same file.

Also in the Settings section, a one-time info line (never a warning, never exit 1) appears while the
committed `shared/settings.base.json` still holds gsd-owned hook entries (commands whose script
basename starts with `gsd-`). GSD manages those entries per host, so nomad filters them out of the
generated `settings.json` on pull and rewrites the committed base to drop them on the next real
`nomad push` (backed up first, idempotent, never on pull or `--dry-run`). The note resolves itself
once the base is clean. See [GSD-aware sync](/claude-nomad/gsd-aware-sync/) for the full picture.

## Global flags

`nomad --version`

Print the installed CLI version as bare semver to stdout; exits 0. Used by the npm-publish smoke
test and useful for ad-hoc upgrade checks.

## Exit codes

Every `nomad` subcommand exits with one of a small set of codes, so a script or cron wrapper can
branch on `$?` without parsing stderr text.

| Code | Name             | Meaning                                                                                                                                                                    |
| ---- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success          | Completed successfully.                                                                                                                                                    |
| 1    | Generic failure  | Unclassified failure; the default for any error not covered below.                                                                                                         |
| 2    | Usage            | Bad argv: an unknown subcommand, an unknown flag, or a malformed flag value.                                                                                               |
| 4    | Conflict         | The sync repo is wedged (e.g. an unresolved rebase) and needs manual git resolution.                                                                                       |
| 5    | Leak blocked     | gitleaks confirmed a secret in the staged tree and the push was aborted.                                                                                                   |
| 6    | Settings blocked | Pull (or the pull half of `nomad sync`) found settings on this machine that are not in the sync repo, so it did not write your settings file.                              |
| 130  | Interrupted      | You pressed Ctrl+C at an interactive prompt, so nomad stopped without finishing.                                                                                           |

A run skipped because another nomad process already holds the lock also exits 0: this is an
intentional no-op skip, not a failure, so a backgrounded shell-rc or cron invocation never raises a
false alarm from a concurrent run. Value `3` is reserved for future use.

## Crash reports

When `nomad` hits an unexpected bug it prints a short "this looks like a bug" banner (with a link to
the issue tracker) instead of a raw stack trace, and writes a bounded, redacted report to
`~/.cache/claude-nomad/crash/`. The exit code contract is unchanged: an unexpected crash exits `1`,
a documented failure keeps its own code. A prompt you cancel yourself is not a crash: it exits `130`
and writes no report.

- **Local only, never uploaded.** The report is written owner-readable-only under your cache dir and
  nothing is transmitted anywhere; you choose whether to attach it to an issue.
- **Two-layer redaction.** A structural scrub (home directory to `~`, hostname to a placeholder)
  always runs, followed by a best-effort gitleaks secret scan, the same redaction nomad uses for
  session transcripts.
- **Fail-safe without gitleaks.** If gitleaks is absent, the structural scrub still applies and the
  report is still written, with a note that the secret scan did not run, so review it before sharing
  publicly.
- **Bounded contents.** Only the nomad version, the command you ran (bounded, including any flag
  values), the error name and message, a trimmed stack, the platform, the Node.js version, and a
  timestamp. No environment dump, no file contents.
- **Self-pruning.** The crash directory keeps only the most recent reports and prunes older ones
  automatically. There is intentionally no `nomad clean` flag for it.
