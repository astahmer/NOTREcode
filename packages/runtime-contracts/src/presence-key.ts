import { Schema } from 'effect'

/**
 * Who presence says a participant is (multiplayer D186, PROPOSED): this installation's participant by its
 * id, another installation's (the kernel's `installation`, set by federation) by `JSON.stringify([installation, id])`,
 * as the inbox keys a peer's recipient and the kernel a peer's idempotency. Each status, lease (its focus, whom its tab
 * follows, when it was last seen) and typing flag is stored under it, and each answer names the person by it, so another
 * installation's `alice` is never this installation's `alice`.
 */
export const presenceIdOf = (who: { readonly id: string; readonly installation?: string | null | undefined }): string =>
  who.installation === undefined || who.installation === null ? who.id : JSON.stringify([who.installation, who.id])

const decodePeerKey = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))

/** Reading a `presenceIdOf` key back: presence itself, drop's targets and members' guest scope read watchers with it. */
export class PresenceKey {
  /** The installation and id a key names, or undefined for this installation's participant (or a run). */
  static readonly peerOf = (participant: string): { readonly installation: string; readonly id: string } | undefined => {
    if (!participant.startsWith('[')) return undefined
    const decoded = decodePeerKey(participant)
    return decoded._tag === 'Some' ? { installation: decoded.value[0], id: decoded.value[1] } : undefined
  }

  /**
   * The id `participants.resolve` names a watcher by: its own, or another installation's person's id when it is a
   * `did:`, the same person everywhere. Another installation's other ids name nobody here: its `alice` is not ours.
   */
  static readonly profileIdOf = (participant: string): string | undefined => {
    const peer = PresenceKey.peerOf(participant)
    if (peer === undefined) return participant
    return peer.id.startsWith('did:') ? peer.id : undefined
  }
}
