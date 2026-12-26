# What should a phone's new-thread screen offer before you type?

Three rows above the message box, each a task drawn from the project's own files. A press writes the box and sends
nothing. We had this as a plugin that was off; it is now on, for phones, where typing costs most. The idea comes from pull
request #136 by OzakIOne, whose own screen and fixed sentences we do not take.

## References

1. Pull request #136, its start screen (read in source). Fixed suggestions over its own message box.
2. Our own starters plugin (VISION §2.14, `plugins/starters`), which was off by default.
3. NN/g, chatbot guidelines: <https://www.nngroup.com/articles/ai-chatbots-design-guidelines/> (search summary, not read
   in full). Suggestions are real buttons.
4. AI UX Playground, prompt starters: <https://aiuxplayground.com/pattern/prompt-starters> (search summary). A press fills
   the box so the person edits first.
5. Fernando UX, the empty state of an AI chat: <https://www.fernandoux.com/en/wiki/ai/chat-empty-state/> (search summary).
   Three or four, over the box, gone after the first message.

## Findings

| Finding                              | Who        | How known       | Constraint                    | Ours before                     | Verdict                                             |
| ------------------------------------ | ---------- | --------------- | ----------------------------- | ------------------------------- | --------------------------------------------------- |
| Suggestions sit over the message box | #136       | source          | the box stays in view         | the same place, plugin off      | adopt: on for phones                                |
| Suggestions are fixed sentences      | #136       | source          | must fit any project          | drawn from the project's files  | reject: ours name the real command, TODO and README |
| A press fills the box                | #136, 4, 5 | source, summary | sending is a person's act     | the same                        | keep                                                |
| They follow the picked project       | none seen  | -               | only folders the server knows | always the server's own project | build: `project` input, refused when unknown        |

## Cost

The read of this repository (over 300 test files seen, bounded scan) took 321, 258, 153 and 100 ms on a quiet Mac (M4) while
documents still counted. Reading code only, it goes on past them: 290–560 ms of processor time against 200–400 ms before,
measured in turns on the same Mac under heavy load, where either took 0.5 to 1.5 s. It uses no token, model or process, so it may be on by default.

It never holds the server: every directory and file is its own turn. The longest single stretch was 17 ms of processor time in
this repository and 21 ms in a folder made to be bad (128 KB lines, 9 000 scripts, 10 000 files in one directory). A pattern
that trimmed a TODO's end took 3.6 s on a line with 2 000 spaces; plain string steps replaced it. The answer is kept for ten
minutes per project, and the page draws its message box without waiting for it.

## Skip

1. A wide page and the terminal: unchanged unless `screens` says `everywhere`.
2. An agent's tool or a CLI command by default: the read is new to phones, not to agents.
3. A `TODO` in a document, a plan or a research note: only code files name a task.
