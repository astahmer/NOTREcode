---
readme: plugins/next-prompt/README.md
---

Suggest next prompt: after a turn you started, the empty composer shows the message you will likely send next as grey text. Tab or → puts it in as a draft you can edit, Escape hides it, and it is never sent by itself. Off by default, because each prediction spends one extra model request.

## Use cases

1. **Keep a long task moving**: after the agent reports that the tests pass, the composer already reads "commit and open a pull request", and Tab takes it as a draft to adjust.
2. **Answer an agent's question fast on a phone**: the agent asks whether to also update the docs; the arrow button fills in the likely answer, which saves typing on a small keyboard.
3. **Follow the usual next step of a workflow**: after a review lists its findings, the composer proposes "fix the first finding", and typing anything else hides the suggestion at once.

## Key settings

1. `next-prompt.model`: the small model that writes the prediction; without it nothing is predicted and no request is made.
2. `next-prompt.maxExcerptChars`: how much of the thread's newest messages the prediction reads.
