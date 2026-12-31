---
readme: plugins/activity/README.md
recordings: plugins/activity/artifacts/activity.txt
---

What happened recently, as one timeline: runs, guard decisions, traces, background failures, trigger runs, plugin generations and server sessions, newest first. One call reads every kind once and reports the kinds that could not be read, so nothing is stored here and nothing runs until asked.

## Use cases

1. **Answer "what happened in the last hour?"**: `notre activity --since 2h` lists the recent rows of every kind, each with the command that digs in (`notre runs inspect <id>`, `notre plugins history`).
2. **See why a kind is missing**: a kind whose plugin is off reports `unavailable` with the plugin to enable, and one the caller may not read reports `withheld` with the read to ask for; neither hides the other kinds.
3. **Watch a phone client without widening its reach**: `activity.list` is one `@default` read, and each kind re-checks the caller's grant, so a paired device never sees another participant's sessions through it.

## Key settings

1. `activity.kinds`: which kinds the timeline fans out over; dropping one hides that kind without disabling its owner's other reads.
2. `activity.limit`: the newest n entries a call returns when it names none.
