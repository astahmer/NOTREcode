import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { agentToneSlot } from '@notrecode/web-plugin/agent-tile'
import { classes } from '@notrecode/web-plugin/design'
import { KernelClient } from '@notrecode/web-plugin/client'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Identity } from '@notrecode/web-plugin/identity'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect, Schema, Stream } from 'effect'

/**
 * Who started a thread, by their face before its title (owner 2026-12-20: "je vois pas qui a créé le thread, je vois
 * pas son avatar"). Each row of this installation wears its creator's face, the reader's own rows included: with several
 * people on one installation, the faces tell their threads apart at a glance, where the name beside the title was left
 * out for the reader and, in a narrow sidebar, took the title's room. A person wears their profile picture inside a ring
 * of their colour, else their initial in it; a service a square with its initial; an agent its own square face, its glyph
 * (else its name's letter) on its tone (M35), the tile the timeline's author line and presence draw, so one agent looks
 * the same on its row, in its thread and in the header. The name is the face's tip and label.
 *
 * The list asks `participants.resolve` for the creators its rows name, again only when one of their pictures may have
 * changed (M44), and `participants.avatar` once per picture (a hash is the picture's content, so the tab keeps it). A
 * refused or failed read draws no face: the name stays.
 */

/** The fields of a `participants.resolve` profile a row's face needs. */
export const CreatorFace = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['human', 'agent', 'device', 'peer', 'service']),
  initials: Schema.String,
  color: Schema.Literals(['cobalt', 'green', 'ink']),
  /** The profile picture's content hash; `null` draws the initial. */
  avatar: Schema.NullOr(Schema.String),
  /**
   * The agent this creator is (M33's `Profile.agent`): identity, handle, glyph and tone. Absent for a person and from a
   * server older than the field, whose agent rows keep their maker mark and draw no face.
   */
  agent: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ identity: Schema.String, handle: Schema.String, glyph: Schema.String, tone: Schema.NullOr(Schema.Int) })),
  ),
})
export type CreatorFace = typeof CreatorFace.Type

const Resolved = Schema.Struct({
  profiles: Schema.Array(
    Schema.Struct({
      participant: Schema.String,
      name: Schema.String,
      kind: CreatorFace.fields.kind,
      initials: Schema.String,
      color: CreatorFace.fields.color,
      avatar: Schema.optionalKey(Schema.NullOr(Schema.Struct({ hash: Schema.String }))),
      agent: CreatorFace.fields.agent,
    }),
  ),
})
const decodeResolved = Schema.decodeUnknownEffect(Resolved)
const decodePicture = Schema.decodeUnknownEffect(Schema.Struct({ mediaType: Schema.String, base64: Schema.String }))

/** What the read tells the list: the creators' faces, then each picture as it arrives (`''` when it cannot be read). */
export type CreatorRead =
  | { readonly _tag: 'faces'; readonly faces: Readonly<Record<string, CreatorFace>> }
  | { readonly _tag: 'picture'; readonly hash: string; readonly url: string }

/** The most ids one `participants.resolve` takes. */
const resolveBatch = 200

/**
 * The faces of the creators `ids` names (sorted, comma-joined, so the same rows ask once), then their pictures, and again
 * each time one of their pictures may have changed (`ProfilePictures.changes`, M44: the server says so, a picture is
 * saved here, the person comes back to the page), so a row redraws a new picture with no reload. A read still running
 * when the next change arrives gives way to it. Row faces are decoration: a failure is quiet and the row keeps its name.
 */
export const readCreators = (ids: string): Stream.Stream<CreatorRead, never, KernelClient> =>
  ids === ''
    ? Stream.empty
    : Stream.concat(Stream.make(undefined), ProfilePictures.changes(ids.split(',').slice(0, resolveBatch))).pipe(Stream.switchMap(() => readOnce(ids)))

