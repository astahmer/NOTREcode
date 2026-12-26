# @notrecode/side-chat

A side chat about the current thread (VISION 3.24): a fork of the thread at its last completed step. It knows everything
the thread knew there, on the same model, effort, mode and folder, so the provider reads the shared part from its cache.
It answers in its own thread, and never posts into the main thread unless the user copies an answer over.

A side chat is a thread like any other, with five differences:

1. **It has its main thread's settings**, its approval mode included, so it may change files where that thread may. One
   opened from a thread that only reads, by an agent, or with `side-chat.onlyReads` on only reads (`approvals.onlyReads`,
   set on the side chat, so a person can lift it there).
2. **It works in its main thread's folder**, so files are as they are now, and never in a copy of its own. Both can
   change the same file: the side chat's agent is told to change only what it was asked to.
3. **Its rules follow the shared history** as an instruction document, and a short reminder goes with each question. The
   system text stays the main thread's, byte for byte: changing it would lose the cache. A thread without a folder has no
   instruction documents, so its side chat gets no rules.
4. **It stays out of thread lists** (`threads.list { parent, linkKind: "side-chat" }` lists a thread's side chats), and its
   first question names it.
5. **It is archived with its main thread and comes back with it**; one archived before stays archived. Auto-archive waits
   while the side chat is used or holds unfinished work, and never archives a side chat on its own.

Known limits:

- A side chat keeps the folder its main thread had when it was opened. When the main thread gets a folder later, open a
  new side chat.
- With the frozen system prompt switched off, the native agent's system text can differ from one question to the next,
  and the provider then reads the shared part again.

## Operations

| Operation              | What it does                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `threads.side.open`    | Opens the latest side chat of a thread and reads its questions and answers, or makes one; `new` always makes one.                                      |
| `threads.side.ask`     | Asks a question in the latest side chat, or in a new one when the thread has none; the side chat's agent turn answers there.                           |
| `threads.side.promote` | Copies one or more side-chat answers into the parent as one note, attributed to the caller, in the order given, marked with the `side-chat.note` part. |

The fork ends at the last completed step, also while the thread works: never between a tool call and its result.
`leftOut` says that something newer was left out. `threads.side.open` and `threads.side.ask` write only into the side
chat; the only write into the main thread is `threads.side.promote`'s note. A side chat has none of its own, and an
archived one is not opened again.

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

1. Web: a column right of its thread, drawn by the thread's own view, so Markdown, tools, streaming, Stop, find,
   annotations and the message box are the thread's. It starts at the fork ("Knows the main thread up to 14:32"), with
   "Show history". In a narrow tab and on a phone it takes the whole tab.
   - `Mod+Alt+S` opens it with the cursor in its message box, then moves between the two; with Shift it closes. Both can be
     rebound (`page.thread.side.focus`, `page.thread.side.close`).
   - The button in the thread's header shows or hides it. `/btw <question>`, also in the message box's ⋯, always starts a
     new one.
   - Its header lists the thread's other side chats, starts a new one, renames it and discards it (an archive, with Undo).
   - When the thread went on, the column says by how many messages and offers "Start a new one from here", which takes the
     draft along. Closing keeps the messages and the draft; which one is open and how wide is kept per device.
   - The earlier panel (palette: `Copy side chat answers into the thread`) stays until an answer can be added to the
     thread's message box from the column.
2. TUI: the `side` screen (`/side`), rows are the side chat's messages, `a` asks and `p` promotes.
3. CLI, MCP and agents: `notre threads side open|ask|promote`, the exposed tools of the same three operations.

## Tests

`plugins/side-chat/test/side-chat.test.ts` boots the local runtime with SQLite and a scripted model: opening makes one fork
and posts nothing into the thread, a question's request starts with the thread's own request byte for byte, a side chat
may write where its thread may, or only reads when set to, and stays off the list, and promotion copies exactly the chosen answers while refusing everything else.
`plugins/side-chat/test/cut.test.ts` holds where a fork may end. `plugins/side-chat/test/side-chat-view.system.test.ts`
uses the column in a browser: from the keyboard at 1280 px, in a narrow column, on a phone, and with a passage of the shared
messages marked there.
