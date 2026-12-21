# Incidents

One file per incident that cost shared state: main red for more than an hour, a landing lost or pushed wrong, queued
work or data lost, a fleet host down, a forced or sideways push. A red test fixed within the hour or a refused gate is
not an incident: its fix and its commit body are the record.

Name the file `YYYY-MM-DD-<what-broke>.md` and write it the same day, while the logs still exist. Keep logs and
captures in `.tmp/<topic>/<date>/` and name them; quote only the lines that prove a claim.

## Template

```markdown
# <What broke>, YYYY-MM-DD

Status: `OPEN` | `FIXED` (<commit or change id>)

## Impact

What stopped, for whom, from when to when (local times, timezone named).

## Timeline

1. HH:MM — what happened, with the command, run id or seq that shows it.

## Root cause

One falsifiable sentence, and the evidence that proves it.

## Fix

The change that removes the cause, and the regression check that fails before it and passes after.

## Rule

The rule that would have prevented it, and where it now lives (`AGENTS.md`, a skill, a guard test). None? Say why.
```
