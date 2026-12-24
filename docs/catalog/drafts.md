---
readme: plugins/drafts/README.md
recordings: plugins/drafts/artifacts/drafts-session.txt
---

Shared drafts: several people and agents co-edit one prompt, plan or note at once through a CRDT, with a resumable live feed. On by default; `notre plugins disable drafts` turns it off.

## Use cases

1. **Write a plan with an agent**: you and the agent edit the same draft; nobody overwrites the other.
2. **Prepare a prompt as a team**: two people refine one prompt live before sending it.
3. **Hand a half-written plan to an agent and keep typing**: the agent fills in the steps while you edit the goals in the same draft, and neither edit is lost.

## Key settings

1. `drafts.maxDrafts`: how many drafts one installation keeps. One draft has no size limit.
