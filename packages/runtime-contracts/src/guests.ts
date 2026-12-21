/**
 * Whether a participant id is a guest: an invitation's browser joiner (`guest:<inviteId>:<n>`) or a person posting in a
 * chat thread bridged to a notrecode thread (`bridge:<platform>:<user>`, multiplayer M45, D116). Both reached a thread
 * without an account the owner trusts, so every plugin that confines a guest must confine both the same way; one helper
 * keeps a new prefix from being missed in one plugin and honoured in another. Plugin-side only: the kernel never
 * branches on participant names.
 */
export const isGuestSubject = (id: string): boolean => id.startsWith('guest:') || id.startsWith('bridge:')
