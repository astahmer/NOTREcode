# @notrecode/vision

Vision for blind models. A model that cannot read images (DeepSeek V4 Pro, a coder model, every text-only CLI runtime) asks one that can for a description of an image, or an answer to a question about it, through one operation: `vision.look`. Models that read images natively never see the tool.

A built-in, **off in the shipped `standard` profile**: `notre plugins enable vision` turns it on. It spends nothing on its own, only when a blind agent or a person asks it to look. The pattern is the one Z.ai's Vision MCP and MiniMax's `understand_image` use: the blind model asks a seeing one through a tool, on demand, rather than having every image captioned up front.

## Operations

| Operation     | Kind  | Exposed | Notes                                                                                                                                                                                                                                       |
| ------------- | ----- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vision.look` | query | yes     | `image` (artifact id, `artifact:` URI or a server path), optional `question`, optional `model` → `{ text, model, image, cached, costMicros }`. Fails with `VisionUnavailable` (no model with vision), `VisionImageUnreadable`, `ModelError` |

`notre vision look <image> [--question …]`, the agent tool `vision_look`, the MCP tool and the palette all run it.

## How it behaves

1. The model that looks: `model`, else `vision.model`, else the cheapest available model with vision (`models.recommend { vision: true }`). Every answer names it.
2. A path is stored as an artifact first (`artifacts.put`), so the store's rules apply: agents read only inside the workspace, remote callers not at all.
3. Answers are cached in memory per image (its `sha256` id), model, prompt version and question (case and spacing ignored); a cache hit spends 0. The call goes through `models.invoke`, so its tokens and cost land in usage like any other call.
4. The describer is asked for observations only: regions in reading order, every visible text verbatim, alignment and spacing, control states, anything broken. With a `question`, it answers that first. It has no tools.
5. Only blind models are offered the tool: `vision.look` is in the default agent tools, and an `around` on `models.invoke` removes `vision_look` from every request to a model whose `vision` is true.
6. An image attached to a blind model (or produced by its tool) reaches it as a notice naming `vision_look` and the artifact id, never as a silent drop. A text-only CLI runtime gets the same pointer.

## Settings

1. `vision.model`: the model that looks (`provider/model`); the cheapest available one with vision when unset.
2. `vision.maxOutputTokens`: output tokens one look may spend, 64–8000, default 1500.
3. `vision.reasoningEffort`: low (default) or any higher level; a description needs eyes, not thought.
4. `vision.cacheEntries`: answers kept in memory, default 256; 0 turns the cache off.
5. `models.vision`: per model id, whether it reads images, over the provider's catalog.

## Open

1. A probe-verified helper: a one-time screenshot test before a model may be the default describer. A seeing model at high
   reasoning can spend its whole output budget thinking and return nothing, which is why the effort defaults to low.
2. A same-provider or same-account helper by default, and a per-account rule for images crossing providers.
3. Crops and tiles for small text; the DOM and accessibility tree beside browser screenshots.
4. A persistent cache shared across restarts, and coalescing concurrent identical looks.
5. PDF capability split from image capability: some models read images but not PDFs.
