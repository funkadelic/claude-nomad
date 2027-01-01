---
title: FAQ
description: Common questions about day-to-day claude-nomad workflows.
---

## I edited ~/.claude/settings.json and my change vanished after a pull. Why?

Every `nomad pull` rebuilds that file from `shared/settings.base.json` and `hosts/<NOMAD_HOST>.json`
in your sync repo, so a value you change in `~/.claude/settings.json` by hand is overwritten. If you
add a new setting, pull leaves the file as it is and tells you how to save it.

Make the edit in the sync repo instead:

- Want it on **every host**? Edit `shared/settings.base.json`.
- Want it on **this host only**? Edit `hosts/<NOMAD_HOST>.json`.

Then run `nomad push` here and `nomad pull` on your other machines. Settings that should never sync
can go in `~/.claude/settings.local.json`, which nomad never touches.

## How do I set a per-host setting, like a different model or an env var?

Put it in `hosts/<NOMAD_HOST>.json` in your sync repo. On every pull, that file is deep-merged on
top of `shared/settings.base.json`, with these rules:

- **Scalars override**: `"model": "opus"` in the host file beats the base value.
- **Objects merge recursively**: you can override one key inside `env` without redeclaring the
  rest.
- **Arrays replace wholesale**: a host-file array swaps out the base array, it does not append.
- **`null` is a valid override**: use it to explicitly blank out a base value on one host.

## Why isn't my session showing up on the other host?

