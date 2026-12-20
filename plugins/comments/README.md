# @notrecode/comments

People's comments on a thread (multiplayer M7 and M13, [plans/work/multiplayer.md](../../plans/work/multiplayer.md)):
a discussion anchored on one message, one tool call or one line of a workspace file, replies under it, Resolve and
Reopen, and `@name` mentions that reach the person's inbox. Comments are for the people sharing a thread: they live in
this plugin's own SQLite table, never in the thread's messages, so the agent's context, which is built from messages,
never reads them.

| Operation          | What it does                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `comments.list`    | A thread's comments, oldest first, and whether the caller may comment; `message`, `toolCall` or `path` (with `line`) narrows.  |
| `comments.watch`   | The same, then all of them again after every change.                                                                           |
| `comments.add`     | A new discussion on one anchor (`message`, `toolCall`, or `path` and `line`), or a reply when `replyTo` names a comment of it. |
| `comments.resolve` | Resolves (`resolved: true`) or reopens a discussion, named by any of its comments.                                             |
| `comments.edit`    | New words for a comment the caller wrote; it then reads edited (`editedAt`) and its earlier words are kept (D84).              |

Discussions are one level deep, as Linear's: a reply to a reply joins the discussion's first comment. Each comment keeps
what its anchor quoted as its excerpt and its author's name at the time it was written (`participants.resolve`,
decision D23), so a rename never rewrites who said what. Nothing is deleted: a resolved discussion stays readable and
reopens, and an edited comment's earlier words stay in `comment_edits`, never shown and never overwritten.

Rights: with the members plugin, `comments.list` and `comments.watch` need `read` on the thread and `comments.add`,
`comments.resolve` and `comments.edit` need `comment`, which commenters (an invitation's default for a named person, D17)
and members hold and viewers do not. `canComment` in every answer says which, so a page draws Comment only for someone
who may use it; `editable` names the caller's own comments, the only ones they may edit (not even the thread's owner
edits another person's, `CommentNotYours`); `canSend` says whether they may write in the thread's message box (`queue`),
so only then does a comment offer Quote (D85): the comment goes into that box as a markdown blockquote under its author
through the page's `composer.type`, and nothing is sent.
Without the members plugin nobody is refused. The anchored message is read through `messages.list` as the caller, so a
caller who cannot read the thread cannot comment on it either way.

Mentions: `@notrecode/comments/mentions` is an observer of `comments.add` the runtime hands the inbox (`mentionObservers`),
so neither plugin imports the other; the inbox gives every participant a comment mentions (`@id` or a directory name,
resolved like a message's mentions) a `mentioned` row on that thread titled "Lee mentioned you in a comment"; the commenter
never gets one. A reply also tells the people already in its discussion (multiplayer M27): the first comment's author
("Sam replied to your comment") and everyone who replied before ("Sam replied in a discussion you are in") each get a
`replied` row (the inbox's own Replies category, mutable apart from Mentions), unless the reply mentions them (the
mention stands for it), they wrote it, they are a guest (no inbox), or they can no longer read the thread (the inbox asks
`threads.get` as each of them; a comment's mentions pass the same check). Both rows open the thread at the discussion: the message or tool call it hangs on comes into view; a line's
discussion opens the thread.

## Anchors

Every comment carries `anchor: {kind, id, excerpt, rev}` and, on each read, `anchorState`:

| `kind`     | `id`          | `excerpt`                                                | `rev` (digest of)      |
| ---------- | ------------- | -------------------------------------------------------- | ---------------------- |
| `message`  | message id    | the message's words                                      | the message's words    |
| `toolCall` | the call's id | the tool and what it acted on (`shell.run rm -rf build`) | the tool and its input |
| `diffLine` | `path:line`   | the line as it read                                      | the line as it read    |

A message (an edit forks the thread) and a recorded tool call never change, so they read `current`. A line comment is
read back through `fs.readText` as the caller, in the thread's workspace: `outdated` once that line differs or the file
is gone (GitHub's Outdated label), `unknown` when the file cannot be read (no file tools, a refused read). The excerpt
is kept either way, and an outdated discussion still takes replies. The line is the workspace file as it reads now, the
new side of a diff; an inserted line above moves the text and also reads `outdated` (no line tracking yet).

On the page, a tool row's meta (`timeline.tool.meta`) carries the same Comment island as a message, shown on hover
until the call has a discussion. Line comments have no page entry yet: the diff's line comments arrive with annotations
(M14/M15), the one line-comment system.

Not yet: line comments from the diff view, the watch refreshing when a file changes (only a comment change does),
notifications for replies, "Quote in message", editing a comment.

## Design

A comment anchors to a whole message, a tool call or one line, with what it quotes kept as an excerpt (Linear's selection
quote; text ranges are later), and a line that changed reads Outdated (GitHub's pull request review). Comment sits beside the message's Copy, on hover on a desktop and always on a phone; an
open-discussion count keeps the row's actions visible (Linear's reply count). The popover follows Figma's: the excerpt on
top, the discussion, one reply field at the foot, a sheet on a phone. One level of replies (Linear); Resolve and Reopen
(GitHub), nothing deleted; mentions reuse the message mention resolver and inbox row; the members plugin guards
`comments.add`, `resolve` and `edit` with the `comment` right (Docs' and Notion's commenter role). The author edits in
place and the comment reads "edited", with when on hover (Slack, GitHub); Quote is GitHub's Quote reply. Not copied:
canvas pins, email digests, deleting a comment, an edit history people can browse.

A discussion opens on any message, a person's as well as an agent's (M31). Each comment's author shows their profile
picture before their name (Figma's and Linear's comment faces): the open card reads its authors' profiles once with
`participants.resolve` through one keyed subscription and draws a picture only for a profile of that same person and
installation, never for an agent. No picture, a refused read or a picture still loading draws the name alone, as before
(plans/work/multiplayer.md D89).
