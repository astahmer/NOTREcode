---
name: mockup
description: Ask a person to pick between drawn design options: several decisions on one interactive page, each with lettered options and one recommendation, answered with picks, change requests and comments on a spot. Use for mockups, layout or component variants, "show me options", and for building what the person then picked.
---

# Mockup sets

`questions.ask` with `mockup` opens a window over the app: one decision at a time on a page the person can really use,
the options swapping in place, every pick kept on that one page. The picks come back as one message.

Use it when the difference has to be seen or tried. For words, use plain `options`; to check finished work, use
`review` with before and after pictures.

## 1. Decide what is to be decided

1. Write the decisions first: at most 12, normally 1 to 4. One change somebody already asked for is not a decision; build it.
2. Give each decision one realistic `task` ("Find the file an agent made an hour ago."), never "Which one is best?".
3. Give it 2 to 6 options that differ in something a person can see or feel. Never add an option to fill the row.
4. Recommend at most one per decision, with a one-sentence `reason` tied to the task that names the tradeoff. When it is
   a tie, leave `recommended` out and say in the description what would break the tie.
5. The app letters the options A, B, C in your order. Do not write letters into the labels, keep the order, and use the
   same letter and name in chat: "A · List".

## 2. Draw one page that shows every pick

Send one self-contained `page` (HTML with inline CSS and script; it has no network) for the whole set. The app writes the
current picks on `<html>`, so CSS alone usually draws them:

```html
<style>
  .actions {
    display: none;
  }
  [data-pick-actions='always'] .actions {
    display: flex;
  }
  [data-pick-layout='grid'] ul {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  }
</style>
<li data-anchor="file-2">…</li>
```

- `data-pick-<decision>="<option>"`: one per decision. Every combination must hold together.
- `data-decision="<id>"`: the decision on screen. Use it to bring its part into view or to open the menu it is about.
- `data-thumbnail`: set on the small still pictures a phone compares. Skip autoplay, focus and heavy effects there.
- A wide screen shows the page once per option, side by side, scrolling together, and can outline what differs. Keep the same
  elements in the same order in every option and change them with CSS, so the outlines point at the difference.
- `data-anchor="<name>"`: put one on everything a person may comment on, above all where options move or repeat things.
  The comment comes back with that name.
- A script reads the same from `window.mockup` (`picks`, `decision`, `thumbnail`) and hears the `mockup` event on `window`.

A set with one decision may give each option its own `page` instead.

Make the comparison fair: the product's own components, words and colours (`var(--notre-color-…)` in NOTREcode), realistic
content, the same data, start state and size in every option, and the interaction that matters really working.

## 3. Ask

```json
{
  "questions": [
    {
      "question": "How should the Deliverables page work?",
      "mockup": {
        "page": "<style>…</style><main>…</main>",
        "decisions": [
          {
            "id": "layout",
            "title": "Layout",
            "task": "Find the file an agent made an hour ago.",
            "options": [
              { "id": "list", "label": "List", "description": "One file per line." },
              { "id": "grid", "label": "Grid" }
            ],
            "recommended": { "option": "grid", "reason": "Most files are pictures, and their names say little." }
          }
        ]
      }
    }
  ]
}
```

Before you ask, open the page in a browser at 1280 and 390 px, set each pick on `<html>` and look at it: nothing cut off,
no two options that look the same, the recommendation's reason true. The call returns at once; go on with work that
depends on none of the decisions. The answer arrives as a message.

## 4. Act on the answer

- **chosen**: build it, with its note and comments. Do not ask again whether to.
- **change it, closest is B**: not approved. Revise B as the words say and ask that decision again.
- **open, not chosen**: nobody decided. Build nothing that depends on it, and never take your recommendation, or what the
  person merely looked at, for a pick.
- A comment belongs to the option it was written on, also when another one was chosen. Find the element by its anchor.
- **Files** come with the answer, in the order its words number them (`image.png (file 2)`). Open the ones under a decision
  before you change it: they show what the person means. Files for the whole set apply to every decision.
- Picks never authorize pushing, merging, publishing or deploying.

## 5. Ask a changed set again

Pass the first set's question id as `follows` and keep the ids. Decisions whose options read the same keep their pick;
changed ones open again and show what the person said before. Set `again: true` on a decision whose drawing changed while
its words did not.

---

Adapted from the `/mockup` skill of [`@nkzw/design`](https://github.com/nkzw-tech/design) 1.6.0 (MIT, © Nakazawa Tech).
