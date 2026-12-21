# diagrams

A ` ```mermaid ` fence in an answer, a backlog note or a plugin's anatomy card drawn as its diagram, rendered by
[pele](https://www.npmjs.com/package/pele) inside a sandboxed frame (`<iframe sandbox srcdoc>`, no script, no network):
the frame starts on the diagram's readable source and the SVG replaces it once the renderer loads. An unsupported or
malformed diagram keeps its source. The block keeps its bar, its language and Copy.

On by default; it adds no operation and spends nothing until a page draws a diagram.

## How it plugs in

The Markdown renderer knows nothing of Mermaid. It draws the `markdown.code:<language>` slot for every closed fence and
hands each item `{ threadId, language, text }`; this plugin fills `markdown.code:mermaid` with one Effect UI island
(`./ui/mermaid`). With the plugin off a mermaid fence reads as code, as any other language does. A streaming fence stays
code until its closing fence arrives.

Proof: `test/diagrams.test.ts`, `test/diagram-frame.test.ts`, `apps/web/test/markdown-view.effect.test.ts` (off: code)
and `plugins/diagrams/test/markdown-mermaid.system.test.ts` (on the real page).
