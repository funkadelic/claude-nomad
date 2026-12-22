---
title: Usage
description: Migrating an existing setup, upgrading the CLI, cross-OS resume, and reading push/pull output.
---

## Migrating an existing ~/.claude/

If a machine already has its own files in `~/.claude/` and you want to sync them:

```bash
# From the host that has the canonical config (the originals are not modified):
$ nomad init --snapshot   # stages shared/ and writes hosts/<NOMAD_HOST>.json from ~/.claude/
$ nomad push              # publish the captured state to the private remote

# Then, on this host or any other host that has the private remote checked out:
$ nomad pull              # materializes the symlinks
```

Pull moves each real file that the sync repo also has into `~/.cache/claude-nomad/backup/<ts>/`,
then creates the symlink (a real copy on native Windows). It leaves alone existing symlinks and any
name the sync repo does not have. A shared folder such as `commands/` is replaced as a whole, so a
file that only this machine had in it ends up in the backup.

If you ran `nomad init` without `--snapshot`, the sync repo starts with an empty `CLAUDE.md` and
empty folders. Pull and sync never replace your own files with those: they keep yours and print a
warning. Run `nomad adopt CLAUDE.md` (or `commands`, `rules`) to share yours, then `nomad push`. On
native Windows, `nomad push` alone shares them.

If nothing has been pushed to your sync repo yet, `nomad pull` and `nomad sync` stop and ask you to
run `nomad push` first. Your local files stay in place.

For what native Windows does differently, see
[Shared config on native Windows](/claude-nomad/commands/#shared-config-on-native-windows).

## Upgrading the CLI

```bash
$ nomad update
```

This runs `npm update -g claude-nomad` and prints a link to the release notes, if it can read the
installed version. It does not pull your synced config; run `nomad pull` for that.

`nomad doctor` tells you when a newer version is out:
`warning claude-nomad: <local> -> <latest> (run nomad update)`. If it cannot find out, it says
`version check skipped: could not determine latest version`.

## Cross-OS resume

Claude Code stores the original directory in each session. When you resume on a host where that path
does not exist, the picker prints a `cd <orig-cwd> && claude --resume <id>` line that fails.

Run this instead:

```bash
$ eval "$(nomad doctor --resume-cmd <session-id>)"
```

Or pipe through bash:

```bash
$ nomad doctor --resume-cmd <session-id> | bash
```

The command finds the project in `path-map.json` and prints
`cd <local-abspath> && claude --resume <id>` for this host. It does not change the session.

If the project is not mapped on this host, you see:

```text
cross session <id> not mapped on this host; add the logical to path-map.json
```

## Reading push and pull output

`nomad push` and `nomad pull` print their results in sections, like `nomad doctor`. Each line starts
with a symbol: `✓` synced, `ℹ︎` information, `⚠︎` warning, `✗` failure.

A clean `nomad push` looks like this:

```text
push on host=workstation
Sessions
  ├ ✓ claude-nomad
  ├ ✓ my-side-project
  └ ℹ︎ 4 not in path-map (run nomad doctor -v to list)
Extras
  └ ✓ claude-nomad/.planning
Leak scan
  └ ✓ no leaks
Summary
  └ ✓ summary: clean
```

Projects that are not in `path-map.json` are shown as one count. Run `nomad doctor -v` to list them.
If the leak scan finds a secret, its line becomes
`✗ gitleaks detected secrets in N session transcript(s)`, and the steps to fix it are printed below.
`nomad push --dry-run` runs the same scan.

A `nomad pull` looks similar. On native Windows it starts with a `Symlinks` section that lists what
it copied into, or removed from, the sync repo:

```text
pull on host=workstation (backup=2026-05-27T14-02-09Z)
Settings
  └ ✓ settings.json (base + workstation.json)
Sessions
  ├ ✓ claude-nomad
  └ ℹ︎ 2 not in path-map (run nomad doctor -v to list)
Extras
  └ ✓ claude-nomad/.planning
Summary
  └ ✓ summary: clean
```

The last line sums up the run. It names what was skipped:

```text
⚠︎ summary: 3 unmapped on pull (run nomad doctor -v to list)
⚠︎ summary: 2 unmapped on push, 1 collisions (run nomad doctor -v to list)
```

If a run stops before it has done anything, for example because gitleaks is missing, you only see
the error. Warnings and failures go to stderr.

### When your settings differ

- **Settings are missing here:** `nomad pull` restores them.
- **Settings exist only here** (Claude Code or GSD added them, say): run `nomad capture-settings` to
  save them, with `--host` for this machine only. `nomad pull` leaves `settings.json` as it is and
  exits with code 6 until you save or delete them. Credential settings such as `env` are different:
  capture never saves them and pull replaces them, so keep those in `~/.claude/settings.local.json`.
- **A setting has different values here and in the repo:** `nomad doctor` cannot tell which is
  newer. Run `nomad diff` to compare. `nomad pull` takes the repo's value. (If you added a field or
  list item inside a setting, pull stops as above.) To keep yours, put it in the base or host file.

See [settings drift](/claude-nomad/commands/#settings-drift) for all cases.
