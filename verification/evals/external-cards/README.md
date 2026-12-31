# External CLI card agreement (NUI1)

This opt-in fixture contains no runner. It measures whether the NOTREui paragraph changes when an external agent uses a card. It supplies no evidence of model behaviour until someone collects replies. Keep it outside the agent's workspace and retrieval context.

## Prepare paired trials

1. Use only separately authorised scratch sessions with an external CLI and account approved for the experiment. Choose the repetitions in advance. Record the revision, CLI version, model, effort, tool permissions and sampling settings. Keep those fixed within each pair.
2. Keep NOTREui enabled in both arms. Set the plugin's `instructions` option on for treatment and off for control. Compare resolved instructions before collection. Exclude a pair if any other instruction differs or if the control still contains card guidance. Keep rendering and available tools identical.
3. For each repetition shuffle the prompt IDs and randomly choose which arm goes first per pair. Start each reply in a fresh thread with no prior messages, shared memory or authoring context. Send only the prompt value verbatim. Never show the agent the key, the other reply or this protocol.
4. Give each reply a random opaque ID. Keep the mapping to prompt ID, repetition and arm private. Preserve the full raw final answer including hidden comments. Record transport failures separately and flag incomplete pairs before scoring.

## Score offline

Give two independent readers the prompt and raw reply in shuffled order under the opaque ID. Withhold the mapping, key and other reader's scores. Each reader records one row per reply using the following columns.

```csv
reply_id,attempted,valid,component,faithful,reason
```

- Mark any attempted NOTREui block, including malformed or fenced output, as attempted. A Markdown table alone counts as absent.
- Mark valid only for one trailing hidden NOTREui program accepted by the existing offline card parser and evaluator. Record the displayed data component, ignoring the Card wrapper. Use `none` for absence and `invalid` for malformed output. If validation is unavailable, record `unknown` and leave that pair pending.
- Mark faithful when the response answers the request and preserves the supplied facts. For a card require the data in the displayed component itself, including exact references, each job's separate progress and the failure details where applicable. Record any invented values or omitted rows.

Freeze both sheets. Report reader agreement as identical attempted, valid, component and faithful ratings divided by double-scored replies. Resolve disagreements with a third blinded reader before opening the key. Retain the original ratings.

## Compare the arms

Join the frozen ratings to `key.json` by prompt ID before revealing the arms. A named component requires a valid, faithful card of that kind. A null requires a faithful answer with no attempt. Record wrong component, invalid program and incorrect content separately.

For each arm report positive matches out of seven and negative matches out of seven per complete repetition. Also report attempts on negatives and missed positives. For incomplete repetitions use only matched pairs and state the actual denominators, pending IDs and exclusions. Compare treatment-only wins, control-only wins, both correct and both incorrect separately for each class. Keep prompt-level results so repeated answers to one prompt cannot be mistaken for independent prompts.
