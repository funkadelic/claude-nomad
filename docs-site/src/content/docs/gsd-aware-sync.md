---
title: GSD-aware sync
description: What nomad does for GSD users out of the box, from .planning overlay sync to gsd-owned hook exclusion.
---

If you use [gsd-core (`@opengsd/gsd-core`)](https://opengsd.net/products/gsd-core), nomad handles
its files for you without extra setup. This page lists what it does. For how syncing works in
general, see [How it works](/claude-nomad/how-it-works/).

## Table of contents

- [.planning overlay sync](#planning-overlay-sync)
- [gsd-owned hooks and agents are not synced](#gsd-owned-hooks-and-agents-are-not-synced)
- [gsd-owned hook entries in settings are not synced](#gsd-owned-hook-entries-in-settings-are-not-synced)
- [gsd-prefixed skills are excluded](#gsd-prefixed-skills-are-excluded)
- [Same version everywhere](#same-version-everywhere)
- [.claude extras filtering](#claude-extras-filtering)
- [The one manual step](#the-one-manual-step)

## .planning overlay sync

When a project opts in `.planning/` through the `extras` field in `path-map.json`, nomad adds and
updates files in both directions. It does not delete a file that only one side has, unless it was
deleted from the sync repo.

- **On push,** your `.planning/` is copied to `shared/extras/<logical>/.planning/`. Credential files
  are left out; `todos/` and `plans/` are included. A file that another machine changed and you did
  not edit is left alone. If your copy replaces a version another machine
  may have changed, push names the file (up to ten, and it counts the rest).
- **On pull,** new and updated files are added. A file you edited here that differs from the synced
  copy is kept, and nomad warns you to push. One you did not edit since it was last in sync takes
  the synced version, and nomad names it. If another machine changed a `.gitignore`, yours stays
  instead and the next push sends it.
  [`nomad pull --take-synced`](/claude-nomad/commands/#take-the-synced-versions) takes the synced version
  of files you edited too, and of a `.gitignore` if no private file here needs yours.
- **Deletions:** deleting a file in your project does not delete it from the sync repo, and the next
  pull brings it back. If it was deleted from the sync repo itself and you did not edit it, the pull
  deletes it here too, and a push does not send it again. If you edited it, it stays and the next
  push sends it. If a `.gitignore` in your `.planning/` hides it, it stays and is not sent. A
  `--dry-run` only names it. Nothing is deleted on a fresh clone, or when `.planning` is a symlink.

So plans you have not pushed yet survive a pull. On the first run after an install or upgrade, nomad
cannot tell an edit from an older copy yet: see
[the FAQ](/claude-nomad/faq/#i-have-local-changes-to-push-and-remote-changes-to-pull-what-order-do-i-run-them-in)
if another machine updated a file you already have. If two machines edited the same file, the last
push wins on both; the same FAQ answer says how to get the other text back. This works for any
project, with or without GSD.

## gsd-owned hooks and agents are not synced

GSD installs `hooks/` and `agents/` on each machine, so nomad does not sync them. If it did,
machines with different GSD versions would overwrite each other's files. You cannot add these names
through `sharedDirs` either.

## gsd-owned hook entries in settings are not synced

GSD also adds its hook commands to `~/.claude/settings.json` and updates them at every session
start. Nomad treats a hook as GSD's when its script name starts with `gsd-`:

- **On pull,** GSD's entries are left out of the generated `settings.json`, and GSD adds its own.
- **On push,** entries that an older nomad saved in `shared/settings.base.json` are removed once,
  after a backup. Until then, `nomad doctor` shows an info line about it.
- **In previews,** `nomad diff` and `--dry-run` leave them out too.

**Your own hooks still sync.** Run `nomad capture-settings` to save one. If the repo does not have
it yet, `nomad pull` leaves `settings.json` as it is and exits with code 6 until you do. See
[pull](/claude-nomad/commands/#settings-the-sync-repo-does-not-have) and
[capture-settings](/claude-nomad/commands/#capture-settings).

## gsd-prefixed skills are excluded

Skills whose folder name starts with `gsd-` belong to GSD, which installs them on each machine. Pull
never touches them, and push removes any that an older nomad put in the sync repo, as long as
`~/.claude/skills/` is a real folder. Claude Code's own `synced/`, `.trash/` and `.staging/` folders
do not sync either. All your other skills do; see
[`push`](/claude-nomad/commands/#skills-project-claude-and-shared-config).

## Same version everywhere

You can install the same `@opengsd/gsd-core` version on all your machines, but nomad does not need
it. See the
[FAQ](/claude-nomad/faq/#can-i-pin-a-gsd-version-to-keep-hook-scripts-byte-identical-across-hosts).

## .claude extras filtering

When a project opts in its own `.claude/`, everything in it is synced except files its `.gitignore`
hides, files named like a credential, Claude Code's `worktrees/`, and the names on the never-synced
list, such as `settings.local.json`, `history.jsonl`, `projects/`, `sessions/`, `plans/` and
`todos/`. The full list is `CLAUDE_EXTRA_NEVER_SYNC` in `src/core/config.never-sync.ts`, and push
checks it a second time before it commits.

## The one manual step

Install GSD on every new machine. `nomad pull` does not do that for you:

```bash
npm i -g @opengsd/gsd-core
```

Your skills, settings, sessions and project extras arrive with `nomad pull`.
