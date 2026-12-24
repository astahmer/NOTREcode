import { threadsList } from '@notrecode/threads/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { type Context, Effect, Option, Stream } from 'effect'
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
 * The checklist as a starting page reads it: this check and the first-run card mount one after the other, so the second
 * takes the first's answer. A write in between drops it, as for every read the client shares.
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
 * Asks whether this visit opens setup; a refused read keeps the shell, which is never a dead end. The setting comes from
 * the `web.*` values the page already follows, and only an installation that may still open setup is asked for a thread.
 */
const check = (client: Kernel, options: { readonly complete: boolean; readonly remote: boolean; readonly owner: boolean }) =>
  Effect.gen(function* () {
    if (options.complete || options.remote || !options.owner) return false
    const followed = yield* Stream.runHead(pageSettings.of().follow([key])).pipe(Effect.provideService(KernelClient, client))
    // A page without the config plugin follows nothing, and the setting that ends this visit could not be written.
    if (Option.isNone(followed)) return false
    const asked = { setting: followed.value[0], complete: options.complete, remote: options.remote, owner: options.owner }
    if (!opens({ ...asked, threads: 0 })) return false
    const { threads } = yield* client.invoke(threadsList, { limit: 1 })

    return opens({ ...asked, threads: threads.length })
  }).pipe(Effect.orElseSucceed(() => false))

/**
 * The shell's first status read hands over to the setup page when this visit opens it: the page loads again on
 * `?setup`, so the shell never draws behind it.
 */
const handOver = (client: Kernel, options: { readonly complete: boolean; readonly remote: boolean; readonly participant: Option.Option<string> }) =>
  check(client, { complete: options.complete, remote: options.remote, owner: owner(options.participant) }).pipe(
    Effect.flatMap(opens => (opens ? Effect.sync(SetupAddress.open).pipe(Effect.andThen(Effect.never)) : Effect.void)),
  )

/** Records that the setup page was left: the installation's next first visit stays on the app. */
const settle = (client: Kernel) => client.invokeById('config.set', { key, value: 'never' }).pipe(Effect.asVoid)

export class SetupFirstVisit {
  static readonly owner = owner
  static readonly opens = opens
  static readonly report = report
  static readonly handOver = handOver
  static readonly settle = settle
}
