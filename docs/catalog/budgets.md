---
readme: plugins/budgets/README.md
screenshots: plugins/budgets/artifacts/budgets-desktop-01-header.png, plugins/budgets/artifacts/budgets-desktop-02-settings.png, plugins/budgets/artifacts/budgets-phone-01-header.png
recordings: plugins/budgets/artifacts/budgets-session.txt
---

Budgets refuse a call before it overspends: limits on cost, tokens, model calls, wall time or subscription quota, per installation, project, thread, agent or run tree. Off until you define a budget.

## Use cases

1. **Cap an overnight agent**: a 5 USD budget on a thread pauses its runs at 100 % and sends a notification at 80 %; you resume or raise it from the inbox.
2. **Share a subscription fairly**: a quota budget per participant keeps one person from draining the team account.
3. **Override once**: `notre budgets override` lets one blocked call through, recorded, without raising the limit.

## Key settings

1. `budgets.maxOutputTokens`: output tokens a model call is assumed to spend when the budget checks it before the call.
