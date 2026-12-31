---
readme: plugins/notret3-stash/README.md
---

Mod+S in the message box stashes the composer draft and its attachments and clears the box; in an empty message box it
puts the newest stashed draft back. Up and Down in an empty message box recall the thread's sent prompts. Nothing is
sent. Off until the NOTREt3 pack turns it on; when on, the page calls `composerStash.push` and `composerStash.take`,
which keep each person's stack private on the server.

## Use cases

1. **Save a half-written prompt to ask something else**: press `Mod+S`; the draft and its attached files leave the box
   for the stash, and the same key in the empty box brings the newest one back with its attachments.
2. **A draft from another thread**: the stash belongs to the person, not one thread, so a prompt set aside in one thread
   can be recalled in another.
3. **Earlier prompts**: Up and Down in an empty message box walk the thread's sent prompts without touching the stash.
