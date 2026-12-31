# @notrecode/annotations

Annotations on a thread, ported from DSH's chat annotations (`@dshfiles/chat`, MIT: `AnnotateSelection.tsx`,
`annotate-selection.ts`, `annotation-anchors.ts`): select a passage of the thread, press Annotate, say what you think of
it. Each annotation waits as a draft attachment of your next message to that thread, which carries it to the agent as a
quote and a comment.

| Operation             | What it does                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `annotations.add`     | Quotes a passage with a comment as a draft of the caller's next message to the thread.                                         |
| `annotations.update`  | Changes one draft's comment.                                                                                                   |
| `annotations.remove`  | Deletes one draft (`id`, or the `idempotencyKey` its add was sent with) or all of them (`confirm: true`).                      |
| `annotations.list`    | The caller's drafts of a thread, numbered in the order they were made.                                                         |
| `annotations.watch`   | The drafts, then every change, and each passage `annotations.reveal` asks to show.                                             |
| `annotations.reveal`  | Every view of the thread the caller has open scrolls to the passage and washes it for a moment.                                |
| `annotations.send`    | Posts every draft as one message to the thread, another one (`to`) or a new one (`to: "new"`), and starts the turn there.      |
| `annotations.sent`    | The caller's sent annotations of a thread, with the agent reply that answered each when one can be told for sure.              |
| `annotations.discuss` | Sends every draft to the thread's people, never the agent: each becomes a discussion (comments) on its `path:line` or message. |

A draft quotes a passage of the thread, or lines of a workspace file (`path`, `startLine`, `endLine`): the Files panel's
comments (`@notrecode/tools-core`) are annotations, so the one draft list carries both. A file quote reaches the model as
`Annotation 1 on src/a.ts:4-5:` with the code fenced, the timeline draws `path:line` and the code's first line.

Drafts are one person's on one thread, kept in this plugin's SQLite table: a reload or a second device keeps them,
another participant never sees them.
Sending drafts when the caller's rights are unknown (no members plugin) is on purpose: a solo home has one person, and a guest cannot exist without members. Sending is a `messages.send` contribution: `prepare` adds the sender's drafts as
quote parts (`@notrecode/threads` `quotePartKind`), `finalize` settles them once the message is written, so a failed send
keeps them. The agent loop gives each quote to the model as a Markdown quote with its comment; the web timeline draws
them as quote blocks in the sent message; `notre threads messages` prints them.

A message steered into the running turn (`agent.steer`) and a queued one (`agent.queue.add`) take the drafts they list
the same way.

On the page a draft exists from the press, before the server answers (`src/ui/local-drafts.ts`, over
`@notrecode/web-plugin/draft-annotations`). It reads as one thing at a time:

- saving: grey words, a grey dashed underline and pin, "Not saved yet, saving…" beside it, and its own count in the
  composer's chip ("3 annotations, 1 saving");
- saved: the coloured underline and pin;
- not saved: no underline, the reason and Retry beside it.

It can be edited and deleted in every state. One state machine per draft (`src/ui/draft-machine.ts`, XState) decides what
is sent next, and one sender per draft sends it, so two writes never land in the wrong order and the last thing the person
did wins. A draft whose add was not answered yet is deleted by its `idempotencyKey`; the server remembers that key, so the
add that arrives after brings nothing back. A retry sends the first key again, so a save whose answer was lost is not made
twice. A change to a draft that another tab deleted or sent says so once.

What the server has not confirmed is also kept on the device (`src/ui/kept-drafts.ts`, `localStorage`), and a reload or the
next open tab takes it up again. Each page holds a browser lock while it lives, and only the holder of a page's lock sends what
that page wrote, so two tabs never both do. On a plain http address, which has no locks, a page cannot be sure that
another one has ended: what a closed tab left shows in the others as not saved, and Retry in one of them saves it and takes it
from the rest. A reload of the same tab, and a delete already pressed, still finish by themselves. It is lost only when the
browser's storage is full. A send takes the drafts out of the chip in the same step as the words and the
pictures, and a refused send puts all of them back.

The web UI is three islands: the timeline layer (`thread.body`: the Annotate button, the comment box, the drafts'
underlines with a numbered margin pin and one popover each, one pin for the drafts that start on one line, the reveal;
any posted message is annotated, a person's as an agent's, and the quote keeps its message id; the layer draws only when `reader` is not `view`, so a viewer reads
without Annotate), the composer chip (`thread.composer.attachments`,
beside the images: "N annotations", its list, ×; it emits `IslandEvents.SendableChanged`, so Send and Enter send the
drafts alone from an empty draft) and the Annotations panel (`page.annotations.list`). Every action is a
page command: `page.annotations.add`, `.edit`, `.remove`, `.list`, `.reveal`, `.send`, `.discuss`.

Delta from DSH: the underline marks the quoted words themselves (CSS Custom Highlights, no element wraps the text), one
pin per line in the margin at the passage's first line instead of a column of numbered markers, and one popover at a time
instead of a stack; on a phone the underlined text is what a finger presses. Drafts whose passages start on one line, or
so near that their pins would cover each other (`src/ui/pins.ts`), share a pin that names them ("1–2", "1,4", "1+2" for
the first and two more), and its popover lists each with its own Edit, Delete and Retry; such a line has its pin on a
phone too. Drafts survive a reload. DSH's
"Quote text" action is left out.

## Design: comments on code lines

Annotations are the one way to comment on lines, in a change or a plain file (golden rule 15): a code comment is the same
draft as a quote, with a `path` and lines; the comments plugin is people-only discussion the agent never reads. After
GitHub's review: a line-number press selects, Shift-press extends a range, the box opens under the last line, pending
comments stay as cards under their lines, and one foot bar (Graphite's submit bar) counts them and sends them all to a
chosen thread. The agent reads `path:start-end` and the fenced code before the comment, as Cursor's and VS Code's "Add to
chat" send it. "Comment on lines 4–5" stays visible under a selection, since a phone has no hover.

A code comment is anchored by its `revision` (the change or commit id it was made on), `path`, line, `side` and
`lineHash`, a hash of the line's content with its whitespace collapsed (`@notrecode/annotations/anchor`). `reanchor`
places it on today's text: the same line when it still matches, the nearest line with the same content when it moved,
Outdated when no line matches. Migration `004-annotation-anchor` adds the columns and fills `line_hash` from each
stored quote in place.

## Design: a commenter's comments go to people (multiplayer M15)

A commenter (the `comment` right without `queue`) drafts like anyone but never reaches the agent. `annotations.list`
answers `canDiscuss` for such a caller while the comments plugin is loaded, and the Annotations card and the Files
panel's foot bar offer "Send to people" in Send's place. `annotations.discuss` calls `comments.add` by id as the caller,
once per draft, in order: a line draft becomes a discussion on `path:line` (its first line; a range starts with
"Lines 4–5:"), which quotes the line and reads Outdated once it is edited; a passage becomes a discussion on its message,
the passage quoted. A removed line (`side: old`), a passage outside any message and a line the caller cannot read (a
guest has no `fs.readText`) stay drafts. Nothing reaches the thread's messages, so the agent reads none of it. The
Review panel draws the open line discussions under each file's code, their lines marked, for everyone who reads the
thread.
