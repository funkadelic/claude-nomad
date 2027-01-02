---
title: Claude Code plugin
description:
  Optional companion plugin for Claude Code. Adds /nomad slash commands, a session-start drift check
  and a hint about config you have not pushed.
---

claude-nomad ships an optional Claude Code plugin. It puts the everyday nomad commands one slash
away inside a Claude Code session, warns you at session start when your synced setup has
drifted, and tells you when you changed shared config and have not pushed it. `/nomad:sync` and
`/nomad:push` run in preview mode; a real sync or push needs a terminal (see below).
The plugin is a thin convenience layer: it shells out to the `nomad` binary and adds no sync logic of
its own.

## What you need first

The plugin wraps the `nomad` CLI, so install the CLI before using the plugin:

```sh
npm i -g claude-nomad
```

**Minimum CLI version: `>= 0.57.0`.** Each nomad release includes the plugin, with the same version
number. The two do not have to match, but `/nomad:sync` calls `nomad sync`, which first shipped in
0.57.0. On an older CLI that command errors, and on one older than 0.35.0 `/nomad:clean` does too.
Run `npm i -g claude-nomad` to update to the latest version if needed.

If `nomad` is not installed, the slash commands fail with a `command not found` error from the shell,
and the session-start check and the hint stay silent. So you can enable the plugin everywhere without
it complaining on machines that do not use nomad.

## Install

Add the marketplace catalog, then install the plugin from it:

```text
/plugin marketplace add funkadelic/claude-nomad
/plugin install nomad@claude-nomad
```

If you install it mid-session, run `/reload-plugins` to activate the commands right away.

To update the plugin later, run these in a terminal and restart Claude Code:

```sh
claude plugin marketplace update claude-nomad
claude plugin update nomad@claude-nomad
```

To try it for a single session without installing, point Claude Code at the plugin directory:

```sh
claude --plugin-dir ./.claude-plugin/nomad-plugin/
```

## Commands

Each command runs the matching CLI subcommand and prints its output back into the session. See the
[full command reference](/claude-nomad/commands/) for what each one does in detail.

| Command         | Runs                      | Notes                                                              |
| --------------- | ------------------------- | ----------------------------------------------------------------- |
| `/nomad:sync`   | `nomad sync --dry-run`    | Preview only: the pull preview, then the push preview (see below). |
| `/nomad:pull`   | `nomad pull`              | Accepts `--dry-run` to preview without applying.                  |
| `/nomad:diff`   | `nomad diff`              | Offline, read-only preview of what a pull would change.           |
| `/nomad:push`   | `nomad push --dry-run`    | Preview only. A real push must run in a terminal (see below).     |
| `/nomad:doctor` | `nomad doctor`            | Read-only health check: symlinks, settings drift, path-map, more. |
| `/nomad:clean`  | `nomad clean --backups`   | Prunes the backup cache. Pass `--keep <N>` to trim recent ones.   |

### Why push and sync are preview-only

A real `nomad push` runs a secret-scanning pipeline and, on a hit, an interactive recovery menu to
redact, allow, or drop the finding. That menu needs a real terminal, which the plugin's I/O context
cannot provide. `nomad sync` runs that same push pipeline as its second half. So `/nomad:push` and
`/nomad:sync` are limited to `--dry-run`. To push or sync for real, open a terminal and run
`nomad push` or `nomad sync` directly.

## Session-start drift check

When a Claude Code session starts (including `--resume`, `/clear`, and after a compaction), the
plugin quietly runs `nomad doctor` and surfaces any warnings or failures into the session. If
everything is healthy, it says nothing. The check is read-only, never writes to `~/.claude/`, and
always lets the session start even if doctor reports a problem.

## Hint about config you have not pushed

When you or Claude change shared config on this machine, the plugin shows you one line after Claude's
next reply:

```text
nomad: my-statusline.cjs changed and is not synced yet. Run `nomad push` to send it.
```

It covers your shared files, your skills, the files in `hosts/` and `path-map.json`. Sessions and
project files such as `.planning/` are left out. It names each file once per session, until you
push. The line is only for you: Claude does not see it, and nothing is pushed for you.

These changes do not show up in the hint:

- **`~/.claude/settings.json`**: nomad generates this file. The session-start check reports edits to it.
- **Shared files on native Windows, other than skills**: they are copies there, not links.
- **A skill file that you deleted or set back to an older text**: it looks like a change from another
  machine.
- **Links in your skills folder.**
