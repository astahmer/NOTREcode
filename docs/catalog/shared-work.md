---
readme: plugins/shared-work/README.md
---

Shares selected open Workstream tasks with a maintainer service where people outside can take them. Before anything is
published, a person reads the exact public title and text of each task, which come from the Workstream board. Off only
when someone switches it off, on by default; switching it off leaves the board and every local task working.

## Use cases

1. **Offer a task to people outside**: pick open tasks, review their public text, then share them; the service lists them with their holders.
2. **Take a task and hand in its pull request**: a contributor takes a listed task, which the service grants as a claim, and hands in the pull request number when it is ready.
3. **Review changes**: an agent can preview and list tasks. Only a person can connect and share. A changed task needs another review.

## Key settings

1. There are no settings. The connection is one HTTPS origin and a workspace name, saved with the installation token as a secret reference.
2. Switching the plugin off is `notre plugins disable shared-work`; switching Workstreams off makes preview and share refuse with the switch that turns it back on.
