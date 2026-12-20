/**
 * The composer's references, drawn by its editor (`composer-editor.ts`) as DSH draws them: what each token reads as comes
 * from what its plugin declares (`mention-labels.ts`), with its hover card and click (`mention-card.ts`), the same as a
 * sent message's. A token whose label is still out reads as pending; one whose kind no plugin declares turns back into
 * the text it was typed as once the answer says so.
 */
import { Mentions, type MentionSpan } from '@notrecode/runtime-contracts/mention-tokens'
import { Effect, Queue } from 'effect'
import type { ComposerEditor } from '@notrecode/threads/web/composer-editor'
import { bindMentionCards } from '@notrecode/threads/web/mention-card'
import { type MentionLabels, MentionChips } from '@notrecode/threads/web/mention-chips'
import { chipStyles } from '@notrecode/web-plugin/reference-chip'
import { MentionLabelReads } from '@notrecode/threads/web/mention-labels'

/** One reference's node in the editor: its face, its kind, state, card and click as the card module reads them. */
const referenceNode = (span: MentionSpan, labels: MentionLabels): Node | null => {
  const face = MentionChips.faceOf(span, labels[MentionChips.key(span)])
  if (face === null) return null
  const node = document.createElement('span')
  node.className = face.tone === '' ? chipStyles.chip : `${chipStyles.chip} ${face.tone}`
  node.dataset.mentionChip = span.kind
  node.dataset.mentionTarget = span.target
  node.dataset.state = face.state
  if (face.slot !== null) node.dataset.agentTone = String(face.slot)
  node.dataset.card = face.card.join('\n')
  node.dataset.openCommand = face.open?.command ?? ''
  node.dataset.openInput = face.open === null ? '' : JSON.stringify(face.open.input)
  if (face.actions.length > 0) node.dataset.actions = JSON.stringify(face.actions)
  node.setAttribute('aria-label', MentionChips.describe(face))
  node.append(...MentionChips.faceNodes(face))
  return node
}

/** Draws `field`'s references for as long as the composer stays mounted. */
export const bindReferences = Effect.fn('composer references bind')(function* (input: { readonly field: ComposerEditor }) {
  const field = input.field
  const asks = yield* Queue.unbounded<ReadonlyArray<MentionSpan>>()
  const asked = new Set<string>()
  let labels: MentionLabels = MentionLabelReads.known(Mentions.spans(field.value))

  const ask = () => {
    const unasked = Mentions.spans(field.value).filter(span => labels[MentionChips.key(span)] === undefined && !asked.has(MentionChips.key(span)))
    for (const span of unasked) asked.add(MentionChips.key(span))
    if (unasked.length > 0) Queue.offerUnsafe(asks, unasked)
  }
  field.addEventListener('input', ask)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      field.removeEventListener('input', ask)
      field.references = null
    }),
  )
  field.references = span => referenceNode(span, labels)
  ask()
  yield* bindMentionCards({ root: field }).pipe(Effect.forkScoped)

  // The labels arrive on their own: each answer draws the references again with what it named.
  while (true) {
    const spans = yield* Queue.take(asks)
    const answered = yield* MentionLabelReads.resolve(spans)
    labels = { ...labels, ...answered }
    // A label that is still out (an untitled thread) is asked again on the next edit.
    for (const span of spans) if (answered[MentionChips.key(span)] === undefined) asked.delete(MentionChips.key(span))
    field.redraw()
  }
})
