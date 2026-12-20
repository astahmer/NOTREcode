---
readme: plugins/spaces/README.md
recordings: plugins/spaces/artifacts/spaces-session.txt
---

A titled tree of Markdown pages scoped to a thread, a project or the team, which people and agents edit at the same time. Each page body is a shared draft, so an agent edit merges with a person typing, and every edit leaves a revision you can rewind. Off by default.

## Use cases

1. **Plan a launch with an agent**: the agent appends the risks it found while you type the schedule in the same page; neither edit overwrites the other.
2. **Keep a project's notes together**: one space per project, a page per topic, each addressed by the path an agent holds (`launch/plan`).
3. **Undo a bad edit**: list the revisions and restore an earlier one; everyone editing the page sees the rewind, not a desync.

## Key settings

1. `spaces.checkpointSeconds`: how often a person's edits become a revision (agent edits always do).
2. `spaces.maxRevisionsPerPage`: how many revisions a page keeps; the oldest go first.
3. `spaces.maxPages`: how many pages the installation keeps across every space.
