import type { Watcher } from './contracts/heartbeat.ts'
import type { PresenceStatus } from './contracts/views.ts'

/**
 * The presence status (M75), per person: who sees them at all. One vocabulary for every control that sets it (the
 * people list, Settings › Presence, the palette, `notre presence status`), so each says the same three words.
 */
export class Status {
  /** The three choices in the order every control lists them, with the words they show and what each does. */
  static readonly choices: ReadonlyArray<{ readonly value: PresenceStatus; readonly label: string; readonly tip: string }> = [
    { value: 'visible', label: 'Visible', tip: 'Others see you here and where you are' },
    { value: 'hide-where', label: 'Hide where I am', tip: 'Others see you here, never where you are' },
    { value: 'invisible', label: 'Invisible', tip: 'Others see no trace of you; you still see them' },
  ]

  /** What every control says under the choices. */
  static readonly help = 'Invisible hides your avatar, reading place, typing and follow from everyone else, on every device. What you do is still yours.'

  /** The idle switch's words: on (the default), others see you fade and "away 5m" once you stop moving. */
  static readonly idleLabel = 'Show when I’m idle'

  /** A picked value as a status, or undefined for anything else (a stale page, a hand-made message). */
  static parse(value: string): PresenceStatus | undefined {
    return Status.choices.find(choice => choice.value === value)?.value
  }

  /** Whether the reader is Invisible now, as the server marks the reader's own watchers (live across every device). */
  static invisibleIn(watchers: ReadonlyArray<Pick<Watcher, 'participant' | 'invisible'>>, self: string) {
    return watchers.some(watcher => watcher.participant === self && watcher.invisible === true)
  }
}
