---
readme: plugins/triggers/README.md
screenshots: plugins/triggers/artifacts/desktop-wake-01-menu.png, plugins/triggers/artifacts/desktop-wake-02-scheduled.png, plugins/triggers/artifacts/phone-wake-02-scheduled.png
recordings: plugins/triggers/artifacts/wake.txt
---

The one wake primitive: a source (timer, run state, message, process, test, webhook, event, poll, script), an optional filter and an action. Anything can wake an agent.

## Use cases

1. **Wake me when CI fails**: a webhook or poll trigger on the CI status posts to the thread and starts the agent with the failure.
2. **Remind an agent later**: `notre wake` (or `wake.me`) schedules a follow-up turn in an hour, tomorrow or on a cron.
3. **React to a dev server crash**: a `process` trigger restarts the server and tells the thread what was in the last log lines.

## Key settings

1. `triggers.maxDepth`: how many triggers may run in a chain before the loop guard stops it.
