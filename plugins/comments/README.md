# @notrecode/comments

People's comments on a thread (multiplayer M7 and M13, [plans/work/multiplayer.md](../../plans/work/multiplayer.md)):
a discussion anchored on one message, one tool call or one line of a workspace file, replies under it, Resolve and
Reopen, and `@name` mentions that reach the person's inbox. Comments are for the people sharing a thread: they live in
this plugin's own SQLite table, never in the thread's messages, so the agent's context, which is built from messages,
never reads them.

| Operation              | What it does                                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `comments.list`        | A thread's comments, oldest first, and whether the caller may comment; `message`, `toolCall` or `path` (with `line`) narrows.                               |
| `comments.watch`       | The same, then all of them again after every change.                                                                                                        |
| `comments.add`         | A new discussion on one anchor (`message`, `toolCall`, `path` and `line`, or `anchor` of a declared kind), or a reply when `replyTo` names a comment of it. |
| `comments.anchorKinds` | The kinds of thing a comment can be on, each with the plugin that declares it.                                                                              |
| `comments.resolve`     | Resolves (`resolved: true`) or reopens a discussion, named by any of its comments.                                                                          |
| `comments.edit`        | New words for a comment the caller wrote; it then reads edited (`editedAt`) and its earlier words are kept (D84).                                           |

Discussions are one level deep, as Linear's: a reply to a reply joins the discussion's first comment. Each comment keeps
what its anchor quoted as its excerpt and its author's name at the time it was written (`participants.resolve`,
decision D23), so a rename never rewrites who said what. Nothing is deleted: a resolved discussion stays readable and
reopens, and an edited comment's earlier words stay in `comment_edits`, never shown and never overwritten.

Rights: with the members plugin, `comments.list` and `comments.watch` need `read` on the thread and `comments.add`,
`comments.resolve` and `comments.edit` need `comment`, which commenters (an invitation's default for a named person, D17)
and members hold and viewers do not. `canComment` in every answer says which, so a page draws Comment only for someone
who may use it; `editable` names the caller's own comments, the only ones they may edit (not even the thread's owner
edits another person's, `CommentNotYours`); `canSend` says whether they may write in the thread's composer (`queue`),
so only then does a comment offer Quote (D85): the comment goes into that box as a markdown blockquote under its author
through the page's `composer.type`, and nothing is sent.
Without the members plugin nobody is refused. The anchored message is read through `messages.list` as the caller, so a
caller who cannot read the thread cannot comment on it either way.

Mentions: `@notrecode/comments/mentions` is an observer of `comments.add` the runtime hands the inbox (`mentionObservers`),
so neither plugin imports the other; the inbox gives every participant a comment mentions (`@id` or a folder name,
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

A plugin declares any other kind of thing with `commentAnchor` (`@notrecode/comments/anchors`): its `kind`, `plugin`, `label`
and a `resolve(owner, id)` that answers the thing as it reads now (`{id, excerpt, rev}`) or undefined. `comments.anchorKinds`
lists every declared kind with its plugin. A comment on a kind nobody declares is stored and listed with the excerpt the
caller gave (`anchor: {kind, id, excerpt}`) and no digest. `toAgent` is stored in the declaration only: nothing pushes a
comment into an agent yet. A comment without a digest reads `unknown`.

A deleted message, tool call, file or plugin target reads `gone`. A failed or incomplete read is `unknown`.
A file line stays `current` at its original position or follows a unique match for its full content. A changed
line or ambiguous move reads `outdated`. The stored excerpt stays with the discussion in every state.

On the page, a tool row's meta (`timeline.tool.meta`) carries the same Comment island as a message, shown on hover
until the call has a discussion. Line comments have no page entry yet: the line comments of the changes arrive with annotations
(M14/M15), the one line-comment system.

Not yet: line comments from the changes panel, the watch refreshing when a file changes (only a comment change does),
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
