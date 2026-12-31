---
readme: plugins/agents/README.md
recordings: plugins/agents/artifacts/agents-cli.txt
---

Saved agents as `@handles`: a name, a glyph and a colour people recognise, a standing brief, a model, a reasoning effort and a tool preset. They are the agent loop's own configuration, so an agent saved here is the one a thread runs and the one `@agent:` mentions reach. The Agents panel edits them and starts threads from them; each agent keeps the list of threads it ran in and its history.

## Use cases

1. **A reviewer you call by name**: create `@reviewer` with a brief ("rank what breaks"), a strong model and high effort, then start a thread from the Agents panel or mention it where a thread starts.
2. **Edit from the terminal**: `notre agents save --agent.handle reviewer --agent.reasoning-effort high` changes the effort alone; every other field keeps its value.
3. **Quiet an agent**: disable it and the `@` menu and mentions leave it out; a turn that names it still runs.
4. **See what it did**: the Threads tab and `notre agents threads reviewer` list the threads it ran in; `notre agents events reviewer` its history.
