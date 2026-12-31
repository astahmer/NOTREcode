import { contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { isGuestSubject } from './guests.ts'

/** The caller in the words of a refusal: a person's name on a call somebody else makes for them is not that person. */
const named = (participant: Participant) =>
  participant.kind === 'human' ? `a call on behalf of someone, as "${participant.id}",` : `${participant.kind} "${participant.id}"`

/**
 * Whether the caller may decide something for the installation: accept, approve, close, apply. A person acting for
 * themselves who has a name here; a guest is a person too, and decides nothing for the others.
 */
export const callerDecides: Effect.Effect<boolean> = Effect.map(
  Effect.all([Effect.service(CurrentInvocation), callerIsPerson]),
  ([{ participant }, person]) => person && !isGuestSubject(participant.id),
)

/**
 * Refuses an operation marked `personOnly` to every caller but a person acting for themselves (`callerIsPerson`), with the
 * step the mark names. One contribution of the core plugin for all of them: a mark is enough, and no plugin that
 * implements one can leave it out.
 */
export const personOnlyGuard = contributeEach({
  select: operation => operation.personOnly !== undefined,
  build: operation => ({
    phase: 'admit',
    name: 'person-only',
    guard: () =>
      Effect.map(Effect.all([Effect.service(CurrentInvocation), callerIsPerson]), ([{ participant }, person]) =>
        person
          ? Verdict.allow
          : Verdict.deny(`${named(participant)} cannot call ${operation.id}: only a person may. Ask the person to ${operation.personOnly}.`),
      ),
  }),
})

/** The guard alone, for a kernel built without the core plugin that carries it (a plugin's own tests). */
export const personOnlyPlugin = definePlugin({ id: 'person-only', version: '1.0.0', operations: [], setup: Effect.succeed([personOnlyGuard]) })
