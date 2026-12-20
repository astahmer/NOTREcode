/**
 * A picked `@` reference as DSH draws it (`@dshfiles/rich-composer`'s `ReferenceChip`, MIT): inline text in the accent
 * colour, a small icon (or the prefix its kind writes, `/` for a skill) and what the reference names — a thread's title,
 * a file's name, a skill's name, an agent's name in its own identity colour on a wash — with no box around it. Each kind
 * reads the way its plugin declares in its `MentionSource`'s `chip` (`@notrecode/runtime-contracts/ui`): the label, the
 * hover card's lines and the page command a click runs. A kind no plugin declares stays the text it was typed as.
 *
 * The wire format stays the token in the text (`@notrecode/runtime-contracts/mention-tokens`), so agents, the CLI and the
 * terminal read what they always read; this module only decides how a token looks.
 */
import { AgentTones } from '@notrecode/web-plugin/agent-glyphs'
import type { Mention, MentionKind } from '@notrecode/runtime-contracts/mention-tokens'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { InlineRefs } from '@notrecode/web-plugin/inline-refs'
import { chipStyles } from '@notrecode/web-plugin/reference-chip'
import { Schema } from 'effect'
import { css } from '@notrecode/design/css'

/** The page command a click on a reference runs, its input already filled with the reference's target. */
const ChipOpen = Schema.Struct({ command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) })

/** One button of a reference's card: its words and the page command it runs. */
export const ChipAction = Schema.Struct({ label: Schema.String, command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) })

/** What a lookup learned about one reference. */
export const MentionLabel = Schema.Struct({
  /** `false`: no plugin declares how this kind reads, so its token stays text. */
  chip: Schema.Boolean,
  /** `false`: the read found nothing for the target (a thread that was purged, an agent that was removed). */
  found: Schema.Boolean,
  label: Schema.String,
  prefix: Schema.String,
  /** The source's icon name (`chat`, `file`, `skill`…). */
  icon: Schema.String,
  card: Schema.Array(Schema.String),
  /** An agent's identity slot (`AgentTones.of`), `null` for any other kind. */
  tone: Schema.NullOr(Schema.Number),
  /**
   * The glyph its square face wears (an agent's `iconMasks` name), `''` or absent for none: optional, so a label a page
   * learned before M35 still decodes.
   */
  glyph: Schema.optionalKey(Schema.String),
  open: Schema.NullOr(ChipOpen),
  /** The card's buttons this page offers (Show in Finder only on the server's own machine). */
  actions: Schema.Array(ChipAction),
})
export type MentionLabel = typeof MentionLabel.Type

/** The labels a page has learned, by `MentionChips.key`. */
export const MentionLabels = Schema.Record(Schema.String, MentionLabel)
export type MentionLabels = typeof MentionLabels.Type

/** `known`: drawn with what it names; `pending`: its lookup is out; `gone`: nothing answered for it. */
type FaceState = 'known' | 'pending' | 'gone'

/** One reference, ready to draw. */
export interface MentionFace {
  readonly kind: MentionKind
  readonly target: string
  readonly label: string
  /** Drawn before the label instead of the icon: `/` for a skill, `@` for an agent. */
  readonly prefix: string
  /** The icon's mask class; `''` when a prefix or a tone stands in for it. */
  readonly icon: string
  /** An agent's identity tile class (its colour on its wash); `''` otherwise. */
  readonly tone: string
  /** An agent's identity slot, as `data-agent-tone` names it; `null` otherwise. */
  readonly slot: number | null
  /** The glyph name its square face wears, drawn before the label; `''` for none (or one the page cannot draw). */
  readonly glyph: string
  readonly card: ReadonlyArray<string>
  readonly state: FaceState
  readonly open: typeof ChipOpen.Type | null
  readonly actions: ReadonlyArray<typeof ChipAction.Type>
}

const maskBase = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

/** The kinds' icons the page's shared set has no mark for: the `@` list's rows and the chips draw the same ones. */
const mentionMasks = {
  file: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z'/%3E%3Cpath d='M14 3v5h5'/%3E%3Cpath d='M9 13h6'/%3E%3Cpath d='M9 17h4'/%3E%3C/svg%3E")`,
  }),
  folder: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'/%3E%3C/svg%3E")`,
  }),
  bot: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='4' y='8' width='16' height='12' rx='2'/%3E%3Cpath d='M12 4v4'/%3E%3Cpath d='M9 13v2'/%3E%3Cpath d='M15 13v2'/%3E%3C/svg%3E")`,
  }),
  skill: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='4' y='4' width='16' height='16' rx='2'/%3E%3Cpath d='m9 15 6-6'/%3E%3C/svg%3E")`,
  }),
  backlog: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='4'/%3E%3Cpath d='M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8'/%3E%3C/svg%3E")`,
  }),
  plug: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 3v5'/%3E%3Cpath d='M15 3v5'/%3E%3Cpath d='M6 8h12v3a6 6 0 0 1-12 0z'/%3E%3Cpath d='M12 17v4'/%3E%3C/svg%3E")`,
  }),
} satisfies Readonly<Record<string, string>>

