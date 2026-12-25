import { threadsList } from '@notrecode/threads/contracts'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { type Context, Effect, Option, Schema } from 'effect'
import { onboardingStatus } from '../contracts.ts'
import { SetupAddress } from './setup-address.ts'

type Kernel = Context.Service.Shape<typeof KernelClient>

/**
 * A brand-new installation's first visit opens the setup page (`?setup`) by itself, as Linear's and Raycast's first launch
 * open their onboarding; leaving that page once, skipped or finished, ends it for every browser. The state is the
 * installation's own setting (`web.setupOpens`), never this browser's storage, so a second browser or a cleared one does
 * not bring it back.
 */
const key = 'web.setupOpens'

/**
 * What `config.get` answers for the key, as much as this check reads. Called by id: config's contracts would make this
 * plugin and config import each other.
 */
const SettingRead = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })

/**
 * The checklist as a starting page reads it: the first-visit check and the first-run card mount one after the other, so
 * the second takes the first's answer. A write in between drops it, as for every read the client keeps.
 */
const report = (client: Kernel) => client.invoke(onboardingStatus, {}, { maxAge: 5_000 })

/**
 * Whether this page speaks for the installation's owner: an invitation's guest (`guest:<invite>:<n>`) never does, and a
 * page whose participant is not known yet is not assumed to.
 */
const owner = (participant: Option.Option<string>) => Option.exists(participant, id => !id.startsWith('guest:'))

/**
 * The page this visit draws: the setup page only for the owner's own browser on this machine, while nothing is set up and
 * no thread exists. Setup configures the installation, so an invited person never gets it, wherever they open the link.
 */
const opens = (options: {
  readonly setting: unknown
  readonly complete: boolean
  readonly threads: number
  readonly remote: boolean
  readonly owner: boolean
}) => options.owner && options.setting !== 'never' && !options.complete && !options.remote && options.threads === 0

/**
 * Asks the installation whether this visit opens setup; a refused read keeps the shell, which is never a dead end. One
 * thread, archived or not, settles it, and nearly every page load finds one: the setup state, seconds of work on a busy server, is asked
 * only of an installation that has none.
 */
const check = Effect.fn('setup first visit check')(
  function* (client: Kernel, options: { readonly remote: boolean; readonly owner: boolean }) {
    if (options.remote || !options.owner) return false
    const { threads } = yield* client.invoke(threadsList, { limit: 1, includeArchived: true })
    if (threads.length > 0) return false
    const read = yield* Effect.all(
      {
        setting: client.invokeById('config.get', { key }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SettingRead))),
        status: report(client),
      },
      { concurrency: 'unbounded' },
    )

    return opens({
      setting: read.setting.settings[0]?.value,
      complete: read.status.complete,
      remote: options.remote,
      owner: options.owner,
      threads: threads.length,
    })
  },
  Effect.orElseSucceed(() => false),
)

/**
 * The shell's first visit check hands over to the setup page when this visit opens it: the page loads again on
 * `?setup`, so the shell never draws behind it.
 */
const handOver = (client: Kernel, options: { readonly remote: boolean; readonly participant: Option.Option<string> }) =>
  check(client, { remote: options.remote, owner: owner(options.participant) }).pipe(
    Effect.flatMap(opens => (opens ? Effect.sync(SetupAddress.open).pipe(Effect.andThen(Effect.never)) : Effect.void)),
  )

/** Records that the setup page was left: the installation's next first visit stays on the app. */
const settle = (client: Kernel) => client.invokeById('config.set', { key, value: 'never' }).pipe(Effect.asVoid)

export class SetupFirstVisit {
  static readonly owner = owner
  static readonly opens = opens
  static readonly report = report
  static readonly check = check
  static readonly handOver = handOver
  static readonly settle = settle
}
