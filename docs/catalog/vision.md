---
readme: plugins/vision/README.md
---

Lets a model that cannot read images work with screenshots anyway: it asks a cheap model that can for a description of an image, or an answer to a question about it. Models that see natively are never offered the tool. Off in the shipped profile (`notre plugins enable vision` turns it on); it spends nothing until a blind agent or a person asks it to look.

## Use cases

1. **A text-only model reviews a UI change**: an agent on DeepSeek V4 Pro gets a screenshot; instead of "switch models" it calls `vision_look` with the artifact id and asks whether the button labels are truncated.
2. **A terminal agent reads an attached image**: a CLI runtime that passes text only is told the attachment's URI and can ask NOTREcode's `vision_look` about it through MCP.
3. **Describe one image from the command line**: `notre vision look ./screen.png --question "what does the error banner say?"` names the model that looked and what it cost.

## Key settings

1. `vision.model`: the model that looks; the cheapest available model with vision when unset.
2. `vision.reasoningEffort`: low by default; a description needs eyes, not thought.
