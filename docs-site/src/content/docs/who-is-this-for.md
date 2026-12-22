---
title: Who is this for
description: The two situations claude-nomad is built for, and who gets the most out of it.
---

claude-nomad is for people who use Claude Code on more than one computer, or are about to.

## 1. Migrating to a new machine

You have a new laptop, workstation or remote box, and want your skills, settings, slash commands and
past conversations on it.

Push from the old machine once and pull on the new one. Claude Code stores sessions by project path,
and that path is often different on the new machine, so nomad puts each session where Claude Code
looks for it there. Nothing on the old machine is changed or deleted. Afterward you can keep using
nomad or stop.

## 2. Keeping multiple machines in sync

You switch between two or more machines, such as a desktop and a laptop, and want them to stay the
same.

Run `nomad sync` when you sit down at a machine. It pulls what your other machines pushed, then
publishes your local changes. Skills, commands, rules and settings stay the same everywhere, and
conversations you started elsewhere are there too. Each machine can still have its own model, MCP
server URLs and environment variables.

## Works across platforms

claude-nomad runs on macOS, Linux, WSL2 and native Windows, with the same commands. Native Windows
keeps real copies instead of symlinks; see the [Quickstart](/claude-nomad/quickstart/#windows).

## What it is not

claude-nomad only syncs Claude Code. For backups or other dotfiles, use another tool. Credential
files never sync, and everything else is scanned for secrets before a push; see
[Security](/claude-nomad/security/).

If you use Claude Code on one machine and do not plan to move, you do not need it.

To set up, head to the [Quickstart](/claude-nomad/quickstart/).
