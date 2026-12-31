---
readme: plugins/pr-steward/README.md
---

Watches a GitHub pull request for a thread: wakes the agent on review comments or failing CI, keeps the branch updated, and never merges on its own. Off by default.

## Use cases

1. **Babysit a pull request while you sleep**: the steward feeds reviewer comments and CI failures back to the agent as they arrive.
2. **Keep a long pull request mergeable**: it runs `gh pr update-branch` whenever the base moves ahead.
3. **Never merge something the agent rushed**: the steward keeps the branch fresh and answers reviewers through the agent, but merging stays a person's click.

## Key settings

1. `pr-steward.every`: how often the steward checks the pull request.
