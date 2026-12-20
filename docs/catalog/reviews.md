---
readme: plugins/reviews/README.md
screenshots: plugins/reviews/artifacts/desktop-review-01-card.png, plugins/reviews/artifacts/desktop-review-02-comment.png, plugins/reviews/artifacts/desktop-review-03-accepted.png, plugins/reviews/artifacts/phone-review-01-card.png
recordings: plugins/reviews/artifacts/review.txt
---

Review gates: a run ends in review with its diff, files, commands and tests, and waits for a person or a reviewer agent to accept, request changes or reject. Also approval envelopes.

## Use cases

1. **Review agent changes like a pull request**: comment on diff lines, request changes, and the text goes back to the agent as its next turn.
2. **Let a reviewer agent go first**: `reviews.mode: agent-then-human` has a second agent review before you see it.
3. **Pre-approve a bounded action**: an envelope approves one operation with fixed inputs for a while, so an agent can run it unattended.

## Key settings

1. `reviews.mode`: who reviews a finished run: off, a human, an agent, or an agent then a human.
2. `reviews.integrateOnAccept`: integrate the thread workspace onto the base bookmark when a review is accepted.
