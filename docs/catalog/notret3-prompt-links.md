---
readme: plugins/notret3-prompt-links/README.md
---

A prompt link opens a new-thread draft with its prompt, project and model filled in and never sends it. Off until the
NOTREt3 pack turns it on; when on, `/?prompt=…&repo=…&provider=…&model=…` fills a draft for the person to read and send,
and `notre prompt-links make` builds one.

## Use cases

1. **A one-click fix from a runbook, alert or pull request comment**: open the link and the prompt is in a new draft,
   ready to review and send, never sent for you.
2. **Share a prompt with a repository and model**: `notre prompt-links make --prompt "Fix the build" --repo acme/widget
   --provider scripted --model alt` gives a link that opens in that project with that model picked.
3. **A link from somewhere else**: an unknown project or model still opens the draft and says in a notice what it could
   not apply and what to do next; a malformed link says what to fix and opens nothing.
