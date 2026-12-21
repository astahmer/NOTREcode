import { ContentHash } from '@notrecode/kernel/hash'
import type { AvatarColor, AvatarMediaType, ProfileKind } from './contracts.ts'

/**
 * The defaults of a profile, kept pure so they read like a rule: a name per identity source, initials, a stable color,
 * and the magic-byte sniff that decides whether bytes are an avatar at all. Nothing here touches the database or a
 * service, so a caller can reason about a rendered name without a kernel.
 */

export interface ProfileIdentity {
  readonly id: string
  readonly kind: string
  readonly installation?: string | null | undefined
}

const lastSix = (value: string) => value.slice(-6)

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0) => prefix.every((byte, index) => bytes[at + index] === byte)

export class ProfileDefaults {
  /** What a participant is, from its kind and the id shapes the harness hands out. */
  static readonly kindOf = (participant: ProfileIdentity): ProfileKind => {
    if (participant.kind === 'agent') return 'agent'
    if (participant.id.startsWith('agent:') || participant.id.startsWith('run:')) return 'agent'
    if (participant.installation !== undefined && participant.installation !== null) return 'peer'
    if (participant.id.startsWith('did:')) return 'device'
    if (participant.kind === 'human') return 'human'
    return 'service'
  }

  /**
   * The name a participant has before anyone edits it: an agent's configured name (`agents.get`, D47), else its id, `agent run` for a run, the paired device's
   * own name (or a short did) for a device, `id@<did tail>` for a peer, `$USER` for the local person, `Guest <n>` for an
   * invitation's guest (numbered in the order guests joined the installation), `Discord guest` for a bridged chat poster, and the id otherwise. The host name is deliberately absent: it is `@admin` data on this installation, not something every
   * client should see.
   */
  static readonly defaultNameOf = (options: {
    readonly participant: ProfileIdentity
    readonly localUser?: string | undefined
    readonly deviceName?: string | undefined
    readonly guestNumber?: number | undefined
    readonly agentName?: string | undefined
  }): string => {
    const { participant } = options
    const kind = ProfileDefaults.kindOf(participant)
    if (kind === 'peer') return `${participant.id}@${lastSix(participant.installation ?? '')}`
    if (kind === 'device') return options.deviceName ?? `device ·${lastSix(participant.id)}`
    if (participant.id.startsWith('agent:')) return options.agentName ?? participant.id.slice('agent:'.length)
    if (participant.id.startsWith('run:')) return 'agent run'
    if (participant.id === 'local' && options.localUser !== undefined && options.localUser !== '') return options.localUser
    if (ProfileDefaults.isGuest(participant.id)) return options.guestNumber === undefined ? 'Guest' : `Guest ${String(options.guestNumber)}`
    const bridged = ProfileDefaults.bridgedPlatformOf(participant.id)
    if (bridged !== undefined) return `${bridged} guest`
    return participant.id
  }

  /**
   * The platform a bridged chat poster came from (`bridge:discord:<user>` → `Discord`, multiplayer M45/M50), or undefined.
   * The chat-bridge stores the poster's display name with `participants.setFor`; until it has, the timeline and presence
   * show this instead of the raw platform id, which means nothing to a reader and is not theirs to see.
   */
  static readonly bridgedPlatformOf = (id: string): string | undefined => {
    const platform = /^bridge:([a-z][a-z0-9-]*):/.exec(id)?.[1]
    return platform === undefined ? undefined : `${platform.charAt(0).toUpperCase()}${platform.slice(1)}`
  }

  /** An invitation's browser guest (`guest:<inviteId>:<n>`, minted by `web.redeem`). */
  static readonly isGuest = (id: string): boolean => id.startsWith('guest:')

  private static readonly palette: ReadonlyArray<AvatarColor> = ['cobalt', 'green', 'ink']

  /** The shared 32-bit content address: the same id always gets the same color, with no stored row and no random seed. */
  static readonly colorOf = (id: string): AvatarColor => ProfileDefaults.palette[ContentHash.of(id) % ProfileDefaults.palette.length] ?? 'cobalt'

  /**
   * The image type the bytes actually are, or `undefined` for anything else (an SVG included: it carries script). The
   * declared media type is never trusted on its own.
   */
  static readonly sniffImage = (bytes: Uint8Array): AvatarMediaType | undefined => {
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'image/png'
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
    if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
    return undefined
  }
}
