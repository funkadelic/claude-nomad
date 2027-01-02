---
description:
  Send this machine's ~/.claude/ changes and sessions to the shared repo. Runs nomad push. Stops and
  sends nothing when the scan finds a secret. Pass --dry-run to preview.
disable-model-invocation: true
argument-hint: '[--dry-run] [--full-scan]'
---

!`nomad push $ARGUMENTS`
