---
description:
  Save settings that are only in this machine's settings.json to the sync repo, so that the next
  pull keeps them. Pass --dry-run to see which, then --yes to save them.
disable-model-invocation: true
argument-hint: '[--dry-run | --yes] [--host]'
---

!`nomad capture-settings $ARGUMENTS`