/** One read of `readCreators`: the faces, then each picture. */
const readOnce = (ids: string): Stream.Stream<CreatorRead, never, KernelClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const answer = yield* client.invokeById('participants.resolve', { ids: ids.split(',').slice(0, resolveBatch) }, { readOnly: true })
      const { profiles } = yield* decodeResolved(answer)

      const faces = Object.fromEntries(
        profiles.map(profile => [
          profile.participant,
          {
            name: profile.name,
            kind: profile.kind,
            initials: profile.initials,
            color: profile.color,
            avatar: profile.avatar?.hash ?? null,
            ...(profile.agent == null ? {} : { agent: profile.agent }),
          },
        ]),
      )
      const hashes = [...new Set(Object.values(faces).flatMap(face => (face.avatar === null || face.kind !== 'human' ? [] : [face.avatar])))]
      const picture = (hash: string) =>
        client.invokeById('participants.avatar', { hash }, { readOnly: true, keep: true }).pipe(
          Effect.flatMap(decodePicture),
          Effect.map(bytes => `data:${bytes.mediaType};base64,${bytes.base64}`),
          Effect.orElseSucceed(() => ''),
          Effect.map((url): CreatorRead => ({ _tag: 'picture', hash, url })),
        )
      return Stream.concat(
        Stream.succeed<CreatorRead>({ _tag: 'faces', faces }),
        Stream.fromIterable(hashes).pipe(Stream.mapEffect(picture, { concurrency: 4 })),
      )
    }).pipe(Effect.orElseSucceed(() => Stream.empty)),
  )

const styles = {
  // 16 px before a 13 px title: a row is the quietest place a face is drawn. It sits 4 px after the state glyph, half the
  // line's gap, so the two read as one lead before the title instead of two icons taking its room (owner 2026-12-20).
  face: css.class({
    $raw: { marginLeft: '-4px' },
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
    borderRadius: 'full',
    overflow: 'hidden',
    fontSize: '3xs',
    fontWeight: 'semibold',
    lineHeight: 'none',
  }),
  square: css.class({ borderRadius: 'sm' }),
  /** An agent's glyph inside its 16 px square: the tile's mark, scaled to the face. */
  glyph: css.class({ width: '11px', height: '11px' }),
  // The tinted tones the row's project avatar wears, not the header's solid ones: a full colour disc on every row
  // outweighed the title beside it. The ring of a picture keeps the same tint.
  color: {
    cobalt: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
    green: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
    ink: css.class({ backgroundColor: 'border-strong', color: 'fg' }),
  },
  photo: css.class({
    position: 'absolute',
    top: '1px',
    left: '1px',
    width: 'calc(100% - 2px)',
    height: 'calc(100% - 2px)',
    borderRadius: 'full',
    objectFit: 'cover',
    pointerEvents: 'none',
    userSelect: 'none',
  }),
}

/**
 * A creator's face: their picture over their initial in their colour, or the initial alone while it loads or lacks one;
 * an agent's square with its glyph on its tone. Its tip and its label say who started the thread (`you` on the reader's
 * own), as the name beside the title did, and it carries that name's `data-creator` when the row names someone else
 * (`ThreadRow.creator`).
 */
export const creatorFace = <M>(
  h: Html.H<M>,
  face: CreatorFace,
  pictures: Readonly<Record<string, string>>,
  who: { readonly participant: string; readonly named: string | undefined; readonly mine: boolean },
) => {
  const said = `Started by ${who.mine ? 'you' : face.name}`
  const base = h.span
    .attr('data-part', 'creator-face')
    .attr('data-creator-face', who.participant)
    .attr('data-creator', who.named)
    .attr('role', 'img')
    .attr('aria-label', said)
    .attr('data-tip', said)
  const agent = face.agent ?? null
  if (agent !== null) {
    const glyph = isMask(agent.glyph) ? agent.glyph : ''
    const tone = agentToneSlot(agent)
    return base
      .attr('data-shape', 'square')
      .attr('data-agent-identity', agent.identity)
      .attr('data-agent-glyph', glyph === '' ? 'letter' : glyph)
      .attr('data-agent-tone', String(tone))
      .class(classes(styles.face, styles.square, Identity.tints[tone] ?? Identity.tints[0] ?? ''))
      .children(
        glyph === ''
          ? face.name.slice(0, 1).toUpperCase()
          : h.span.attr('data-part', 'agent-glyph').attr('aria-hidden', 'true').class(classes(iconMasks[glyph], styles.glyph)),
      )
  }
  const url = face.avatar === null || face.kind !== 'human' ? '' : (pictures[face.avatar] ?? '')
  return base
    .attr('data-shape', face.kind === 'human' ? 'circle' : 'square')
    .attr('data-photo', url === '' ? undefined : 'on')
    .class(classes(styles.face, styles.color[face.color], face.kind !== 'human' && styles.square))
    .children(
      (face.initials || face.name).slice(0, 1).toUpperCase(),
      ...(url === '' ? [] : [h.img.attr('src', url).attr('alt', '').attr('draggable', 'false').class(styles.photo)]),
    )
}
