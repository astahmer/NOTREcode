# @notrecode/side-chat

A side chat about the current thread (VISION 3.24): a child thread that reads that thread's transcript as
read-only context, answers in its own thread, and never posts into the parent unless the user copies one answer over.

## Operations

| Operation              | What it does                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `threads.side.open`    | Opens the side chat of one thread and reads it; a parent keeps one side chat, so opening again reuses it.                                                    |
| `threads.side.ask`     | Asks a question in the side chat: the question enters the side thread with the parent transcript as context, and the side thread's agent turn answers there. |
| `threads.side.promote` | Copies one or more side-chat answers into the parent as one note, attributed to the caller, in the order given, marked with the `side-chat.note` part.       |

The parent transcript is read with `messages.list` and never written: `threads.side.open` and `threads.side.ask` post
only into the side thread, and the only write into the parent is `threads.side.promote`'s note.

## Promoting several answers

`threads.side.promote` takes `messageIds`, 1 to 20 answers of that thread's own side chat, repeated ids collapsed to the
first mention. It writes one note: `From a side chat (<side chat id>), <n> answers:` and then each answer, in the order
the ids were given, separated by `---`. The note's `side-chat.note` part carries `{ sideChatThreadId, messageIds }` in
that order, so a client can tell which answers it holds. Every id is checked before anything is written — an id that is
the question, a person's own message, a tool call with no text, or a message of another thread fails the whole call and
promotes nothing, and the refusal names the offending id.

From the CLI the ids are the repeatable `--message-ids` flag (`notre threads side promote --help` prints it): copy two
answers with `notre threads side promote <thread> --message-ids <first> --message-ids <second>`. The TUI's `p` and the web
panel's Promote button still copy the one selected answer, as `messageIds: [id]`.

## Surfaces

1. Web: the side panel, opened from the palette (`Ask in a side chat`), 390 px as a sheet.
2. TUI: the `side` screen (`/side`), rows are the side chat's messages, `a` asks and `p` promotes.
3. CLI, MCP and agents: `notre threads side open|ask|promote`, the exposed tools of the same three operations.

## Settings

`plugins.builtin.side-chat`: `transcriptChars` (default 12000) and `transcriptMessages` (default 40), the bounds of the
context one question carries. One message keeps 1500 characters.

## Tests

`plugins/side-chat/test/side-chat.test.ts` boots the local runtime with SQLite and a scripted model: it proves one side
chat per parent, that opening and asking post nothing into the parent, that the transcript travels into the side thread,
and that promotion copies exactly one visible note while refusing a message from elsewhere. Two cases cover several
answers at once: one note listing them in the order given, and one bad id promoting nothing at all.
