---
readme: plugins/assist/README.md
---

Shows an agent the open help sessions in which this installation helps another machine: whose machine it is, the scope, when each session started and ends, and how many tools were granted. It never shows their credentials and changes nothing. On by default; `notre assist` and `notre get-help` work with it off.

## Use cases

1. **Which machines am I helping right now**: ask an agent, and it reads `assist.list` instead of guessing from old messages.
2. **How long a session still runs**: each row says when it started and when the helped side ends it, so a longer job is not started a minute before the end.
3. **What the helped side allowed**: each row names the scope (`read`, `files` or `shell`), so an agent does not plan a change it may not make.
