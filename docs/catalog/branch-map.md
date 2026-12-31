---
readme: plugins/branch-map/README.md
---

See every agent's branch in the repository on one map: main runs along time, each bookmark or workspace leaves it at the revision it forked from, and the tip says whether the branch waits on you, has a conflict, is landing, is being worked on, is idle or has landed. Press N for the next branch waiting on you, Enter for its details and O to open its thread; ⌘K finds a branch or a revision by name, thread or change id.

## Use cases

1. **Morning triage**: open Branch map from the palette; the counts say how many branches wait on you, N flies to the cheapest one to unblock.
2. **Where did this change go?**: ⌘K, type a change id prefix, Enter opens the branch holding it.
3. **What stands on what**: Alt+arrows walk a stack from parent to child; the drawer lists the whole stack.

## Key settings

1. `branch-map.windowDays`: how many days of idle branches the map keeps (default 14).
