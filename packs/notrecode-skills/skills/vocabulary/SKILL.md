---
name: vocabulary
description: Build a field's vocabulary fast before working in it — the terms of art, standards, APIs, metrics, failure modes, tools and named methods a specialist would use — grouped by subdomain, each term checked against a real source. An agent that knows the words searches, reasons and names things like the field does. Use before research, replicate-best or a council in a field you do not know well, when a search keeps returning shallow results, or when the owner says "vocabulary", "terminology", "glossary" or "what are the words for this".
---

# Vocabulary

A model asked about "an agent that clicks on the screen" answers in plain words and finds plain results. Given
"GUI grounding, Set-of-Mark prompting, accessibility tree, AT-SPI, non-maximum suppression", it searches and builds
like the field (the idea comes from a public ~200-term glossary for computer-use agents, 2026-12). The gap is the
vocabulary problem (Furnas et al., 1987): people and documents name the same thing with different words.

Council 2026-12-30 (Opus, Flash; `.tmp/vocab-skill-council/2026-12-30/`): a standalone skill other skills call, built
from the need, never from our version. The gain is not measured yet: §6.

## 1. The topic sentence

One neutral sentence: who does what, under which constraints. Same rules as the
[ask-rephrased](../ask-rephrased/SKILL.md#2-write-the-neutral-description) description: never our names, labels,
paths or code. Inside megacook, take the frozen neutral description itself.

## 2. Generate, wide and fast

Ask two or more fresh models in parallel (different providers find different words), from a folder outside the
repository, with the prompt below. Through subagents, or through the official CLIs as in
[ask-council](../ask-council/SKILL.md#without-subagents-seats-through-the-official-clis).

```text
Answer from knowledge only; do not run commands or edit files.
Topic: <topic sentence>
List the vocabulary a senior specialist in this field uses: 6–10 subdomains, 15–25 terms each.
Cover four angles in every subdomain: standards and APIs, academic terms and named methods, practitioner jargon
and tools, and the terms of a neighbouring field that solved a similar problem.
Include metrics, failure modes and well-known open-source projects.
One line per term: term | aliases or expansion | definition in at most 12 words.
Mark a term you are not sure exists with "?". No prose.
```

## 3. Merge

1. One list: collapse synonyms to one canonical term with its aliases, keep the subdomain groups.
2. A term several models gave ranks higher. Agreement ranks; it proves nothing.
3. Pick the top 20: the terms most likely to change what you search for or build.

## 4. Check the terms

1. Every term you will use (the top 20 at least) gets one source that defines it the same way: a spec, official
   docs, a paper, an RFC, a well-known repository. Status `verified` with the URL.
2. A term with no source found stays `?` and is never defined from memory in later work. A term a search shows
   does not exist, or means something else, is dropped.
3. Recent jargon the models missed: while checking, add the terms the sources themselves use.

## 5. Write it down

`.tmp/vocabulary/<YYYY-MM-DD>/<topic>.md`, the top 20 first, then one table per subdomain:

```markdown
| Term | Aliases | Definition | Status | Source |
| ---- | ------- | ---------- | ------ | ------ |
```

It is a working artifact, not a document: only what a decision used lands, in the research note or the plan row.
Reuse an earlier list for the same field (look in `.tmp/vocabulary/` first) and extend it; refresh one older than a
few months.

## 6. Use it

1. Load the top 20 and only the subdomains the work touches (a full list costs 3–6k tokens).
2. **ask-rephrased round 1 never sees it.** Terms of art carry solutions ("Set-of-Mark" already assumes screenshots)
   and would anchor the seats. It may inform round 2 and your own reading of the answers.
3. replicate-best turns the terms into search queries and into the list of what to look for in each reference.
4. A council gets it to check naming and spot missing areas, never as a prompt to agree with.
5. Code and docs use the verified term when the field has one, and add it to the search `keywords` when the product
   word differs ([PRINCIPLES.md § One word per concept](../../../../PRINCIPLES.md#one-word-per-concept) still wins
   on user-facing labels).
6. Until a measurement shows the gain, megacook runs this step only for a field the agent does not know well. The
   measurement: three real tasks, each done with and without the list, compared by the references and defects found.
