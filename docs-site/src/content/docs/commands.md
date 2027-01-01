---
title: Commands
description: Full CLI command reference for claude-nomad.
---

Each section below shows how to run a command, what it does and which flags it takes.

## `init`

`nomad init [--repo <name> | --remote <url>] [--snapshot] [--keep-actions]`

Create a private GitHub repo with `gh`, set it as `origin`, disable Actions, and scaffold `shared/`,
`hosts/`, `path-map.json` and a `.gitattributes` that stops Git from changing line endings between
hosts. It does not commit or push, so run `nomad push` afterward. The repo is named
`claude-nomad-config` unless you pass `--repo`.

`gh` must be installed and logged in, unless you pass `--remote <url>` to use your own repo on any
Git host. `init` never overwrites an existing scaffold.

If `~/.claude/` already holds config, an interactive `init` offers to seed the repo from it. Decline
to keep the empty scaffold. A non-interactive shell skips the question; share your files later with
`nomad adopt` (on native Windows, `nomad push` shares them). See
[Quickstart](/claude-nomad/quickstart/) for privacy details.

| Flag | Description |
| ---- | ----------- |
| `--repo <name>` | Name the private repo `<name>` instead of `claude-nomad-config`. |
| `--snapshot` | Copy this host's `~/.claude/` into `shared/` and its `settings.json` into `hosts/<NOMAD_HOST>.json`. The originals are not changed. `settings.json` is copied as it is, so take secrets out of `env` first. |
| `--remote <url>` | Use your own empty, private repo on any Git host as `origin`. Refuses a remote that already has branches, and cannot be combined with `--repo`. For a `github.com` repo, nomad stops if `gh` says it is not private. For another host, or without `gh`, it cannot check and reminds you to make the repo private. See [Using a Git host other than GitHub](/claude-nomad/quickstart/#using-a-git-host-other-than-github). |
| `--keep-actions` | Leave GitHub Actions on, for example when an org policy already covers them. |

## `pull`

`nomad pull [--dry-run | --force-remote] [--take-synced]`

Fetch the sync repo and apply it to this machine: symlinks (real copies on native Windows),
`settings.json`, sessions and the per-project extras you opted into.

Pull keeps your local copy of:

- sessions that exist only on this machine, and sessions that grew here since your last push
- a `.planning/` file or a project's root `CLAUDE.md` that you edited here and that differs from the
  synced copy (it warns you; push to reconcile). Without a record of the last sync, nomad cannot tell
  an edit from an old copy, so it keeps every one that differs and suggests `--take-synced` first
- a `.planning/` file with changes you never sent that is a link or a folder in the sync repo (it
  warns you and says what to do)
- a session or memory file that is a link or a folder in the sync repo, and a folder that is a file or
  a link there (it warns you and says how to take the synced version)

If you did not edit such a `.planning/` file or root `CLAUDE.md` since it was last in sync here, pull
takes the version of the other machine. It also removes a `.planning/` file that was deleted from the
sync repo, unless a `.gitignore` in your `.planning/` hides it. It names these files, up to ten and a
count of the rest, and saves the old ones in the backup folder first. `--dry-run` names them too, and
so does `nomad diff` for changes this machine has already fetched. It does not take an older version
that is in the sync repo again; see
[push](/claude-nomad/commands/#planning-files-and-a-root-claudemd).

In your own skills in `~/.claude/skills`, pull also keeps the files you changed or added here and
did not send yet, and names them. The next push sends them, and the push half of `nomad sync` does
so right away. If another machine changed or deleted such a file too, pull says so. To take the
other version, move your file out of the skill and pull again before you push.

Pull takes the synced version of a skill file in these cases, after saving yours in the backup folder:

- Nothing was synced on this machine yet, its first pull did not finish, or nomad's record of the last
  sync is missing or damaged.
- Both machines changed a `.gitignore`.
- Yours is a text the file already had in the sync repo, for example because you undid a change or put
  back a backup. nomad cannot tell it from an old copy, and does not name it. To go back to an older
  text on purpose, push before you pull.
- You only changed whether the file is executable. Pull does not name it.
- You added a link, or turned a file into a folder or a folder into a file or link.
  The same goes if another machine did that and you edited a file there.
- Git changes the file when it stores it, as with git-crypt, Git LFS or another filter, or did so at
  the last sync.
- It is in a `.git` folder.
- It is a system file such as `.DS_Store`, is in `__pycache__`, or is new and hidden by a Git ignore
  rule outside your skills folder. Pull does not name it.
- nomad cannot read all older versions, as the sync repo on this machine is a shallow clone or its Git
  history cannot be read.

If nomad cannot find out which skill files you changed, for example because the disk is full, pull
stops before it changes anything in `~/.claude`.

A project's `.claude` and project memory files work differently: pull takes the synced version. A
file you changed here is replaced, and in `.claude`, a file the sync repo does not have is removed,
even if you only just added it. If an earlier push did not go out, the version of that push counts as
the synced one, and pull says so first. Pull saves what was there in
`~/.cache/claude-nomad/backup/<timestamp>/` first. To keep your changes, push before you pull. A
session or memory file that the last commit of the sync repo on this machine does not have, such as
a private one, stays as you edited it, except a `.gitignore`. With `--dry-run`, pull names these
files.

Pull warns about each `.claude` file whose content differs from the sync repo. It also names the
files in skills and `.claude` that it replaced or removed although you had changed them here and
never sent the change, even if it then stops because of an error. [Some files go
unnamed](/claude-nomad/when-copies-differ/#what-nomad-does-not-name).

When another machine deleted a whole skill or everything in a project's `.claude`, and you pushed
before pulling, pull names up to ten of the files it removes and counts the rest. If you
changed a synced file of a skill in `~/.claude/skills`, pull keeps the whole skill and says so, and
the next push sends it again. If you only added files to it, pull removes the skill, after saving it,
and names one of the new files and the backup folder. It does the same, and names an edited file, if
the skill has a `.git` folder or another machine's `.gitignore` hides your edits. It always removes a deleted skill in a
project's `.claude`, and names one of the files you changed or added there. `nomad diff` and
`--dry-run` do not list removals.

If you ran `git add` in the sync repo and then changed or deleted the file, Git has a second, staged
version of it. Git drops that version when the pull brings new commits, also with `--dry-run`. If it
also differs from your last commit, pull first saves it to
`~/.cache/claude-nomad/backup/<timestamp>/repo-staged/`, and names the file. The exception is a
version that a refused push had staged before and that you staged again: an ordinary pull takes it
for nomad's own and does not save it. Recovery of a stuck sync repo with `--force-remote` does save
it.

If a pull stops early, files you had deleted before it can come back. Delete them again after a pull
that finished.

Pull never removes or replaces a file that exists only here and that a `.gitignore` inside one of
these folders hides, nor one in skills or `.claude` that nomad never syncs, such as `.env` or
`settings.local.json`. The same goes for shared folders on native Windows. If another machine changes
that `.gitignore` so the file would show, pull leaves that change out and tells you how many files
it concerns. To take the new version, move or delete those files and pull again. A folder with such a
private file also stays when another machine puts a link or a file in its place, and pull says so. To
take the link or file, move or delete the private files and pull again before you push: `nomad push`
sends the other files of the folder in its place, and names that.

If a `.gitignore` in your skills or in a project's `.claude` is missing here, pull
[puts it back](#private-files-in-shared-folders) and keeps the files it hides.

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Preview symlinks, the `settings.json` diff, sessions that would be overwritten or kept, extras and warnings. Takes the lock and updates the sync repo first, so the preview matches the remote. Writes nothing to `~/.claude/`, apart from what that update changes in [linked shared folders](#private-files-in-shared-folders). Exits 0 even when a real pull would stop because of your settings. |
| `--force-remote` | Recover a stuck sync repo, then pull. **Stuck mid-rebase or mid-merge:** aborts it, parks your unsent commits on a `nomad/stranded-<ts>` branch and resets to `origin/main`. This undoes uncommitted changes, including edits in your own `sharedDirs` folders. Pull saves those files to the backup folder first, and names the ones that git changed or removed. It also saves and names staged versions that differ from the file on disk and from your last commit. Refuses if most other shared config differs from the remote. **Unmerged files with nothing in progress:** clears the index and keeps your files. Staged versions that differ from the file on disk and from your last commit are saved and named. If any of them still hold conflict content, it stops with exit code 4 and names them; resolve them, then pull again. If the repo is not stuck, or nomad cannot tell, it says so and pulls normally. Cannot be combined with `--dry-run`. See the [FAQ](/claude-nomad/faq/#state-1-stuck-mid-rebase-or-mid-merge). |
| `--take-synced` | Replace every `.planning/` file and root `CLAUDE.md` that differs with the synced version, in all your mapped projects. See [below](#take-the-synced-versions). Goes with either of the other flags. |

### Take the synced versions

Use `nomad pull --take-synced` on a machine that you have not synced for a long time, when your other
machines have the right versions. It is an ordinary pull that also replaces the `.planning/` files and
root `CLAUDE.md` files that differ, **even ones you edited here**. To see their names first, add
`--dry-run`: it replaces none of them.

- **You get your copies back from the backup folder.** Pull saves each file first, and names every file
  it replaced and the folder with the copies. If it cannot save a copy, it does not replace the file.
- **Files that are only here stay.** If a file was deleted from the sync repo and you did not edit it, the
  pull that brings the deletion can remove it, as any pull does, and names it. After a `--dry-run` it
  may stay instead. Of the files that stay although the sync repo had them once, pull names up to ten
  and counts the rest, because your next push sends them again. Delete the ones you do not need first.
- **Private files are not replaced because of this flag.** If a `.gitignore` in `.planning/` hides a file
  that differs, pull leaves it and names it. It also keeps the `.gitignore` files that such a file needs,
  even if they were changed or deleted in the sync repo. Your next push sends such a `.gitignore` again,
  so its rules apply on your other machines too. That push may also send a file that pull named like
  this, as the sync repo has or had one with that name. Move private files out of `.planning/` before
  you push.
- **A few hidden files are replaced by every pull**, also without the flag: one you did not change since
  it was last in sync, one that an earlier pull left cut off, a link, one whose name differs only in
  upper and lower case or in how an accent is stored, and one that was synced before and is a folder or
  a link in the sync repo now. With the flag, pull names them with the others and saves a copy.
- **If another machine adds a file with the name of a private file here,** pull stops before it replaces
  anything, and says what to do. Use `--take-synced` again for the pull after that.
- **Links are not followed.** A `CLAUDE.md` or `.planning/` file that is a link here is replaced, and what
  it led to does not change. If the synced `CLAUDE.md` is a link, or yours is a folder, yours stays and
  pull names it.
- **Everything else works as in any pull.** So your changes in your own skills stay. `nomad sync` does
  not have this flag. Once the pull is done, you can go back to `nomad sync`.

### Shared config on native Windows

On macOS, Linux and WSL2, shared config is symlinked, so an edit is already in the sync repo. On
native Windows it is a real copy. Before it fetches, pull copies your edits and deletions into the
sync repo and lists them in a `Symlinks` section, as `captured` and `removed` rows. They go out with
your next push, through the same secret scan as everything else. The repo's copy of a deleted file
is backed up first.

- **Deletions need a record.** Pull only removes a repo file that nomad knows this machine had. The
  first pull after upgrading from a version without that record can bring a deleted file back once;
  delete it again.
- **Never copied:** your Claude login and credential files, per-host settings, history and stats
  cache, and files named like a credential (`.env`, a private key, `.netrc`). The lists are in
  `src/core/config.never-sync.ts`. If one is already in the sync repo folder and Git does not track
  it, pull backs it up and removes it. If Git tracks it, pull leaves it and prints the `git` command
  that clears it.
- **Skipped with a warning:** a name that cannot be read here, or whose `shared/<name>` is a broken
  link or cannot be read. Nomad does not repair these. Remove a broken link from the sync repo or
  restore what it points to. For anything unreadable, check its permissions or close the program
  that holds it. One unreadable file makes pull skip its whole shared folder.
- **If the copy step fails**, for example because of an antivirus lock or a path that is too long,
  pull warns and carries on. Your edit or deletion stays pending. A file you had just created in a
  shared folder is the exception: the same pull removes it from `~/.claude/` after backing it up, so
  copy it back from the backup and pull again.
- **If you created a file with the same name as one the update adds**, pull stops before applying
  anything and tells you which file to move or rename. Your file is not touched.

`--dry-run` shows these rows without copying anything. When `--force-remote` resets a stuck repo,
pull skips this step, so the repo's copies replace yours. It warns you, and says where your previous
copies are.

### Settings the sync repo does not have

If `~/.claude/settings.json` has settings the sync repo does not track, pull leaves the file as it
is, lists those settings and exits with code 6, so a scheduled pull does not report success.
Everything else still updates. Save them with `nomad capture-settings` (add `--host` for values that
belong to this machine only), or delete them, then pull again.

Pull also stops for something you added inside a setting the repo already has:

| You added | Pull names it like |
| --------- | ------------------ |
| A hook | `PreToolUse hook 'python3 ~/x.py'` (the command only when it is short) |
| A field inside an object, at any depth | `extraKnownMarketplaces.<name>` |
| An item in a list | `permissions.allow["Bash(ls:*)"]` |

An edited list item counts as a new one. Reordering a list or removing an item does not stop the
pull. List items over 200 characters, and items or key names with invisible characters, are shown as
a short hash, such as `permissions.allow[item 4, a48bcc82]` or `(key 1f3a9c2e)`.

**Credential settings are the exception.** Pull never prints keys that can hold a secret (`env`,
`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`) and does not stop for
them. If the repo does not track one, pull replaces `settings.json` as usual and tells you how many
it replaced. A variable you add inside an `env` the repo already has is replaced without a message.
Keep such values in `~/.claude/settings.local.json`, which nomad never touches.

**Settings another machine removed** are removed here too, if nomad wrote them and you have not
changed them since. Pull names each one, and so does `--dry-run`. The previous file stays in the
backup folder. To tell these apart from settings you added, pull keeps a record in
`~/.cache/claude-nomad/` with names and fingerprints, not values. It is never synced. Without that
record (before the first successful pull, or after the cache is cleared), pull treats a removed
setting as one you added and exits 6.

## `diff`

`nomad diff`

An offline `pull --dry-run`: no network and no lock. It compares this machine with the sync repo
folder as it is now, and writes nothing. GSD's own hook entries are left out of the settings diff,
because a pull does not write them.

## `push`

`nomad push [--dry-run] [--full-scan] [--redact-all] [--allow <rule>] [--allow-all]`

Copy this machine's sessions, extras, skills and (on native Windows) shared config into the sync
repo, scan them for secrets, commit and push. For what happens to a file that is not the same on two
machines, see the table in [When copies differ](/claude-nomad/when-copies-differ/).

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Run the checks and the secret scan on a temporary copy. Updates the sync repo first. Commits and pushes nothing and writes nothing to `~/.claude/`, apart from what that update changes in [linked shared folders](#private-files-in-shared-folders). Exits 5 if it finds a leak or the scan gives no readable report, and 1 if the scan cannot run or GitHub says the repo is not private. |
| `--full-scan` | Scan every session again, not only the changed ones. Use it after a gitleaks upgrade or config change, after a push that stopped partway, or when in doubt. Works with all other flags. |
| `--redact-all` | Redact every finding without asking, after a backup, then scan again. Changes nothing if it finds [a copy that gitleaks does not see](/claude-nomad/recovery/#nomad-redact). Stops if a finding is left; some files can then already be redacted, and the backup has their originals. |
| `--allow <rule>` | Allow every finding of one gitleaks rule by adding it to `.gitleaksignore`, then scan again. Covers only the text found now. Stops if a finding is left. |
| `--allow-all` | The same, for every current finding. |

`--redact-all`, `--allow` and `--allow-all` need no terminal. Use only one of them at a time, and
not with `--dry-run`. See [Recovery flows](/claude-nomad/recovery/).

### Before it pushes

Push asks GitHub (through `gh`) whether your sync repo is private, and stops if it is not. No flag
overrides this. When it cannot check (`gh` is missing, logged out or offline, or the repo is not on
`github.com`), it goes ahead without a message; `nomad doctor` tells you the privacy was not
checked.

Push scans only the sessions that changed since your last successful push. The first push, a new
gitleaks version or a changed gitleaks config makes it scan all of them, like `--full-scan`. During
the scan, push ignores Git settings that could hide text from gitleaks. If a setting in the sync
repo's own Git config still stops gitleaks from reading your changes, push stops instead of pushing
them unscanned.

Removing a secret from a session does not remove it from the sync repo's Git history, so revoke the
secret too. [`nomad redact`](#redact) only finds secrets that gitleaks detects.

### Sessions

Push compares this machine's sessions, subagent files and memory notes with what your other machines
synced. The dry run tells you the same as the real push.

- **Only another machine changed a file:** its version stays, also with `--full-scan`. Your next pull
  brings it here.
- **Both machines changed it:** push sends yours, because the last push wins. nomad does not merge
  the two. It names up to ten such files, counts the rest, and prints a `git show` command that saves
  the other version of the first one to a file. For another file, change the path in that command.
- **You deleted a session here:** push removes it from the sync repo if nobody else changed it. If
  another machine did, it stays, push names it, and the next pull brings it back. To delete it for
  good, delete it again after that pull and push.

A pull or sync does the reverse: it replaces your version of a file that both machines changed,
after a backup. Only a transcript that is the synced one with lines added here stays. Push first to
send yours.

Cutting lines from a session, or putting back an earlier version of a file, is a change like any
other, and push sends it. nomad can only tell that from an old copy with its record of the last push
or pull. Without one (a new install, or the first push after an upgrade), it can take your change
for an old copy. It then keeps the version in the sync repo and names the file. Pull, make the change
again, and push.

A deletion goes out only if the session was on this machine at your last push that sent something.
Otherwise it stays and comes back on the next pull. So does a deleted `.gitignore`, always, as the
files it hides [stay private](#private-files-in-shared-folders). If none of the sessions you synced
are left in any project, push deletes [none of them](#when-nothing-is-left-in-a-folder). Without a
record of the last push, push keeps every synced session and tells you how many files that is.

A full scan also copies this machine's other sessions into the sync repo again, and clears what a
stopped push left behind for sessions that are gone here. What to know about links:

- If a project's own folder under `~/.claude/projects/` is a link or a file, a full scan stops
  before it changes any session. Put the real folder back, then push again. If the link's target is
  missing (an unplugged disk, say), an ordinary push stops too when this machine has pushed that
  project before.
- If a folder inside a project's session folder is a link (a linked `memory/`, say), a full scan
  replaces that folder in the sync repo with the link. That removes files only another machine had
  in it. Push names them like other replaced files, and backs them up first.
- The exception is a `memory/` folder that is a link to its own copy under `shared/projects/` in the
  sync repo, or such a link inside `memory/`. Push leaves both sides alone. What you change through
  the link is already in the sync repo, and the next push sends it, except for files that Git
  ignores. If the sync repo still has the folder or file, the next pull puts a real one in place of
  the link. Let the pull do that: if you put a real folder there yourself, a file you delete
  in it can stay in the sync repo and come back with the next pull.
- A link that leads nowhere, to itself or to a folder that it is in is not sent. The sync repo keeps
  what it has in that place, and push names the link unless the sync repo has the same one.
- A relative link is sent as it is, but one that leads out of the project's session folder is sent as
  a full path.

### Skills, project `.claude` and shared config

For your own skills, a project's `.claude` and, on native Windows, shared config, push sends only
what you changed or deleted on this machine since it last synced. It keeps a record on this machine
to tell:

- A file another machine added stays in the sync repo.
- A file another machine changed or deleted, and you did not touch, stays the way they left it. Push
  tells you how many there are; run `nomad pull` to get those changes.
- If you deleted a file here and another machine changed it since, their version stays.
- If you and another machine both changed a file, push sends yours. It names up to ten such files
  and counts the rest. The other versions stay in the sync repo's Git history.
- A file that a `.gitignore` in one of these folders hides stays on this machine, even if another
  machine changes that `.gitignore`. If another machine's `.gitignore` hides a file you added, push
  does not send it, and names it.
- A missing `.gitignore` does [not share the files it hid](#private-files-in-shared-folders).

Older versions of nomad left copies of such hidden files in the sync repo folder. Push and pull remove
them, also with `--dry-run`, and first save and name those without an identical file here. A version
that was synced before stays in the Git history. To find such files, run
`git ls-files -ci --exclude-standard` in the sync repo. If one holds a secret, replace that secret.

A push of version 0.71.2 or older that was stopped could leave a temporary file such as
`x.md.tmp.4711` in a session folder of the sync repo. Push and pull save, remove and name those. If
a push already committed one but could not send it, the next push takes that commit back and makes a
new one. It does not if someone else made a commit after it: push then warns, and sends the text. If
an older version already pulled one into the session folder on this machine, nomad cannot tell it
from a file of yours, and sends it: delete it there.

**A push without a pull before it never sends part of a skill.** After a pull, and in `nomad sync`,
the skill already has the other machine's changes, so push sends only the files that the pull kept,
and of those none whose change you undid since.
When you and another machine both changed the same skill and you push first:

- If neither of you removed a file, both changes are kept.
- If one of you removed files, one copy replaces the other as a whole: theirs if only their
  `SKILL.md` is new or was moved, otherwise yours. A folder without a `SKILL.md` never replaces a
  copy that has one. A link or a single file in place of the folder can.
- If you only deleted files, or put back versions that were synced before, their copy stays. Push
  names your changes that were not sent, and the next pull replaces them, after saving a copy.
- If one of you deleted the skill and the other changed or added a file in it, the skill stays, and
  push names the file. If you pull first or use `nomad sync`, a skill in `~/.claude/skills` with only
  new files goes away instead (see [`pull`](#pull)). Files in `__pycache__`, system files such as `.DS_Store`, and new files that
  Git ignores do not count.

Push your changes in a project's `.claude` before you pull or sync. A pull takes the deletion of a
skill there, and removes one that was never sent. It names such a skill if it had changes you never
sent, and keeps your version only in the backup folder. In `~/.claude/skills`, a pull keeps your
changes.

**The first push without a record** happens after you install or upgrade nomad, switch to another
sync repo, or map a project to another folder:

- Push deletes nothing, except where one copy of a skill replaces another as a whole. Files you
  deleted yourself come back on the next pull; delete them again.
- Push sends every file that differs, even if yours is the older copy, and names up to ten of those.
  For skills it recognizes old copies and leaves the newer ones alone, but a copy that replaces
  another as a whole can still remove files.
- To avoid sending older copies, run `nomad pull` once first. It replaces edits to these files that
  you have not pushed, after backing them up.

**After a pull that did not finish** (nomad was killed, a copy failed, or nomad could not save its
record), your folders can hold a mix of old and new files. Until a pull finishes, push is careful
with the folders that pull had not completed. It is as careful with all folders when nomad's record
is damaged or cannot be read:

- Files the pull updated, and files it did not get to, are not sent. The exception is a skill you
  changed that has to replace the synced copy as a whole (see above): it goes out with all of its
  files, and push names the ones it replaces.
- A file that is missing is not deleted from the sync repo, and a file that is cut off is not sent.
  A file you deleted or shortened yourself looks the same, so it stays too.
- Your other edits and new files go out as usual. Once a push has seen a file, deleting or
  shortening it goes out as well, except in `.planning`.
- If your copy of a skill would have to replace the synced one as a whole, but may lack files, the
  synced copy stays. Push names your changes in it that were not sent.
- If no pull ever finished on this machine, nomad cannot tell an edit from an old file. For project
  `.claude` files and shared config, push then sends no file that differs from the synced one. For
  skills it can tell.
- In a project's `.planning`, push only holds back files that are cut off, and those another machine
  changed and you did not edit.

Each push names, up to ten and with a count of the rest, the files that may hold a change of yours:
files that are cut off, files that were still here when that pull began and are missing now, and files
that differ on a machine where no pull ever finished. It only counts files the pull did not get to. A
file you deleted before that pull is not named and comes back. A folder that is missing as a whole is
not named either.

Run `nomad pull` to end this. It saves a copy of your files before it replaces them, and names the
cut-off `.planning` files it replaces. If push named a change of yours, make it again after that pull
and push. If nomad cannot save its record, for example because the disk is full, pull stops before it
copies the next of these folders. Before a project's `.planning` it warns and goes on instead. If
that pull is stopped before it is done, the next push can send files from there that are cut off.

A machine with an older nomad replaces these folders in the sync repo with its own copy on every
push, so upgrade all of your machines.

Edit these files in their own folders, not in the sync repo. The next push undoes a commit you made
there by hand and have not sent. It also undoes changes there that you did not commit. Push first
saves the files whose content is not on this machine or in the last synced version, except the
placeholders from `nomad init`, and says where the copies are. It names only files that are not
committed and that Git does not ignore, and saves the others without a word. After a push that
stopped on a secret, such a copy can hold that secret; `nomad clean --backups` deletes copies older
than 14 days, and `--keep 0` all of them.

`nomad sync` pulls first, so it copies such changes to this machine and then sends them. The
exception is a file in a shared folder on native Windows: if you have it here, the pull puts your
version back in the sync repo, after saving a copy.

If you ran `git add` in the sync repo and then changed or deleted the file, Git also has the older,
staged version. Push never sends that one. If it also differs from your last commit, push saves it
to `~/.cache/claude-nomad/backup/<timestamp>/repo-staged/` before Git drops it, and names the file.
If a push that was refused had staged the same content before, a later ordinary pull or push takes
that version for nomad's own and does not save it.

If `~/.claude/skills`, a project's `.claude` or, on native Windows, a shared name is missing or is a
link on this machine, push sends nothing from it and undoes unsent changes to its copy in the sync
repo. It says how many and where it saved them. A link to that copy itself is left alone.

On native Windows, a shared folder that the sync repo does not have yet stays on this machine until
you run `nomad adopt <name>`. If `shared/<name>` is a broken link or cannot be read, push skips that
name and warns you. If a file inside a shared folder here cannot be read, push stops and names it.

### `.planning/` files and a root `CLAUDE.md`

Push sends every `.planning/` file and root `CLAUDE.md` that you edited since it was last in sync
here. If you did not edit one and another machine changed it, push leaves the newer version alone,
says how many there are, and the next pull brings them. A `.planning/` file that was deleted from the
sync repo is not sent again unless you edited it.

If your edit replaces a version another machine may have changed since this machine last had it, push
names the file. It names up to ten files and counts the rest, and the message has a Git command that
shows the earlier versions. `nomad sync` does the same, and `--dry-run` says which files push would
replace.

- A pull keeps your copy of a file you edited, so the next push still names the version the pull left
  aside.
- If another machine changed a `.gitignore` inside `.planning/`, a pull keeps yours and the next push
  sends it, even if you did not edit it. The other version could send files that are private here.
- If the sync repo has an older version again, the newer one here stays: a pull keeps it, the next
  push sends it again, and both name the file. This happens when a machine without a record sends its
  old copy, as on its first run after an install or upgrade. Nomad cannot tell that from someone who
  goes back to an older text on purpose, so that is undone too. To go back for good, save the older
  text with a small change.
- After that, the two machines can replace each other's version in the sync repo on every push, and
  each says that the sync repo went back to an earlier version. To end this, upgrade nomad on all
  machines, make a small change to the file on the machine whose text you want to keep, and push
  there.
- If two machines edited the same file, the last push wins on both. The machine that pushed first
  takes the other version on its next pull, unless you touched the file there again. The same happens
  when a machine sends an old copy that was edited or never synced: a machine with newer text takes
  that copy if you did not touch the file there since its last sync. The text it had is then in its
  backup folder and in the sync repo's history. See
  [how to get it back](/claude-nomad/faq/#i-have-local-changes-to-push-and-remote-changes-to-pull-what-order-do-i-run-them-in).
- To stop syncing a `.planning/` file but keep it here, add a rule for it to `.planning/.gitignore`
  and push. Then delete the file from the sync repo with Git and push that too. It stays on every
  machine where a `.gitignore` in `.planning/` hides it. On the others, a pull removes it, but a copy
  that was edited there stays, and the next push from that machine sends it again. Until the file is
  deleted from the sync repo, it is still synced.
- A root `CLAUDE.md` that was deleted from the sync repo stays here, and the next push sends it again.
- If someone rewrote the history of the sync repo, nomad may not find the version this machine last
  had. It then treats your copy as edited.
- Push names a version only once, and says nothing about a file that only you changed.
- On the first push after an install or upgrade, nomad does not know yet which versions this machine
  had. It then sends every file that differs, even an older one, and names every version it replaces
  that this machine did not send itself. To take the newer versions instead, run
  [`nomad pull --take-synced`](#take-the-synced-versions) before that push.

### When nothing is left in a folder

Something other than you can delete `~/.claude` and make it again. So push deletes nothing from the
sync repo when none of your files are left in `~/.claude/skills` or in a project's `.claude`, or when
none of the sessions you synced are left in any project. It tells you once per folder, and once
for the sessions, with two ways to go on:

- **To get the files back,** run `nomad pull`.
- **To delete skills or `.claude` files on all your machines,** delete the folder the message names in
  the sync repo too, or only the files you want gone, then run `nomad push`. You also need this after
  you delete your only skill.
- **To delete sessions from the sync repo,** delete them in its `shared/projects` folder too, then run
  `nomad push`. Your other machines keep their copies and can send them again.

Private files and files that never sync do not count. If you add a file to the folder before you
push, push treats the missing files as deleted if it has a record of them from an earlier push or
pull. On native Windows, an emptied shared folder such as `commands` also counts as deleted.

### Private files in shared folders

On macOS, Linux and WSL2, `~/.claude/commands` and the other shared folders are links into the sync
repo. A file that a `.gitignore` hides there is not sent. If another machine removes or changes that
rule, push still keeps your file out, this time and every later time, and names it. Everything else
is sent as usual. The same goes for any other file in the sync repo folder that Git ignored until
then, and for the files push copies there: skills, sessions, memory files, a project's `.claude`,
`.planning` and `CLAUDE.md`, and shared folders on native Windows. A new file counts too, even if
you have not pushed since you made it. Push says nothing about a file that a `.gitignore` in the
same skill, `.claude` folder or native Windows shared folder on this machine still hides.

In `.planning` and in a project's memory folder, a `.gitignore` that is only on this machine protects
a file in the same way. For memory files it must be in `memory/` or another subfolder of the
project's session folder: directly in the session folder, it has no effect. Push says nothing about
such a file while the rule is here. A pull can replace a memory `.gitignore` with the one from the
sync repo. If your file is no longer hidden after that, push keeps it out, and names it at the latest
when you change it. If nomad cannot read one of these `.gitignore` files, push, pull and sync stop
and name it. As in Git, a `.gitignore` that is a link has no effect.

If a `.gitignore` in `memory/` or another subfolder of a project's session folder is missing here but
still in the sync repo folder, nomad does not take it for deleted: it can be lost together with its
folder. So deleting it does not share the files it hid. The next pull or sync puts it back. Until
then, every push keeps the files it hides on this machine and names them. To share them, run
`nomad pull` first, then empty or edit that `.gitignore` and push. If the sync repo folder does not
have it either, as can happen after you cloned the sync repo again, nomad has no rule left to go by:
write the rule again before you push.

If the sync repo has a link or a file in place of a memory folder that has private files here, pull,
push and sync stop before they copy or send anything, also for your other projects. A push would
otherwise replace that link or file, without the rule that hides your files. Files count as private if
a `.gitignore` here hides them, if one that was there once is missing now and they were never shared, or
if they are on the list of private files. If you made the folder yourself in place of a file of yours,
and a `.gitignore` here hides the private files in it, push goes on. The message names the files and
what is in their place. Then you can:

- **Keep them private:** move your folder out of `~/.claude/projects/` and run `nomad pull`. You get the
  link or file, and everything that waited goes out with the next push.
- **Share them:** edit the `.gitignore` so that it does not hide them, or make an empty one if it is
  missing. Delete any lines they have in the list that the message names, and run `nomad push`. It can
  name them once more; then delete the lines again. Run `nomad push --full-scan` after that if some of
  them were there for longer. On your other machines, your folder replaces a link. A file there stays,
  and push stops on that machine until you move it away and pull.

If a link or a file is in place of a whole project folder, `shared/projects/<logical>/`, moving yours
away does not help. Undo that change in the sync repo with Git, as the message says, or share the files.

nomad also stops if only the `.gitignore` was replaced by a link or a folder, yours is missing, and no
other rule hides the files. Then it is enough to write it again.

To remove such a memory `.gitignore` for good, delete it here and in the sync repo folder, under
`shared/projects/<logical>/`, then push. This shares the files it hid here. Your other machines keep
theirs, and a full scan there sends it back, so run `nomad pull` on each of them and delete it there
too, also in the sync repo folder if it is there again. They keep their own private files and name
them. To share one of those, delete its line in the list that push names, then run
`nomad push --full-scan`.

A private memory file can stay unsent although you shared it, for example after you cloned the sync
repo again, or if you had deleted the file and put it back. Then run `nomad push --full-scan`.

A `.gitignore` in a skill, in `~/.claude/skills` itself or in a project's `.claude` can also be lost
together with its folder. So nomad does not take a missing one for deleted. Push keeps the files it hid
on this machine and names them every time. The next pull or sync puts it back, says so, and keeps those
files. To share them, run `nomad pull` first, then empty or edit that `.gitignore` and push. This also
holds after you cloned the sync repo again, or if another machine changed or deleted the `.gitignore`
while it was missing here.

It does not hold for what was never in the sync repo: a `.gitignore` that hides itself, as `*` does, or
one, or your change to one, that no push has sent yet. If you lose such a file, write it again before
you push.

If you delete a whole skill, its `.gitignore` goes with it, and your other machines remove both when they
pull. If it was your only skill, push [keeps it](#when-nothing-is-left-in-a-folder). A private file that
turns up in the deleted skill later is a new file, and push sends it: write the rule again first.

A missing `.gitignore` can only hide more files, never fewer. If it has an exception (`!`) for a file
that another `.gitignore` here hides, pull may leave it out. Push still names the files that only the
missing one hid. To end that, write a `.gitignore` in its place yourself, then push.

To remove such a `.gitignore` for good, empty it and push. This shares the files it hid here. Then
delete it here and in the sync repo folder, and push again. Your other machines remove theirs when they
pull, unless it hides files there.
If another machine changes the `.gitignore` before that push, push, pull and sync stop with a conflict
in the sync repo and print how to go on; see the
[FAQ](/claude-nomad/faq/#state-3-conflicted-autostash-pop).

If you delete a `.gitignore` in `.planning/` that contains `*` but keep the files it hid, the next
push shares them.

The rule does not protect a file if the last commit of the sync repo on this machine already had a
file of that name when you made yours or its rule. That can be a file another machine shared and a
pull, a push or a dry run brought in. Push then sends yours, so give a private file a name that the
sync repo does not have.

Nomad keeps the names in a list on this machine, the file `.git/info/nomad-private` in the sync repo
folder:

- **To share a file,** delete its line there and push again. The message shows the full path. A line
  that ends with `/` stands for a whole folder.
- **To keep a file private without the message,** add a rule for it to a `.gitignore` again.

A push that stops, for example on a secret, leaves its new files staged in the sync repo. If an
ignore rule hides one of them after that, the next push, pull or sync takes it out again and does
not send it. The same goes for a new file you staged there yourself, also with `git add -f`. The
rule can also come from another machine, but in `.planning` your own `.gitignore` counts if you have
one. If a pull changes a `.gitignore` that you already have, the push after it takes the file out.
Nomad first saves the version you staged, any copy without an identical file here, and a staged
version that is the last one, and names those files. A pull can still put an older version from the
sync repo folder over a file you edited in a project's `.claude`, and then names it and the backup
folder. A session or memory file that the last commit of the sync repo on this machine does not have
stays as you edited it, except a `.gitignore`. That one, and a file that the last commit has, are
replaced without a message, so push again before you pull.

To share such a file, edit the rule that hides it, then push. If the rule is another machine's, run
`nomad pull` first. In `.planning`, a skill, a project's `.claude` and a subfolder of a project's
session folder, deleting the `.gitignore` is not enough, as it still counts. With `--dry-run`, nomad
leaves the files staged and only names them. A file that is already in a commit is still sent.

Push does not copy a file that a `.gitignore` in `.planning` hides into the sync repo folder, unless
it is in a commit there or it is a `.gitignore` that hides itself. Older versions copied them all,
and could send such a copy after you deleted both your file and its rule. Push and pull now remove
these copies, and first save and name those without an identical file here. Your own files stay as
they are. If a project has no path on this machine, its copies stay too, as nomad cannot tell whether
they are your only ones. A dry run only names the copies in `.planning`.

If you delete a file on the list, keep its line. Without the line, `nomad sync` can bring back and
send the copy that the sync repo folder still has.

A dry run updates the list too, because it also brings in changes from other machines.

Another machine can also share a file with the same name and folder as your private one, but with
other content. On a disk that ignores upper and lower case, as macOS and native Windows disks usually
do, `Notes.md` and `notes.md` are the same name. Push, pull and sync then stop with exit code 1, also
with `--dry-run`. They name your files, or the first ten of them, and change neither version. If the
other machine spells the name differently, they name its spelling too, which is also the one in the
list. The next run stops again until you choose:

- **To get the other version,** move your file out of the synced folder and run `nomad pull`.
- **To replace the other version with yours,** do what the message says. If push stopped, that is
  mostly to delete the line of the file in the list and push again. Otherwise get the other version
  first, then copy yours back over it and push.

From then on the file is a shared one: changes you make to it are sent to your other machines. The
same goes for a private file where the other machine has a folder, or the other way round. A private
file in a skill, a project's `.claude` or a native Windows shared folder that a `.gitignore` in that
folder on this machine still hides stops nothing: it stays as it is, and so does the other version. In
`.planning` and the memory folder, nomad stops for such a file too.

A pull that finishes makes the files it syncs in your skills and each project's `.claude` the same
as in the sync repo, apart from changes in your own skills that you did not send yet. Files that a
`.gitignore` there hides stay as they are. If the pull removes a private file nomad keeps on the
list, it saves the file first, names it and says where the copy is.

If you remove the rule on this machine yourself, nomad takes that as your wish to share the file,
and the next push sends it. In a skill, a project's `.claude` and a subfolder of a project's session
folder, that means editing or emptying the `.gitignore`, not deleting it. If another machine removes
the rule before that push, or an earlier run failed or was stopped, nomad may still keep the file out
and name it: delete its line in the list. The list goes by name, so a file you rename counts as a new
one. It also covers only what nomad itself brings in: after a `git pull` by hand in the sync repo,
check `git status` there before you push. A file whose rule was already gone before this version of
nomad first ran here is not on the list, so it is sent like any other file.

### When a push stops or is refused

- **GitHub refuses it, or the connection drops:** fix what Git says, then run `nomad push` or `nomad
  sync` again. The commit that did not go out waits in the sync repo, and the next push sends it,
  also when nothing else changed. A sync then [pushes first](#sync). The push first takes the commit
  back and checks its files again, so it sends what you have now, leaves out what a `.gitignore`
  hides by then, and names what it replaces. Where you changed nothing since, it keeps what Git
  merged with the changes of your other machines. In `.planning/` and for a root `CLAUDE.md`, the
  version here counts, as always. A file that was never sent and that you delete in between is left
  out, after a copy in the backup folder. That needs its project folder or session folder to be
  there, so a disk that is not connected deletes nothing. If a whole `.planning/` is missing, its
  new files are still sent.
- **Another machine sent the same file while a push waits here:** Git can stop with a conflict, and
  the waiting commit does not go out until you resolve it. In the sync repo, edit the files that
  `git status` names, then run `git add` on them and `git rebase --continue`. If one of them is a
  `.planning/` file or a root `CLAUDE.md`, make the same change in your project, as push sends the
  version there. Then run `nomad sync`, which sends your result, names the files it took from the
  sync repo, and brings them into your own folders.
- **You took a project or folder out of `path-map.json` while its files wait to be sent:** push leaves
  them out and names them. It saves a copy in the backup folder and puts the last sent version back in
  the sync repo. A folder you took out of `sharedDirs` is different, as the file in the sync repo is the
  one you use: nomad leaves it alone and still sends what the waiting commit has. If you changed a file
  there since, push stops, as for any file that has no place in `path-map.json`.
- **Commits you made by hand in the sync repo are waiting:** nomad sends them along with its next
  commit, but not by themselves. If there is nothing else to send, review them with
  `git log "@{u}.."` in the sync repo, send them with `git push`, then run `nomad push` once more so
  nomad records what was sent. While one waits, the same goes for a commit of nomad that a refused
  push left. Nomad scans these commits for secrets first, and stops if it
  [finds one](/claude-nomad/recovery/#recovery-flow-a-secret-in-a-commit-that-was-not-sent).
- **Git does not keep track of the remote branch:** push, pull, sync and diff stop before they
  change any of your files. Run the commands in the message, then try again. The
  [FAQ](/claude-nomad/faq/#nomad-says-git-does-not-keep-track-of-the-remote-branch-what-do-i-do)
  explains why this happens.
- **Your sync repo follows a branch on this machine:** the same commands stop, as your other machines
  may not get what you push. Run the commands in the message, then try again.
- **Git pushes to another branch or address than your sync repo pulls from:** push and sync stop if
  that place has files that no nomad push from this machine sent, as they could delete or undo them.
  Pushing to a fork that only this machine's nomad pushes to works if it is a remote of its own, set
  with `branch.<name>.pushRemote` or `remote.pushDefault`. With `pushurl`, Git refuses the second push.
  Do not use `nomad sync` with a fork: it can put older sessions and memory notes from the branch you
  pull from back, in the fork and here. nomad knows its own pushes by their commit message, so files
  count as from elsewhere if you committed them by hand, or if this machine had another host name
  then. For a changed name, set `NOMAD_HOST` back. Otherwise run the commands in the message. After
  those for another branch, this machine no longer gets what your other machines send to the old one.
- **Git does not say where it pushes:** if your sync repo has files from elsewhere that are not in the
  branch it pulls from, push asks Git first. When the remote does not answer, or your `push.default`
  setting makes Git refuse, push stops and sends nothing. Run the command in the message to see why.
- **`path-map.json` is damaged:** run `nomad pull`, in case another machine pushed a repair. If that
  stops too, follow its message, or fix the file by hand.
- **A file is over 100 MiB:** GitHub rejects those. Push leaves such a session out, warns you and
  sends the rest. The session stays on this machine. Push also removes the synced copy
  if it is the one last synced here. For any other file, push stops before committing and names it.
  For a file under `shared/extras/`, shrink or remove the original in your project. For a skill, or
  shared config on native Windows, do that under `~/.claude/`. For anything else, shrink or
  remove it in the sync repo (or run `nomad drop-session <id>` for a session). If GitHub still
  rejects the push, an earlier commit holds the file: see
  [Recovery flows](/claude-nomad/recovery/#recovery-flow-an-unpushed-commit-holds-a-file-over-100-mib).

## `sync`

`nomad sync [--dry-run] [--verbose|--all|-v]`

The everyday command: pull, then push, under one lock. While a push of nomad waits to be sent, that
one goes first; see below.

The pull half keeps your local-only sessions, your edits in your own skills, and the `.planning/`
files and root `CLAUDE.md` files you edited. The push half then sends them. **It replaces unpushed
edits to a project's `.claude` and project memory files** with the synced version, after backing
them up. The same goes for a session that you and another machine both continued. In those cases,
run `nomad push` first.

- If GitHub says the sync repo is not private, sync stops before it changes anything.
- If Git does not keep track of the remote branch, or your sync repo follows a branch on this machine,
  sync stops the same way. It also does if Git pushes to another branch or address that has files from
  elsewhere. See
  [When a push stops or is refused](#when-a-push-stops-or-is-refused).
- If the pull half fails, nothing is pushed after it. For a stuck repo, run `nomad pull
  --force-remote`, then sync again.
- If the pull half kept a folder with private files where the sync repo has a link or a file, sync
  names it. If the push half would replace that link or file with other files of the folder, or
  nomad cannot tell, sync stops there, pushes nothing and exits 1. The rest of the pull is done. Move
  or delete the private files and sync again, or run `nomad push` to send the other files of the
  folder instead. Otherwise sync goes on and pushes the rest. This does not apply where pull kept a
  `.gitignore` in that folder: then sync always goes on to push. With `--dry-run`, sync
  says that it could stop, also where the real one may go on, as that depends on what the pull leaves
  here. It then leaves out the push preview and exits 0.
- If the push half fails, sync reports `pull: applied, push: failed (<reason>)` and exits non-zero.
  What was pulled stays.
- If the pull half left `settings.json` alone (see [`pull`](#pull)), the summary says
  `settings.json not written` and sync exits 6.
- If the secret scan finds something, you get the same menu as with `nomad push`.
- While a commit waits that an earlier push could not send, sync pushes first, and then pulls and
  pushes as usual. Otherwise the pull half would put the text of that commit back over what you
  changed since. If the first push stops, for example at a secret, a conflict or another refusal,
  sync stops too, and your own folders stay as they are. It also stops where that push would replace
  a file or link of the sync repo with a folder that has private files here. `--dry-run` then
  previews only the first push. If a commit you made by hand is waiting and there is nothing else to
  send, the summary says `sync repo has unpushed commits`. See [When a push stops or is
  refused](#when-a-push-stops-or-is-refused).

When nothing changed, sync prints `already in sync`. Otherwise it prints a short summary.

Use `nomad pull` and `nomad push` directly for flags that `sync` does not have, such as
`--force-remote`, `--redact-all`, `--allow`, `--allow-all` and `--full-scan`.

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Show the pull preview, then the push preview. Updates the sync repo first. Pushes nothing and writes nothing to `~/.claude/`, apart from what that update changes in [linked shared folders](#private-files-in-shared-folders). The push preview does not include what the pull would change, so a real sync can differ slightly. Exits 1 if GitHub says the repo is not private. |
| `--verbose`, `--all`, `-v` | Print every section, not only the summary. |

## `drop-session`

`nomad drop-session <id>`

Take a session, and its subagent folder, out of the pending push. Your local copy under
`~/.claude/projects/` stays, so the next push sends the session again unless you delete that copy. Also
works for a session in a commit that nomad could not send. Safe to run again. See
[Recovery flows](/claude-nomad/recovery/#nomad-drop-session).

## `adopt`

`nomad adopt <name> [--dry-run]`

Share an existing `~/.claude/<name>` directory with your other machines. Adopt backs it up, moves it
to `shared/<name>`, puts a symlink in its place (a real copy on native Windows) and stages the
result. Run `nomad push` to send it.

Add `<name>` to `sharedDirs` in `path-map.json` first, unless it is a built-in shared name. Adopt
never edits `path-map.json`.

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | Show the backup, move and `git add` without doing them. Refuses the same names and files as a real run, with the same exit code. |

### What adopt refuses

Adopt stops with exit code 1, before it changes anything, when:

- **`<name>` is not safe to share**: a credential name (`.env`, `id_rsa`, `credentials`, `*.pem`,
  `*.key`) or a name on the full never-synced list, such as `sessions` or `cache`.
- **The directory holds a credential or per-host settings file**, at any depth. Adopt lists each
  path and which list caught it. It checks names only, not contents, so a harmless file with such a
  name is refused too. Move or rename the file and run adopt again. Your own subfolders named
  `plans`, `tasks`, `cache`, `sessions` or `todos` are fine.
- **`shared/<name>` already has content** (macOS, Linux and WSL2). The empty starter content from
  `nomad init` is replaced instead. On native Windows this is not an error: adopt reports the name
  as already adopted and exits 0. Run `nomad pull` to refresh your copy.
- **`shared/<name>` is a broken link or cannot be read.** Remove it from the sync repo or restore
  what it points to, or check its permissions.
- **`shared` itself is a symlink.** Git cannot stage files through it. Replace it with a real
  directory.

Both lists are in `src/core/config.never-sync.ts`.

If `~/.claude/<name>` is already a link into the sync repo, there is nothing to move. Adopt warns if
that link is broken or cannot be checked, and exits 0. If the sync repo does not have the name at
all, remove the link, put the real directory back if you have it and run adopt again, or run
`nomad pull` if another machine shares the name.

### If adopt fails partway

| What failed | State | What to do |
| ----------- | ----- | ---------- |
| The backup | Nothing was moved. | Fix the backup folder and run adopt again. |
| The copy into `shared/<name>` | Your directory is untouched. | If adopt says it could not clear a partial `shared/<name>`, remove that first. Then run adopt again. On native Windows this matters most: a later `nomad pull` would copy the partial version over your directory. |
| Removing the original | The content is in `shared/<name>` and staged. | macOS, Linux and WSL2: run `nomad pull`, which backs up the leftover and creates the symlink. Native Windows: nothing, adopt finishes with a warning. |
| Writing the local copy | The content is in `shared/<name>`, and staged unless the error says otherwise. | Run `nomad pull` before your next `nomad push` or `nomad sync`, and check that it does not warn about that name again. A push while the local copy is missing or partial can undo the adopt. |

## `eject`

`nomad eject [--dry-run]`

Stop using nomad on this machine without losing your setup. Eject replaces every nomad symlink in
`~/.claude/` with a real copy, so everything keeps working after you delete `~/claude-nomad/` and
uninstall the CLI.

- Real files, missing names and links that point outside the sync repo are skipped.
- A broken link stops eject before it copies anything. Run `nomad pull` to restore the target, then
  try again.
- Afterward, eject deletes nomad's records about this machine and prints the remaining steps:
  uninstall the CLI, remove `NOMAD_HOST` and `NOMAD_REPO` from your shell profile, and optionally
  delete the sync repo folder and `~/.cache/claude-nomad/`.
- It never changes the sync repo or your sessions.

On native Windows the names are already real copies, so usually only the records and the checklist
are left.

| Flag | Description |
| ---- | ----------- |
| `--dry-run` | List what would be copied, and which records would be deleted. |

## `capture-settings`

`nomad capture-settings [--host] [--dry-run] [--yes]`

Save settings that exist only in this machine's `~/.claude/settings.json` to the sync repo, so the
next pull keeps them. Use it when a tool such as Claude Code or GSD added settings, or when
`nomad pull` stopped because of them. It then regenerates `settings.json`. If there is nothing to
save, it writes nothing.

By default it writes to `shared/settings.base.json`, which every machine uses. It shows the settings
and asks first. Pass `--yes` to skip the question; without a terminal, `--yes` is required. Use
`--host` for values that belong to this machine only, such as absolute paths.

- **Additions inside a setting the repo has** (a marketplace, a nested field, a list item) are added
  next to what is there. Existing entries are not changed.
- **Lists with `--host`:** if only the shared file has the list, the whole list is copied into the
  host file. Later shared edits to it no longer reach this machine, and capture warns you.
- **Settings only in the host file:** if this machine's host file is the one that sets a list or
  object, a plain capture skips it and tells you to add `--host`.
- **Hooks** are added to the shared hooks for that event. With `--host`, that event's whole hook
  list goes into the host file, so later shared edits to it no longer reach this machine. If the
  host file already sets hooks for that event, or sets `hooks` to `null`, you need `--host`. Over
  `hooks: null`, that also turns the shared hooks for all other events back on for this machine.
- **Credential settings** (`env`, `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
  `otelHeadersHelper`) are never saved.

| Flag | Description |
| ---- | ----------- |
| `--host` | Write to `hosts/<NOMAD_HOST>.json` instead of `shared/settings.base.json`. |
| `--dry-run` | Show the file and settings that would be written. |
| `--yes`, `-y` | Skip the question. Required without a terminal. |

## `redact`

`nomad redact <session-id> [--rule <id>] [--dry-run]`

Replace secrets in a session's local transcripts, including its subagent transcripts, after backing
them up. Refuses a session that changed in the last 5 minutes, because Claude Code may still be
writing to it. Also refuses when the session, or another file your next push can send, has a copy of
the secret that gitleaks does not see, plain or in base64 or hex. It does not search for very short
values or possible Git commit hashes. Exits with an error if a secret it was to replace is still
there afterwards. For such a copy or secret, a dry run only warns. Safe to run again. See
[Recovery flows](/claude-nomad/recovery/#nomad-redact).

| Flag | Description |
| ---- | ----------- |
| `--rule <id>` | Only redact findings of one gitleaks rule. |
| `--dry-run` | Show what would change without writing anything. |

## `allow`

`nomad allow <fingerprint>...`

Add findings you know are false positives to `.gitleaksignore`, so the next push does not ask about
them. A fingerprint is `file:rule:line`, with the file, line and rule from a `nomad push` report.

Run it after a push that stopped on the finding. It allows the text which that push scanned, so if
you change the line first, the next push asks again. A dry run after that push does not count.
Nomad shows what it allowed: the rule, the file and line, and a shortened value.

If the last push did not find it, for example after only a dry run, nomad adds the entry with a
warning. Such an entry counts only for a line that is already in the sync repo and has not changed.
If the scan cannot run, nomad says why and adds nothing. See
[What an allow entry looks like](/claude-nomad/recovery/#what-an-allow-entry-looks-like).

Fingerprints that are already there are skipped. One invalid fingerprint (empty, with a line break,
or over 512 characters) stops the whole command with exit code 2. To allow and push in one step, use
`nomad push --allow <rule>` or `--allow-all`.

## `clean`

`nomad clean --backups [--older-than <dur>] [--keep <N>] [--dry-run]`

Delete old backups from `~/.cache/claude-nomad/backup/`. Without a retention flag it removes those
older than 14 days. Empty backups are always removed. Run it with `--dry-run` first. See
[Recovery flows](/claude-nomad/recovery/#pruning-old-backups).

| Flag | Description |
| ---- | ----------- |
| `--backups` | Required. |
| `--older-than <dur>` | Delete backups older than this, for example `7d` or `24h`. |
| `--keep <N>` | Keep the N newest backups that hold something and delete the rest. Cannot be combined with `--older-than`. |
| `--dry-run` | List what would be deleted. |

## `update`

`nomad update`

Update the CLI from npm (`npm update -g claude-nomad`) and print a link to the release notes. It
does not pull your synced config; run `nomad pull` for that.

## `doctor`

`nomad doctor [--check-shared] [--check-schema] [--check-remote] [--verbose|--all|-v]`

`nomad doctor --resume-cmd <id>`

Check this machine's setup without changing anything. Each line is a pass (`✓`), a warning (`⚠︎`), a
failure (`✗`) or information (`ℹ︎`). Only failures make doctor exit with code 1, so a script that
checks only the exit code misses the warnings.

By default you see what needs attention and a **Summary** with the verdict. Add `--verbose` to see
every check, the mapped projects, and local projects that are not in `path-map.json`.

| Flag | Description |
| ---- | ----------- |
| `--resume-cmd <id>` | Print a `cd ... && claude --resume <id>` line that works on this host. Used on its own. See [Usage](/claude-nomad/usage/#cross-os-resume). |
| `--check-shared` | Scan the sessions a push would publish for secrets. Fails for each affected session. Also warns about secrets in memory notes and skills that are already in the sync repo. |
| `--check-schema` | List settings in `~/.claude/settings.json` that neither Claude Code's published schema nor its settings docs mention. Needs curl or wget, and is skipped when the schema cannot be reached. |
| `--check-remote` | Check that `origin/main` has `shared/` and a valid `path-map.json`, using the last fetched state. |
| `--verbose`, `--all`, `-v` | Show every check, including those that pass. |

### What doctor fails on

| Problem | What to do |
| ------- | ---------- |
| A repo your pushes go to is not private | Make it private. Until then `nomad push` and `nomad sync` refuse to run; `nomad pull` still works. |
| The sync repo is stuck mid-rebase or mid-merge, or has unmerged files | `nomad pull --force-remote` |
| A hook in `settings.json` runs a script under `~/.claude/` that is missing here | `nomad pull`. If the script belongs to another tool, install that tool or remove the hook. |
| A real file or directory is where a link into the sync repo belongs (macOS, Linux, WSL2) | Follow the row. If the sync repo does not have the name, run `nomad adopt <name>`. If it does, compare the two, then either remove your copy and run `nomad pull`, or remove the repo's copy and run `nomad adopt <name>`. |
| `settings.json`, `settings.base.json` or this machine's host file is not valid JSON | Fix the file. |
| `settings.json` has settings the repo lacks, and this machine has no host file | Run `nomad capture-settings`. It never saves credential settings such as `env`; move those to `~/.claude/settings.local.json`. |
| The sync repo is not set up: no `shared/`, `settings.base.json` or `path-map.json` | Run `nomad init` on your first machine. On any other, clone your sync repo to `~/claude-nomad/`. |
| `path-map.json` is not valid, or two paths in it get the same session folder | Fix the entry doctor names. |
| A folder under `shared/` is its own Git repo | Remove the nested `.git`. |
| gitleaks is installed but does not run | Reinstall it. |
| The list of [private files in shared folders](#private-files-in-shared-folders) cannot be read | Save it as UTF-8 text, and complete any line that starts with a quote. Until then push and pull stop. |

### What doctor warns about

| Area | Warning |
| ---- | ------- |
| Shared config | A `shared/<name>` link is broken or cannot be read. On native Windows, your copy differs from the synced one; doctor lists the files. |
| Settings | See [settings drift](#settings-drift). |
| Hooks | A Node script in a symlinked directory needs `--preserve-symlinks-main` (see the [FAQ](/claude-nomad/faq/#a-hook-that-worked-before-nomad-now-fails-with-cannot-find-module)), or a hook mixes ESM and CommonJS. |
| Skills | Files in a skill differ from the synced ones: you did not push a change made here, or did not pull one from another machine. |
| Projects | A project mapped for this host no longer exists on disk. |
| Host label | `NOMAD_HOST` is not set, and the hostname matches no host file or path-map entry. Set it, or per-host settings and sessions are skipped. |
| Sync repo | A never-synced file is tracked by Git (with the command that stops tracking it), an autostash was left behind, no Git name or email is set, or `.gitattributes` lacks `* -text`. |
| GitHub | Actions are on again for your private repo. |
| Versions | nomad is out of date, Node is too old, or gitleaks is a different minor version from the one nomad is tested with. |
| Tools | gitleaks (needed for `nomad push`), `gh`, or both curl and wget are missing. |
| Disk | The backup folder is large. On native Windows, long paths are not enabled. |

When doctor cannot check something, such as the latest version or your repo's privacy, an info line
says so. On native Windows, an info line also names shared folders that exist only here, with the
`nomad adopt` command that shares them.

### Settings drift

Doctor compares `~/.claude/settings.json` with what `nomad pull` would write. It prints setting
names, never values.

| What it finds | What to do |
| ------------- | ---------- |
| Settings are missing here | `nomad pull` restores them. Another program probably rewrote the file. |
| A setting has a different value here | Doctor cannot tell which is newer. Compare with `nomad diff`. A pull takes the repo's value; to keep yours, put it in the base or host file. |
| Settings exist only here | `nomad capture-settings` saves them, if you want to keep them. |
| A setting nomad wrote earlier is gone from the repo | The next pull removes it, once you have saved or deleted any other settings that exist only here. To keep it on this machine, follow the command doctor prints. |

A hook that differs only in the path to `node` does not count as drift. An info line about GSD hook
entries in `settings.base.json` goes away after your next push; see
[GSD-aware sync](/claude-nomad/gsd-aware-sync/).

## Global flags

`nomad --version`

Print the installed version and exit 0.

Other commands print a line such as `claude-nomad v0.70.5` to stderr when they start. `nomad doctor`
and `nomad update` show the version in their own output instead, but `nomad doctor --resume-cmd`
prints the line.

## Exit codes

Every `nomad` subcommand exits with one of a small set of codes, so a script or cron wrapper can
branch on `$?` without parsing stderr text.

| Code | Name             | Meaning                                                                                                                                                                    |
| ---- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success          | Completed successfully.                                                                                                                                                    |
| 1    | Generic failure  | Unclassified failure; the default for any error not covered below.                                                                                                         |
| 2    | Usage            | Bad argv: an unknown subcommand, an unknown flag, or a malformed flag value.                                                                                               |
| 4    | Conflict         | The sync repo is wedged (e.g. an unresolved rebase) and needs manual git resolution.                                                                                       |
| 5    | Leak blocked     | gitleaks found a secret in what push would send, and the push was aborted.                                                                                                 |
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
