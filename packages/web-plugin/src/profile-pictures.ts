import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { Deferred, Effect, Schema } from 'effect'
import type { KernelClient } from './client.ts'

/**
 * A person's profile picture wherever a plugin draws their face outside presence (owner 2026-12-20: "il y a des zones où
 * il y a pas l'avatar personnalisé"): the Share sheet's people with access. The face keeps its initials under the
 * picture, so a person without one, a refused read or a picture still loading draws what it drew before.
 *
 * `participants.resolve` names each person's picture by its content hash; `load` reads the bytes with
 * `participants.avatar` once per hash per page, shared by every island that asks (a changed picture is a new hash). Read
 * by operation id, so this package needs no dependency on the participants plugin.
 */

type Client = KernelClient['Service']

const decodePicture = Schema.decodeUnknownEffect(Schema.Struct({ mediaType: Schema.String, base64: Schema.String }))

/** The page's pictures by hash, each read's one answer; a read that failed answers `''` and is forgotten. */
const pictures = new Map<string, Deferred.Deferred<string>>()

const styles = {
  /** The face the picture covers: its box clips the picture to its shape. */
  holder: css.class({ position: 'relative', overflow: 'hidden' }),
  /** Absolute, so the face keeps its size with or without it; `alt=""` draws nothing when it fails, never a broken icon. */
  photo: css.class({
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    pointerEvents: 'none',
    userSelect: 'none',
  }),
}

export class ProfilePictures {
  static readonly styles = styles

  /** The picture behind `hash` as a `data:` URL, `''` when it cannot be read: read once per page, shared by every island. */
  static readonly load = (client: Client, hash: string): Effect.Effect<string> =>
    Effect.suspend(() => {
      const known = pictures.get(hash)
      if (known !== undefined) return Deferred.await(known)
      const answer = Deferred.makeUnsafe<string>()
      pictures.set(hash, answer)
      return client.invokeById('participants.avatar', { hash }, { readOnly: true, keep: true }).pipe(
        Effect.flatMap(decodePicture),
        Effect.map(bytes => `data:${bytes.mediaType};base64,${bytes.base64}`),
        Effect.orElseSucceed(() => ''),
        Effect.onExit(exit =>
          Effect.sync(() => {
            const url = exit._tag === 'Success' ? exit.value : ''
            if (url === '') pictures.delete(hash)
            Deferred.doneUnsafe(answer, Effect.succeed(url))
          }),
        ),
      )
    })

  /** The picture over a face's initials (the face carries `styles.holder`), or nothing without one. */
  static readonly photo = <M>(h: Html.Tags<M>, url: string | undefined) =>
    url === undefined || url === '' ? [] : [h.img.attr('src', url).attr('alt', '').attr('draggable', 'false').attr('data-part', 'photo').class(styles.photo)]
}
