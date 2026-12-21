import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { classes } from '@notrecode/web-plugin/design'
import { Identity } from '@notrecode/web-plugin/identity'
import type { RowWatcher } from '../contracts/views.ts'

/**
 * One avatar's look, shared by the thread header's stack (`watching.ts`), the thread list's rows (`row-avatars.ts`) and
 * the timeline's reading marks (`reading-marks.ts`):
 * people are circles in their profile colour with their initials, agents 6 px-corner squares in their tone with their
 * glyph (D39, D42, D45). A colour not read yet is the quiet grey, never a guess. A person with a profile picture wears it
 * inside a ring of their colour (M20): the colour still says who is who, and the initials under it stand in while the
 * picture loads, when there is none, or when it fails (`avatar-pictures.ts`).
 */

/** What a face needs: who, what it is, and its names. A header watcher and a row watcher both have them. */
export type Face = Pick<RowWatcher, 'participant' | 'kind' | 'name' | 'agent'>

const personColors = ['cobalt', 'green', 'ink'] as const
type PersonColor = (typeof personColors)[number]

/** Where a face is drawn: the thread header's 24 px, a row's 20 px, a mark's or a typist's 16 px. */
export type AvatarSize = 'header' | 'row' | 'mark'

const styles = {
  // A page-coloured ring so an overlap reads, the person's colour as the fill. The size, the ring's width and the weight
  // are the place's (`size`): atomic classes that set one property twice have no order to settle it, so only one does.
  avatar: css.class({
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    padding: 0,
    borderStyle: 'solid',
    borderColor: 'bg',
    // People are circles, agents squares (Figma, Docs, Linear; council round 40): the shape tells them apart at 24 px.
    borderRadius: 'full',
    fontSize: '3xs',
    lineHeight: 'none',
  }),
  agentShape: css.class({ borderRadius: 'lg' }),
  stacked: css.class({ marginLeft: '-1' }),
  /** A colour not read yet is the quiet grey, never a guess. */
  unknown: css.class({ backgroundColor: 'bg-hover', color: 'fg-muted' }),
  person: {
    cobalt: css.class({ backgroundColor: 'accent', color: 'bg' }),
    green: css.class({ backgroundColor: 'success', color: 'bg' }),
    ink: css.class({ backgroundColor: 'fg', color: 'bg' }),
  },
  /**
   * DSH's 24 px in the thread header; 20 px on a thread row, the quietest place presence draws (D20). A row face wears its
   * 1 px ring outside the box (an outline, which follows the radius), so the whole 20 px disc is the face. 16 px for a
   * reading mark in the timeline's margin (M17) and a typist on the composer's typing line, with a 1 px ring. Below 24 px a
   * face holds one initial (M20): two at the 11 px minimum text ("MA" in Geist, 17.5 px) were cramped in 20 px.
   */
  size: {
    header: css.class({ width: '24px', height: '24px', borderWidth: '2px', fontWeight: 'semibold' }),
    row: css.class({
      width: '20px',
      height: '20px',
      borderWidth: 0,
      outlineWidth: '1px',
      outlineStyle: 'solid',
      outlineColor: 'bg',
      fontWeight: 'medium',
      letterSpacing: 'display',
    }),
    mark: css.class({ width: '16px', height: '16px', borderWidth: '1px', fontWeight: 'semibold' }),
  },
  glyph: {
    header: css.class({ width: '14px', height: '14px', flex: 'none' }),
    row: css.class({ width: '12px', height: '12px', flex: 'none' }),
    mark: css.class({ width: '10px', height: '10px', flex: 'none' }),
  },
  /**
   * The picture over the initials, inset so the person's colour shows around it as a ring (Slack's and Linear's coloured
   * ring on a photo): who is who still reads by colour, and the follow frame's colour still matches the face. Absolute,
   * so the box keeps its size whether the picture is there or not; `alt=""` with a failed load draws nothing, never a
   * broken-image icon, and the initials under it show.
   */
  photo: css.class({ position: 'absolute', borderRadius: 'full', objectFit: 'cover', pointerEvents: 'none', userSelect: 'none' }),
  photoInset: {
    header: css.class({ top: '1.5px', left: '1.5px', width: 'calc(100% - 3px)', height: 'calc(100% - 3px)' }),
    row: css.class({ top: '1.5px', left: '1.5px', width: 'calc(100% - 3px)', height: 'calc(100% - 3px)' }),
    mark: css.class({ top: '1px', left: '1px', width: 'calc(100% - 2px)', height: 'calc(100% - 2px)' }),
  },
}

/** The avatar's helpers: what a face is called, its initials, its tone and its fill. */
export class Avatar {
  static readonly styles = styles

  static readonly isPersonColor = (color: string | undefined): color is PersonColor => personColors.some(known => known === color)

  /**
   * An agent is named by its agent (D47): the server sends its configured name, never a generic "Agent". A subagent says
   * whose it is (M35): "Scout via Didi", the face being Didi's.
   */
  static readonly labelOf = (face: Face) => (face.agent === null ? (face.name ?? face.participant.replace(/^run:/u, 'agent ')) : Avatar.agentName(face.agent))

  /** An agent's name with its lead after "via" when it is a subagent (M35), what a tip and a list say. */
  static readonly agentName = (agent: NonNullable<Face['agent']>) => (agent.via === undefined ? agent.name : `${agent.name} via ${agent.via.name}`)

  /**
   * The letter an agent's square holds when it has no glyph: its name's first, or its lead's for a subagent (M35), so a
   * subagent's face is its lead's face.
   */
  static readonly agentLetter = (agent: NonNullable<Face['agent']>) => (agent.via?.name ?? agent.name).slice(0, 1).toUpperCase()

  static readonly isAgent = (face: Face) => face.kind === 'agent'

  static readonly initials = (face: Face) => TextKit.initials(Avatar.labelOf(face)) || '?'

  /** The initials a face of this size holds: two from 24 px, one (the name's first letter) below. */
  static readonly initialsAt = (face: Face, size: AvatarSize) => (size === 'header' ? Avatar.initials(face) : Avatar.initials(face).slice(0, 1))

  /** A person's picture over their initials, or nothing (no picture, still loading, failed, or an agent). */
  static readonly photo = <M>(h: Html.Tags<M>, face: Face, url: string, size: AvatarSize) =>
    url === '' || Avatar.isAgent(face)
      ? []
      : [h.img.attr('src', url).attr('alt', '').attr('draggable', 'false').attr('data-part', 'photo').class(classes(styles.photo, styles.photoInset[size]))]

  /**
   * An agent's tone slot: the one it chose, else the hash the agent directory paints its tile with — its lead's for a
   * subagent (M35), whose face is its lead's.
   */
  static readonly agentToneOf = (face: Face) => (face.agent === null ? null : (face.agent.tone ?? Identity.tone(face.agent.via?.id ?? face.agent.id)))

  /** The tile's fill alone: the agent's tone, the person's colour, else the quiet grey. */
  static readonly fillOf = (face: Face, color: string | undefined) => {
    const tone = Avatar.agentToneOf(face)
    if (tone !== null) return Identity.tints[tone] ?? ''
    return Avatar.isPersonColor(color) ? styles.person[color] : styles.unknown
  }

  /** The ids of `faces` not asked for yet, once each, and the ids asked for after asking them. */
  static readonly unasked = (faces: ReadonlyArray<Face>, asked: ReadonlyArray<string>) => {
    const ids = [...new Set(faces.map(face => face.participant))].filter(participant => !asked.includes(participant))
    return { asked: [...asked, ...ids], ids }
  }
}
