# NOTREcode-plugin-hello

The hello-world plugin of the [plugin-author guide](../plugin-author.md): every step of the guide is a file here.

| Operation      | Kind                  | What it does                                                                          |
| -------------- | --------------------- | ------------------------------------------------------------------------------------- |
| `hello.greet`  | query                 | `{ name, shout? }` → `{ text }`: the configured greeting and the name.                |
| `hello.meet`   | mutation              | Remembers a name for this generation. Runs only when the person asked.                |
| `hello.forget` | mutation, destructive | `{ name, confirm: true }`: forgets it; `NotMet` (with a hint) when it never met them. |

Configuration (`notre plugins configure hello '{"greeting":"Hi"}'`): `greeting`, default `Hello`. It requests no
permission, so it runs isolated with an empty grant.

```sh
notre plugins install ./docs/guide/hello-plugin
notre hello greet Ada
```

Tests: `pnpm exec vitest run docs/guide/hello-plugin` (conformance, behaviour, render spec, manifest) and
`pnpm exec vitest run --project system docs/test/hello-plugin.system.test.ts` (install through the runtime, isolated).

Not built: persistence (the names live in the generation and are gone after a reload, on purpose: the guide shows
per-generation state).