/** An icon name's mask: one of the kinds' own, then one of the page's, then a generic mark. */
export const mentionIcon = (name: string): string => {
  const own = Object.entries(mentionMasks).find(([key]) => key === name)?.[1]
  if (own !== undefined) return own
  return isMask(name) ? iconMasks[name] : iconMasks.dots
}

/** A thread id or any long target as a person can tell it apart while its read is out: its first eight characters. */
const shortTarget = (target: string) => (target.length > 24 ? target.slice(0, 8) : target)

/**
 * What one reference draws, from what a lookup learned (`undefined` while it is out), or `null` when its kind is
 * declared by no plugin and the token stays text.
 */
const faceOf = (mention: Mention, label: MentionLabel | undefined): MentionFace | null => {
  const base = { kind: mention.kind, target: mention.target }
  if (label === undefined)
    return {
      ...base,
      label: shortTarget(mention.target),
      prefix: '',
      icon: iconMasks.dots,
      tone: '',
      slot: null,
      glyph: '',
      card: [],
      state: 'pending',
      open: null,
      actions: [],
    }
  if (!label.chip) return null
  const state: FaceState = label.found ? 'known' : 'gone'
  const tone = state === 'known' && label.tone !== null ? (AgentTones.tiles[label.tone] ?? '') : ''
  const folder = mention.kind === 'file' && mention.target.endsWith('/')
  return {
    ...base,
    label: label.label === '' ? mention.target : label.label,
    prefix: label.prefix,
    icon: label.prefix !== '' || tone !== '' ? '' : mentionIcon(folder ? 'folder' : label.icon),
    tone,
    slot: tone === '' ? null : label.tone,
    glyph: tone !== '' && label.glyph !== undefined && isMask(label.glyph) ? label.glyph : '',
    card: label.card,
    state,
    open: state === 'known' ? label.open : null,
    actions: state === 'known' ? label.actions : [],
  }
}

const span = (className: string, text = '') => {
  const node = document.createElement('span')
  node.className = className
  node.textContent = text
  return node
}

/** An agent's glyph as the composer draws it: the same mask its square face wears, in the chip's own tone colour. */
const glyphNode = (glyph: string) => {
  const mark = span(`${isMask(glyph) ? iconMasks[glyph] : ''} ${chipStyles.icon}`)
  mark.dataset.part = 'chip-glyph'
  mark.dataset.agentGlyph = glyph
  mark.setAttribute('aria-hidden', 'true')
  return mark
}

/** A face's icon and label as DOM nodes: what the composer's reference holds. A prefix opens the label, as `/animate`. */
const faceNodes = (face: MentionFace): ReadonlyArray<Node> => {
  const face_ = span(chipStyles.face)
  face_.dataset.part = 'chip-face'
  if (face.glyph !== '') face_.append(glyphNode(face.glyph))
  if (face.icon !== '') {
    const mark = span(`${face.icon} ${chipStyles.icon}`)
    mark.setAttribute('aria-hidden', 'true')
    face_.append(mark)
  }
  const label = span(chipStyles.label)
  if (face.prefix !== '') label.append(span(chipStyles.prefix, face.prefix))
  label.append(face.label)
  face_.append(label)
  return [face_]
}

/** A thread id as an answer writes one in inline code: the bare UUID, or the `thread-<uuid>` its workspace folder is named. */
const threadId = /^(?:thread-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu

/**
 * The thread an inline code span names (`a8c0…-…`, or its short id `67cd6304` as agents write one), read as a `thread`
 * reference; null for any other text.
 */
const ofCode = (text: string): Mention | null => {
  if (InlineRefs.isShortId(text)) return { kind: 'thread', target: text }
  const id = threadId.exec(text)?.[1]
  return id === undefined ? null : { kind: 'thread', target: id.toLowerCase() }
}

/** Every reference a text names in its inline code spans, in order: what a page reads labels for before it draws them. */
const inCode = (text: string): ReadonlyArray<Mention> =>
  [...text.matchAll(/`([^`\n]+)`/gu)].flatMap(match => {
    const mention = ofCode(match[1] ?? '')
    return mention === null ? [] : [mention]
  })

/** How a reference reads, wherever a page draws one. */
export class MentionChips {
  /**
   * A reference an answer writes as inline code rather than as an `@` token (DSH's code-surface references, dshfiles chat
   * `inline-references.tsx`): a thread id. It draws as the chip only once its read found it, and stays code otherwise.
   */
  static readonly ofCode = ofCode
  static readonly inCode = inCode
  /** The key a label is learned and kept under. */
  static readonly key = (mention: Mention): string => `${mention.kind}:${mention.target}`
  static readonly faceOf = faceOf
  static readonly faceNodes = faceNodes
  /** The card's words on one line: what a screen reader and a tooltip read. */
  static readonly describe = (face: MentionFace): string => [face.label, ...face.card, ...(face.state === 'gone' ? ['Not found'] : [])].join(' · ')
}
