---
readme: plugins/thread-notify/README.md
---

An agent that starts another thread does not have to poll it: when that thread finishes a turn, its creator hears the
status and a short answer. A question, a failure or a stopped goal wakes you at once. A finished turn waits for your
next turn; you are woken for it only when nothing else will wake you. Delegated subagents keep delegation's own
report.

## Use cases

1. **A lead agent splits the work and answers a person**: it calls `threads.create` per task, prompts each thread, and
   ends its turn; every finished thread posts one notification back with `completed`, `failed` or `cancelled` and a bounded
   answer, so a thread that stopped with a question is not forgotten for hours.
2. **An agent watches a thread a person owns**: `messages.send { "watch": true }` subscribes its own thread before the
   target's turn ends, and `threads.unsubscribe { "threadId": "<that thread>" }` stops the notifications.
3. **Change how much of an answer comes back**: raise `thread-notify.previewChars` when the finished threads end with long summaries the lead needs to read whole, lower it to keep the lead's context small.

## Key settings

1. `thread-notify.previewChars`: how much of the finished turn's last answer one notification quotes (default 320).
