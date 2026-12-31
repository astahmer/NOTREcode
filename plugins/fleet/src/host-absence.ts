import { Schema } from 'effect'

/**
 * Why a host the fleet knows has no worker connected, as the coordinator last saw it:
 * `never-joined` (a person named it before any join), `not-running` (it was connected and still may rejoin),
 * `signed-out` (its sign-in was refused, revoked by a drain, or ran out), `worker-outdated` and `server-outdated`
 * (the two speak no common fleet version, and which side is the older one).
 */
const AbsenceCause = Schema.Literals(['never-joined', 'not-running', 'signed-out', 'worker-outdated', 'server-outdated'])
type AbsenceCause = typeof AbsenceCause.Type

/** The causes a refused join leaves behind; the others are read from the roster and the tokens. */
export const RefusalCause = Schema.Literals(['signed-out', 'worker-outdated', 'server-outdated'])
export type RefusalCause = typeof RefusalCause.Type

/** What a list says about a host that is not connected, and the one command that changes it. */
export const HostAbsence = Schema.Struct({
  cause: AbsenceCause,
  sentence: Schema.String,
  /** What to do, naming the machine the command runs on. */
  next: Schema.String,
  command: Schema.String,
})
export type HostAbsence = typeof HostAbsence.Type

const enrollCommand = (id: string) => `notre fleet enroll --worker-id ${id}`

/** The sentence, the next step and its command for a host without a worker: the page and the CLI print the same words. */
export const hostAbsence = (host: {
  readonly id: string
  readonly lastSeenAt: number
  readonly refused: { readonly cause: RefusalCause } | null
  /** Whether a join token bound to this host is still valid, so its worker may come back by itself. */
  readonly mayRejoin: boolean
  /** The coordinator's address as that machine dials it. */
  readonly url: string
}): HostAbsence => {
  if (host.refused?.cause === 'worker-outdated')
    return {
      cause: 'worker-outdated',
      sentence: 'Its NOTREcode is too old for this server, so its worker was refused.',
      next: 'Update NOTREcode on that machine, then start its worker again:',
      command: 'notre update',
    }
  if (host.refused?.cause === 'server-outdated')
    return {
      cause: 'server-outdated',
      sentence: 'Its NOTREcode is newer than this server, so its worker was refused.',
      next: 'Update NOTREcode on this server, then restart it:',
      command: 'notre update',
    }
  if (host.refused === null && host.lastSeenAt === 0)
    return {
      cause: 'never-joined',
      sentence: 'No worker has joined from this machine yet.',
      next: 'On this server, print the line to run there:',
      command: enrollCommand(host.id),
    }
  if (host.refused === null && host.mayRejoin)
    return {
      cause: 'not-running',
      sentence: 'The NOTREcode worker is not running there, or the machine is off or cannot reach this server.',
      next: 'Start the worker on that machine:',
      command: `notre worker join ${host.url} --id ${host.id}`,
    }
  return {
    cause: 'signed-out',
    sentence: 'The NOTREcode worker there is no longer allowed to join: its sign-in was refused or ran out.',
    next: 'On this server, print a new line to run there:',
    command: enrollCommand(host.id),
  }
}
