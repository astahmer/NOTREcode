# Plugin catalog entries

One file per built-in plugin, `<id>.md`, named after its id in `notre plugins list`. `pnpm run docs:build` joins each one
with what the real `notre` serves for that plugin (the catalog data it collects from the registry, written to
`docs/site/src/generated/catalog.json`: default switch, operations, commands, settings) into the catalog page
`/catalog/<id>/`; `pnpm run docs:check` fails when a built-in has no file here, when a file names no built-in, or when a
key setting, README, screenshot or recording does not exist.

The same sources also produce one versioned projection of the whole catalog,
`docs/site/src/generated/catalog-projection.json` (`docs/src/catalog-projection.ts`), which `/catalog/discover/` renders
alone: the pitch, use cases, key settings, paired screenshots and recordings of each page, plus the features, proof and
requirements of `plugins/<id>/features.json` when a plugin ships them. A page whose front matter says `recommended: yes` is offered by the first run's Recommended plugins step. A built-in whose feature list or evidence is absent
says so in its `missing` list; the generated data is never edited by hand.

```markdown
---
readme: plugins/goals/README.md
screenshots: plugins/goals/artifacts/desktop-01-paused.png, plugins/goals/artifacts/phone-01-paused.png
recordings: plugins/goals/artifacts/goals-session.txt
---

One paragraph: what the plugin is for, in a person's words. The catalog front page and the profile builder show it.

## Use cases

1. **A real situation**: what a person does and what happens.

## Key settings

1. `goals.defaultMaxRounds`: what changing it does. The profile builder shows these settings first, with this text.
```

1. `readme` (required): the README the page links to for the full documentation.
2. `screenshots` and `recordings` (optional, comma-separated): repository paths of evidence the feature's tests
   already produce (`NOTRECODE_SCREENSHOTS=1` screenshots, `plugins/agent-mail/artifacts/agents-send-tasks-session.txt` recordings). Phone screenshots
   (a `phone` in the file name) show side by side; recordings render as terminal blocks.
