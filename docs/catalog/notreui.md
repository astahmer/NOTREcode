---
readme: plugins/notreui/README.md
---

An agent answers with an interactive card instead of a wall of text: a hidden `<!--notreui … -->` comment in an answer holds a small declarative program, and the page draws it where it stands as metrics, charts, tables, timelines or follow-up buttons, filling in while the answer is still being written. A press sets the card's own state or replies in the thread as the person; to ask the person something, an agent calls `questions.ask` instead. On by default; a port of rune-betterui (MIT) drawn with NOTREcode's own controls and theme.

## Use cases

1. **Answer with a dashboard**: an agent summarising numbers sends a card with metrics, a chart and a table instead of a Markdown table; the reader hovers points and sorts columns in place.
2. **Offer the next step**: suggestion chips or buttons reply in one press; the card locks once answered and names the press, with **Change** to answer again.
3. **Keep a card**: **Pin** saves the card to the **Saved cards** panel across threads; a pasted program can be imported there and opened read-only.
4. **Check before sending**: `notreui.check` lists the components a program draws, names outside the catalog and every line left out, so an agent fixes a card before the person sees it.

## Key settings

1. `notreui.instructions`: the paragraph that teaches every thread the card language (default on); off, cards an agent still sends draw as before.
2. `notreui.componentAdvice`: `decide` lets an agent that hesitates ask the judge (Jev or a cheap model) which components suit its data (default `off`; each ask is five judge calls, and a message you send asks nothing).
3. `notreui.maxSaved`: how many saved cards are kept (default 500); pinning past it is refused with a hint to delete some.
