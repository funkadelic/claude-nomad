---
title: When copies differ
description: What nomad push and nomad pull do when a file is not the same on two of your machines.
---

Your machines share files through the **sync repo**, your private Git repo. A push sends files from
this machine to it, and a pull brings files from it to this machine. This page shows what happens
when a file changed, or is gone, on one of them.

## Table of contents

- [The short version](#the-short-version)
- [The habit to follow](#the-habit-to-follow)
- [Coming back to a machine after a long time](#coming-back-to-a-machine-after-a-long-time)
- [How nomad decides](#how-nomad-decides)
- [What push and pull do](#what-push-and-pull-do)
- [What nomad does not name](#what-nomad-does-not-name)

## The short version

When two machines changed the same file, nomad merges it only if it is shared config. Of any other
file, it keeps one whole version.

| Files | Pull | Push |
| ----- | ---- | ---- |
| Shared config: `~/.claude/CLAUDE.md`, `commands/`, `rules/` and your own `sharedDirs` | Merges both. Stops if they changed the same lines. | The same on macOS, Linux and WSL2. On native Windows, sends yours. |
| `.planning` files and the `CLAUDE.md` in a project | Keeps yours. With `--take-synced`, takes the synced one and saves yours in the backup folder. | Sends yours. |
| Your own skills in `~/.claude/skills` | Keeps yours and names it. | Sends yours. |
| Sessions, memory notes and a project's `.claude` | Takes the synced one and saves yours in the backup folder. | Sends yours. |

So nomad merges the `CLAUDE.md` in `~/.claude/`, but not the one in a project. `nomad sync` is a
pull and then a push, so it also sends the `.planning` files, the project `CLAUDE.md` and the skill
files that its pull kept. What a push replaces stays in the Git history of the sync repo.

A later version is planned to merge project files too: `.planning`, a project's `CLAUDE.md` and its
`.claude`. It will compare both versions with the last one they had in common (a three-way merge).

[The full table](#what-push-and-pull-do) has the other cases, such as deleted files.

## The habit to follow

1. **Update nomad on every machine.** An older version can send its old copies over newer ones.
2. **Pull before you start work, and push when you stop.** If you already edited a project's
   `.claude` or a memory note, push first. A pull puts the synced version back, even if no other
   machine changed the file. Also push first if you continued a session on two machines.
3. **If a pull fails, fix what the message names and pull again.** Until a pull finishes, some files
   here can be old. Push then [holds back files it is not sure about](/claude-nomad/commands/#skills-project-claude-and-shared-config),
   also where the table below says it sends or deletes them.

## Coming back to a machine after a long time

On a machine that last synced with a version before 0.71.0, or whose `~/.cache/claude-nomad` is gone,
nomad cannot tell your edits in `.planning` and a project's `CLAUDE.md` from old copies. Pull then keeps
every one that differs, and the next push or sync sends the old copies over the newer ones.

If you want the synced versions, do this before anything else:

1. Run `nomad update`.
2. Run `nomad pull --take-synced --dry-run`. It names the `.planning` files and project `CLAUDE.md`
   files that it would replace, in all your projects.
3. Run `nomad pull --take-synced`, not `nomad sync`. It saves a copy of each of those files in the
   backup folder, then replaces it with the synced version, even if you edited it here.
4. If you want an edit back, copy it from the backup folder. The pull prints where that is.

[Files that are only on this machine stay, and private files are not replaced because of the
flag](/claude-nomad/commands/#take-the-synced-versions). If a file was deleted from the sync repo and you
still have it after the pull, the pull names it: delete it here too, or your next push sends it again.

If you already ran a plain `nomad pull`, nothing is lost. It kept your files and said that they may
simply be old. Follow the steps above before you push.

## How nomad decides

| Question | How nomad decides | Good to know |
| -------- | ----------------- | ------------ |
| Who changed the file? | It remembers the version this machine last had in sync. | Without that record, as after a new install, push can [send an old copy](/claude-nomad/faq/#i-have-local-changes-to-push-and-remote-changes-to-pull-what-order-do-i-run-them-in). It names the newer file it replaced. A pull before that says so, and how to [take the synced versions](#coming-back-to-a-machine-after-a-long-time). |
| Is a missing file really deleted? | Push deletes a file only if nomad has a record that this machine had it at its last sync. | Without that record, as after a new install, or if [nothing is left in the folder](/claude-nomad/commands/#when-nothing-is-left-in-a-folder), the file stays in the sync repo. |
| Was it meant to be shared? | A file that a `.gitignore` hides stays on this machine, also when another machine removes that rule, or when the `.gitignore` in a skill, a project's `.claude` or a memory folder is missing here. Files named like a credential, such as `.env`, are never sent. | See [private files](/claude-nomad/commands/#private-files-in-shared-folders) for the exceptions and how to share one. |
| Is a secret really gone? | Push scans what it sends, and sends nothing if the scan finds a secret. | The scan can miss a secret, and one that was sent before stays in the Git history. [Replace every real secret](/claude-nomad/recovery/) with a new one at its provider. |
| Is it a real file or a link? | Push sends a link as a link, not the file it leads to. | In `.planning`, push does not send a link that took the place of a synced file, and names it. |

## What push and pull do

"Project files" are the ones you [chose to sync](/claude-nomad/how-it-works/#path-remapping) for a
project. Before a pull replaces or removes a file, it saves yours in
`~/.cache/claude-nomad/backup/<timestamp>/`. The exception is shared folders on macOS, Linux and WSL2:
they are links into the sync repo, so the old version is in its Git history. So is a version that a
push replaces.

| File type | Only another machine changed it | Both changed it | Deleted here | Deleted on another machine |
| --------- | ------------------------------- | --------------- | ------------ | -------------------------- |
| Sessions | Push leaves it alone. Pull takes it. | Push sends yours and names it. Pull replaces yours. | Push deletes it. Other machines keep their copy. | Yours stays. Push sends it again only if you change it (1). |
| Memory notes | Same as sessions. | Same as sessions. | Same as sessions, but a `.gitignore` stays in the sync repo, and pull brings it back. | Same as sessions. |
| Your own skills | Push leaves it alone. Pull takes it. | Push sends yours and names it (2). Pull keeps yours and names it (5). | Push deletes it. Other machines delete it when they pull. A `.gitignore` goes only with its whole folder, otherwise pull brings it back. | Pull removes it. If you edited it, pull keeps it and names it (5), and push sends it again. A skill that only has new files here goes away. |
| Project files: `.claude` | Same as skills. | Push sends yours and names it (2). Pull replaces yours and names it. | Same as skills. | Pull removes it, even if you edited it, and then names it. Push sends it again if you edited it. |
| Project files: `.planning` | Push leaves it alone. Pull takes it and names it. | Push sends yours and names it. Pull keeps yours. | Push does not delete it. Pull brings it back. | Nothing changes here (3). |
| Project files: root `CLAUDE.md` | Same as `.planning`. | Same as `.planning`. | Same as `.planning`. | Nothing changes here. |
| Shared folders on macOS, Linux and WSL2 | Push and pull both take it. | Push and pull merge both, or stop (4). | Push deletes it. Other machines delete it when they pull or push. | Pull and push remove it. If you edited it, they stop (4). |
| Shared folders on native Windows | Push leaves it alone. Pull takes it. | Push sends yours and names it. Pull merges both, or stops (4). | Push deletes it. Other machines delete it when they pull. | Pull removes it. If you edited it, push sends yours and pull stops (4). |

Shared folders are `commands/`, `rules/` and your own `sharedDirs` in `~/.claude/`. The file
`~/.claude/CLAUDE.md` works the same way, but you cannot delete it like this: the next pull brings it
back.

1. A push with `--full-scan`, or without a record of the last push, also sends it again.
2. If you or the other machine removed files from a skill, also one in `.claude/skills/`, nomad
   [handles it as a whole](/claude-nomad/commands/#skills-project-claude-and-shared-config).
3. To delete a `.planning` file everywhere, delete it
   [in the sync repo](/claude-nomad/how-it-works/#path-remapping) too. A pull then removes it, unless
   you edited it or a `.gitignore` in `.planning/` hides it here. It also stays if nomad was just
   installed on this machine: the next push then sends it again.
4. They stop when both changed the same lines. Edits in different places of a file are combined.
   Follow the message, or see
   [the steps in the FAQ](/claude-nomad/faq/#state-3-conflicted-autostash-pop).
5. Pull takes the synced version, and names yours, if nothing was synced here yet or
   nomad's record of the last sync is missing or damaged. It does the same for a `.gitignore` that
   both machines changed. If yours is a text the sync repo already had for that file, such as after you
   undid a change, pull takes the synced one and does not name it. Push first to keep it. See
   [`pull`](/claude-nomad/commands/#pull) for a few rarer cases.

More cases:

- **A session only grew here since its last push:** a pull keeps yours.
- **Another machine deleted a whole skill that you changed here:** push sends the whole skill again.
  If you pull first, pull keeps a skill in `~/.claude/skills` if you edited one of its synced files,
  and the next push sends it again. If you only added files, pull removes the skill, after saving
  it, and names one of them. Pull removes one in a project's `.claude`, and names one of the changed
  files.
- **Another machine put a link or a file in place of a folder that has private files here:** if it is a
  memory folder, push, pull and sync stop before they copy or send anything. If it is a skill or a
  folder in a project's `.claude`, pull keeps your folder. The message says how to take the link or
  file. Do that before you push, as a push can replace it with the other files of your folder. See
  [private files](/claude-nomad/commands/#private-files-in-shared-folders).
- **You deleted a file and pull before you push:** it comes back, except in shared folders.
- **You deleted a file that another machine changed:** push keeps the other version, and the next pull
  brings it here. In shared folders on macOS, Linux and WSL2, push and pull stop (4). On native
  Windows, pull stops if you did not push first, and otherwise the file stays gone here.

## What nomad does not name

Push names the first ten files it replaced and counts the rest. Pull does the same for a file in a
skill or a project's `.claude` that it replaced or removed, if you changed or added the file here and
never sent that version. For each whole skill it removes with such changes, it names one of the
changed files. If it cannot check a folder for such changes, it says so and gives the backup folder.

Pull also names every `.claude` file whose content differs from the sync repo and that it replaces,
if it is still a file there. It lists separately the files that only another machine changed: the
first ten by name, and how many more there are. If there is no record of the last sync, it cannot
tell, and lists them all as different. If you pushed before you pulled, and another machine deleted
a whole skill or everything in a project's `.claude`, it names the files it removes. Apart from
that, it says nothing when it:

- replaces a session or a memory note
- replaces a file in a skill that you did not change, or whose content was synced before
- removes a file from a skill or a project's `.claude` that you did not change, or whose content was
  synced before
- replaces or removes a file in a skill or a project's `.claude` that is in `__pycache__`, or a
  system file there such as `.DS_Store`
- removes a file that is not in the sync repo and that a Git ignore rule outside your skills folder
  or the project's `.claude` hides
- leaves out a root `CLAUDE.md` that is a link in the sync repo

Of the files in skills and `.claude`, `nomad pull --dry-run` names the changes in your own skills
that the pull would keep, and the `.claude` files whose content differs from the sync repo. It lists
each project and skill, also when nothing in it changed. If something is missing after a pull, look
in the newest backup folder.
