import { sha256Hex } from '@notrecode/transport/sha256'
import { Effect } from 'effect'

/**
 * The `cardKey` a program is stored under in its thread: `id:<Card id>` when the program names one, else
 * `hash:<first 16 hex of its sha-256>`. The page (`CardState.key`) and the server (`closed.ts`, which finds the cards
 * a thread's messages hold) compute it the same way, so a key the server names is the key the island draws.
 */
export class CardKey {
  static readonly of = (source: string, cardId: string | null): Effect.Effect<string> => {
    if (cardId !== null && cardId.trim() !== '') return Effect.succeed(`id:${cardId.trim().slice(0, 190)}`)

    // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page over plain HTTP has no `crypto.subtle` and `sha256Hex` hashes in pure TypeScript to the same hex
    return Effect.map(sha256Hex(source, globalThis.crypto?.subtle), digest => `hash:${digest.slice(0, 16)}`)
  }
}