The project is probably not in `path-map.json`. Only projects listed there sync. Run
`nomad doctor -v` to list the ones that are not, add the project with its absolute path on each host
(see [How it works](/claude-nomad/how-it-works/#path-remapping) for the format), push, and pull on
the other host.

## `nomad doctor -v` lists "unmapped local projects" I don't recognize. Are they broken?

No. To Claude Code, a "project" is any directory you have started `claude` in. It keeps that
directory's sessions under `~/.claude/projects/`. The list shows the ones that are not in
`path-map.json`, often your home folder or a repo's subdirectory. Nomad never pushes or pulls them.

You do not have to do anything. If you want to tidy up:

- **To sync a project's sessions,** add it to `path-map.json` (see
  [Why isn't my session showing up on the other host?](#why-isnt-my-session-showing-up-on-the-other-host)).
- **To get rid of it,** delete its folder under `~/.claude/projects/`. That deletes its sessions on
  this machine.

## What never leaves my machine?

These never sync: your credentials and MCP state (`.claude.json`, `.credentials.json`), prompt
history (`history.jsonl`), per-host settings (`settings.local.json`), and runtime folders such as
`todos/`, `shell-snapshots/`, caches and telemetry. The full lists are in
`src/core/config.never-sync.ts`: `NEVER_SYNC`, and `SECRET_FILE_PATTERNS` for files named like a
credential. Beyond that, only paths on an allow-list can be pushed, and gitleaks scans everything
first. See [Security](/claude-nomad/security/).

## Push says gitleaks found a secret. Now what?

It depends on what it found:

- **A real secret in a session you want to keep:** revoke it at its provider and create a new one, as
  nomad cannot find every encoded copy of it. Then run `nomad redact <session-id>`, or choose
  `Redact` in the menu, and push again.
- **A false positive:** `nomad push --allow <rule>` or `nomad allow <fingerprint>` records it in
  `.gitleaksignore`. If the text on that line changes later, nomad asks again.
- **A session you do not need to sync:** `nomad drop-session <id>` takes it out of this push and
  keeps your local file. The next push picks it up again unless you redact or delete it.

See [Recovery flows](/claude-nomad/recovery/) for all options, including without a terminal.

## Nomad says Git does not keep track of the remote branch. What do I do?

Run the commands in the message one at a time, then try again. Nomad stopped before it changed your
Claude files. If you ran `nomad pull --force-remote`, it may already have reset the sync repo, with
your unsent commits kept on the branch it named.

Your sync repo has a copy online, which Git usually calls `origin`. Here Git is set to use its web
address instead of that name, or not to fetch your branch. It then has no list of what your other
machines sent, and nomad could delete their files or replace your edits.

- **If the first command shows an address,** check that it is your own private sync repo. If not, run
  `git remote set-url <name> <address>` in the sync repo first, with the name from that command and
  the right address.
- **If the first command contains `<address of your sync repo>`,** replace that part, including the
  `<` and `>`, with the address. On GitHub, it is under the **Code** button of your sync repo.

## What is the difference between nomad diff and nomad pull --dry-run?

Both preview a pull. `nomad diff` works offline and compares against the sync repo as it is on this
machine. `nomad pull --dry-run` fetches first, so it shows what the next pull would do. Of your
skills, both name only your own changes that the pull would keep, not what it would update or
remove.

## Backups are piling up in ~/.cache/claude-nomad. Is that a problem?

Pull and push save what they overwrite in `~/.cache/claude-nomad/backup/<timestamp>/`, and nothing
deletes those by itself. `nomad doctor` warns at more than about 20 folders or 200 MB. To clean up:

```bash
$ nomad clean --backups                 # delete backups older than 14 days
$ nomad clean --backups --keep 5        # or: keep only the 5 newest
$ nomad clean --backups --dry-run       # preview either mode first
```

## Every pull fails with "Pulling is not possible because you have unmerged files"

```text
error: Pulling is not possible because you have unmerged files.
fatal: Exiting because of an unresolved conflict.
✗  git pull --rebase failed
```

Three different states give this error. Check which one you are in first.

### State 1: stuck mid-rebase or mid-merge

An earlier pull hit a conflict that was never resolved, so Git is still in the middle of a rebase or
merge. To check:

```bash
$ ls -d ~/claude-nomad/.git/{rebase-merge,rebase-apply,MERGE_HEAD} 2>/dev/null
```

If this lists anything, you are in State 1.

Both ways below undo uncommitted changes to files in the sync repo. That includes your own
`sharedDirs` folders: on macOS, Linux and WSL2, an edit in `~/.claude/my-tool/` is an uncommitted
change in the sync repo. The automatic way saves those files first. The manual way does not.

**Automatic recovery (recommended):** `nomad pull --force-remote`. It aborts the rebase or merge,
moves your unsent commits to a `nomad/stranded-<ts>` branch, resets to `origin/main` and pulls
again. Before the abort and before the reset, it saves the files with uncommitted changes to
`~/.cache/claude-nomad/backup/<ts>/repo/`. It names the files that git then changed or removed (the
first ten, if there are more) and the folder that has your version. If a copy cannot be saved, it
stops before that step.

Git can also hold a second version of a file, the staged one. You get one when you run `git add` on
a file and then change or delete it, or change a file that Git merged by itself. If that version
also differs from your last commit, it is saved and named too, in `repo-staged/` next to `repo/`.
One that was staged before the pull that got stuck is in `repo-staged-before-pull/`. An ordinary
pull or push also saves such versions, except one that a refused push had staged before and that you
staged again.

Git can refuse to abort a merge when a staged version differs from the file on disk. The output then
has `not uptodate` and the name of the file, and nothing is lost. To keep only the version on disk,
run `git add <file>` in `~/claude-nomad`, then `nomad pull --force-remote` again. The staged version
is in the backup folder that the message names. Git names one file at a time, so you may have to
repeat this.

If you deleted a file and did not commit that, the file can come back.

It refuses, and lists the paths, only if one of these differs between your repo and `origin/main`:
`shared/CLAUDE.md`, `shared/settings.base.json`, `shared/my-statusline.cjs`, `shared/skills/`,
`shared/commands/`, `shared/rules/`, `hosts/`, `path-map.json`, or nomad's Git and gitleaks files.
That can also happen when only the remote is ahead. By then it has already aborted the rebase or
merge, but your unsent commits are not on another branch yet, so use the manual steps below. The
message also says which files with uncommitted changes, and which private files, the reset in those
steps can replace or remove, and where it saved a copy of each.

On native Windows, the reset also replaces your shared config with the repo's version. The pull
warns you and says where your previous copies are.

**Manual fallback** (use if `--force-remote` refuses due to synced-config changes, or keeps failing to
save a copy):

```bash
$ cd ~/claude-nomad
# Only if you have not run --force-remote (it already aborts the rebase or merge):
$ git rebase --abort        # or: git reset --merge, if it was a merge

# Safety check before discarding local state: what would be thrown away?
$ git log --oneline origin/main..HEAD     # stranded local commits, if any
$ git diff origin/main --stat             # everything that differs, committed or not
$ git status --short                      # uncommitted work only

# Not optional: this keeps every local commit on a branch you can return to.
# If git says the branch already exists, use another name; do not skip this step.
$ git branch nomad-rescue HEAD
```

If Git says that your changes are safe in the stash, run `git stash pop` after the pull below.
Copy out any other uncommitted work you need, unless `--force-remote` just saved it. The reset also
discards a staged version that differs from the file on disk. To keep one that nomad did not save, run
`git show :<file> > <copy>`, with a `<copy>` outside the repo. A private file that a
`.gitignore` hides is also replaced if `origin/main` has a file with the same name, and
`git status --short` does not list it. Then:

```bash
$ git reset --hard origin/main
$ nomad pull
```

If the safety check lists commits you need, they are on the `nomad-rescue` branch. After the pull,
cherry-pick them or copy the changes out.

### State 2: unmerged index with no active operation

The rebase or merge is gone, but Git still lists files as unmerged. There is nothing to abort. To
check:

```bash
$ cd ~/claude-nomad
$ git diff --diff-filter=U --name-only    # non-empty = unmerged index entries present
```

If that lists files and the State 1 check finds nothing, you are in State 2. The interrupted pull
may also have left your uncommitted changes in the Git stash:

```bash
$ git stash list   # look for a line containing "autostash"
```

**Automatic recovery (recommended):** `nomad pull --force-remote`. It clears the unmerged state with
`git reset --mixed HEAD`, which keeps your files, tells you about a leftover autostash, and pulls
again. The reset drops staged versions. Nomad first saves those that differ from the file on disk
and from your last commit to `~/.cache/claude-nomad/backup/<ts>/repo-staged/`, and names them.

If a file from the conflict still differs from your last commit, it stops before pulling, so
conflict markers do not reach `~/.claude/`. Clean up the files it names (remove `<<<<<<<`, `=======`
and `>>>>>>>`), commit them or check them out, then run `nomad pull`.

**Manual recovery:**

```bash
$ cd ~/claude-nomad
# This keeps the files on disk, but drops staged versions. To keep one that differs from the file
# on disk, first run: git show :<file> > <copy outside the repo>
# That does not work for the unmerged files themselves, which have no single staged version.
$ git reset --mixed HEAD    # clear the stuck index

# Review working-tree files for leftover conflict markers (<<<<<<<, =======, >>>>>>>):
$ git status --short        # modified and untracked files can both still carry markers

# If git stash list shows an autostash entry, run ONE of these by hand:
#   git stash pop     restores those changes (can conflict again; review first)
#   git stash drop    deletes them for good
```

When no conflict markers are left, run `nomad pull`.

Do not use `git reset --hard` here. It throws away uncommitted edits.

### State 3: conflicted autostash pop

**You are in this state only if `nomad pull` or `nomad push` just stopped with exit code 4 and said
the autostash pop conflicted.** Otherwise treat it as State 2.

Git set your uncommitted changes aside, pulled, and hit a conflict when it put them back. Nomad
stops before it applies or pushes anything. Your changes are normally safe in the Git stash until
you drop it.

:::caution[Do not mix up State 2 and State 3]
Both can show unmerged files and an autostash. The steps below use `git reset --hard`, which throws
away uncommitted edits. That is only safe when the stash still holds them. **If `git stash list`
shows no autostash, do not run it.** Your files are then the only copy: remove the conflict markers
by hand, `git add` the files and run the command again.
:::

**Manual recovery:**

```bash
$ cd ~/claude-nomad
$ git stash list                       # confirm stash@{0}: autostash is present
$ git stash show --name-only stash@{0} # list EVERY file the stash holds
$ git show 'stash@{0}:<path>'          # view the pre-conflict content; safe, does not re-pop

$ git reset --hard HEAD                # discard the marked-up working tree
$ git checkout 'stash@{0}' -- <path>   # restore one file; repeat for every path listed above
$ git stash drop                       # ONLY after every stashed path is restored

$ nomad pull   # or: nomad push
```

`git checkout` puts back your whole file, without what the pull brought in. If another machine
changed that file too, copy only your lines over instead. Drop the stash last, because that deletes
your saved changes.

## A hook that worked before nomad now fails with "Cannot find module"

```text
SessionStart:startup hook error
Error: Cannot find module '../some-tool/lib/helper.cjs'
Require stack:
- /home/you/claude-nomad/shared/my-tool/check-update.js
```

The failing script is under your **sync repo** (`~/claude-nomad/shared/...`) instead of
`~/.claude/...`.

On macOS, Linux and WSL2, a directory you added through `sharedDirs` is a symlink into the sync
repo. Node follows that link, so a script that loads a file next to its own folder looks in the sync
repo, where that file does not exist.

Add `--preserve-symlinks-main` to the hook command, so Node keeps the `~/.claude/` path:

```json
"command": "node --preserve-symlinks-main \"$HOME/.claude/my-tool/check-update.js\""
```

Make that change in `shared/settings.base.json` in your sync repo, then run `nomad sync`.
`nomad doctor` warns about hooks with this problem and prints the same fix. It cannot happen on
native Windows, where shared directories are real copies.

## What happens if my connection drops in the middle of a push or pull?

The command stops with an error. A dead HTTPS transfer ends after two minutes, and a dead SSH
connection after about one. Run the command again when you are back online. If push had already
saved its commit, the next `nomad push` sends it with any new changes, or prints the commands to
review and send it. Nomad scans such commits for secrets first.

Nomad sets its own SSH timeouts, which replace any `ServerAlive` settings in `~/.ssh/config` for its
Git calls. If you set timeouts or an SSH command for Git yourself, nomad leaves them alone:
`GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_SSH_VARIANT`, `GIT_HTTP_LOW_SPEED_LIMIT`,
`GIT_HTTP_LOW_SPEED_TIME`, or the Git settings `core.sshCommand`, `ssh.variant`,
`http.lowSpeedLimit` and `http.lowSpeedTime`.

## Push says nothing I sync is left in a folder. Did I lose my files?

They are still in the sync repo. Run `nomad pull` to get them back. If you deleted them on purpose,
delete them in the sync repo folder too, then run `nomad push`. See
[When nothing is left in a folder](/claude-nomad/commands/#when-nothing-is-left-in-a-folder).

## Is nomad update different from npm update -g claude-nomad?

No. `nomad update` runs that command for you.

## How do I stop using nomad without breaking my setup?

Run `nomad eject`. It replaces every nomad symlink in `~/.claude/` with a real copy, so your config
keeps working without the sync repo, and then lists the remaining steps. If it finds a broken link,
it stops before changing anything; run `nomad pull` to restore it, then try again. Preview it with
`nomad eject --dry-run`. See the
[offboard a machine](/claude-nomad/recipes/#stop-using-nomad-offboard-a-machine) recipe.

## I have local changes to push and remote changes to pull. What order do I run them in?

Run `nomad sync`. It pulls first (only a push that could not go out earlier is sent before that), keeps your local sessions, your skill edits, and the `.planning/`
files and root `CLAUDE.md` you edited, and then pushes them. If this machine has not synced for a
long time, read [these
steps](/claude-nomad/when-copies-differ/#coming-back-to-a-machine-after-a-long-time) first.

**Run `nomad push` first if you edited a project's `.claude` or a project memory file, or continued
a session that another machine continued too.** The pull half of `sync` replaces those with the
synced version. Your copy is then only in the backup folder.

**If the same file changed on two machines, the last push wins.** There are two exceptions: a skill can
be [decided as a whole](/claude-nomad/commands/#skills-project-claude-and-shared-config), and in shared
folders such as `commands/` nomad can stop and let you choose. When a push replaces a file, it names
the file and prints a command to see the other version. [When copies differ](/claude-nomad/when-copies-differ/) shows what
push and pull do for each type of file. To get an older version back, see the end of this answer.

**Watch out for older copies on the first run.** Nomad keeps a record of the version of each file
this machine last had in sync. For `.planning/` files and a root `CLAUDE.md`, that is how it tells
your edit from an old copy you never touched: a pull replaces the old copy with the newer version, a
push leaves the newer version alone, and both tell you. Without a record of a file, as on the first
run after an install or upgrade, nomad keeps your copy, and `nomad sync` and `nomad push` send it
over the newer one and name the file. A plain `nomad pull` says that the file may simply be old. What the other machines do depends on that copy:

- If it is exactly an earlier synced version, a machine that has the newer version keeps it and sends
  it again on its next push. Both can take turns until someone edits the file.
- If it was edited, or never synced, a machine where you did not touch the newer version since its
  last sync takes the copy on its next pull.

The first push can also send older copies of `.claude` files. If you expect an update from another
machine on a first run:

1. Run `nomad pull --take-synced --dry-run`. It names the `.planning/` files and root `CLAUDE.md` files
   that differ from the synced ones.
2. Run `nomad pull --take-synced`. It replaces those files with the synced versions, even ones you
   edited, and saves your copies in the backup folder first. A `.claude` file that differs is replaced
   too, as in every pull. [Files that are only here stay, and private
   files are not replaced because of the flag](/claude-nomad/commands/#take-the-synced-versions).
   Delete the files it names as no longer in the sync repo, unless you want to send them again.
3. If you want an edit back, copy it from the backup folder into your project.
4. Run `nomad push`.

To get an older copy back, look in the backup folder. A project's extras are under `extras/`, in a
folder named after its path with dashes instead of slashes. Use Git Bash on native Windows:

```bash
$ ls -t ~/.cache/claude-nomad/backup/ | head -1    # newest backup, named <timestamp>
$ cp ~/.cache/claude-nomad/backup/<timestamp>/extras/-home-you-code-myproject/.planning/ROADMAP.md \
     ~/code/myproject/.planning/ROADMAP.md
```

You can also take a version that was synced from the sync repo's history, also in Git Bash on native
Windows. Find its commit with the first command:

```bash
$ git -C ~/claude-nomad log -p -- shared/extras/<logical>/.planning/ROADMAP.md
$ git -C ~/claude-nomad show <commit>:shared/extras/<logical>/.planning/ROADMAP.md \
     > ~/code/myproject/.planning/ROADMAP.md
```

To send a `.planning/` file or root `CLAUDE.md` you got back, make a small change to it first, then
push. Without a change, your other machines see an earlier version, keep theirs and send that again.

## gsd-owned directories: hooks/agents not synced

GSD (`@opengsd/gsd-core`) installs `hooks/` and `agents/` under `~/.claude/` on each machine, so
nomad does not sync them. If two machines had different GSD versions, they would overwrite each
other's files.

If an older nomad synced them, `shared/hooks/` and `shared/agents/` are still in your sync repo. You
can leave them there. If you delete GSD's files there yourself, `nomad push` leaves the deletion out
and prints the `git` commands that publish it.

GSD's own skills (`gsd-*`) are not synced either. Your other skills are, except Claude Code's own
`synced/`, `.trash/` and `.staging/` folders in `~/.claude/skills/`. See
[GSD-aware sync](/claude-nomad/gsd-aware-sync/).

## I upgraded nomad and now nomad doctor shows a migration hint for hooks or agents

An older nomad synced those folders, so `~/.claude/hooks` can still be a symlink to `shared/hooks/`.
It is harmless and does not affect pull or push, but doctor points it out:

```text
⚠︎ hooks: gsd now owns this dir per-host (was a nomad symlink); run `rm ~/.claude/hooks` and let gsd reinstall a real dir
```

There is a similar line for `agents`. Run the command from the hint:

```bash
$ rm ~/.claude/hooks
```

GSD puts a real directory back the next time it runs.

## nomad doctor says settings.base.json will self-clean gsd hook entries on my next push

Nothing to do. GSD adds its own hook entries to `settings.json` on each machine, and an older nomad
saved some of them in the shared file. Doctor then shows this line:

```text
gsd now owns hook entries per-host; shared/settings.base.json self-cleans on your next 'nomad push'
```

Your next `nomad push` backs up the file and removes those entries. Hooks you wrote yourself stay.

## Can I pin a gsd version to keep hook scripts byte-identical across hosts?

Yes, but you do not need to, because nomad does not sync GSD's files. To use the same version
everywhere, run this on every host:

```bash
$ npm i -g @opengsd/gsd-core@<version>
```
