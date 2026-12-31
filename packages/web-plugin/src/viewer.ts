import { Effect, Option, Schema, Stream } from 'effect'
import { KernelClient } from './client.ts'

const loopbackHostnames: ReadonlyArray<string> = ['127.0.0.1', 'localhost', '[::1]', '::1']

/** The page's origin is this machine's loopback: a window Show in Finder opens on the server's screen is the reader's. */
export const onServerMachine = (hostname: string) => loopbackHostnames.includes(hostname) || hostname.endsWith('.localhost')

export const remoteView = (options: { readonly served: boolean; readonly hostname: string }) => options.served && !onServerMachine(options.hostname)

/** No HTTP route to stored files until `entry.ts` knows how the page connects. */
const unknownArtifactBase = (): string | null => null

/**
 * Who this page speaks for, once the transport answered: the served page's session participant, or the participant the
 * dev/paired transport authenticated. Views that name another person (the thread list's creator label) compare against
 * it; `entry.ts` fills it once the connection exists, and it stays empty until then.
 */
export const viewer = {
  participant: Option.none<string>(),
  /**
   * This installation's did (`federation.installation.info`), once `entry.ts` read it: a thread our own person started on
   * a peer names them by it, and the thread list reads them as the reader (multiplayer M77). Empty without federation,
   * for a guest, and until the read answers.
   */
  installation: Option.none<string>(),
  /**
   * This page came from `notre serve` (`<meta name="notrecode-served">`), so it is a client of another machine's
   * installation: the first-run checklist is that installation's own shell work, not the browser's.
   */
  served: false,
  /**
   * This page reached the installation from another machine: served, and its origin is not this machine's loopback
   * (`remoteView`). The first-run card is the host's own shell work, so the empty page names
   * `notre setup` on the host instead of drawing it.
   */
  remote: false,
  /**
   * Where this page fetches a stored file's bytes over HTTP (`GET /artifacts/<id>?token=…` from `artifacts.get`): `''`
   * for the served page (its own origin), the transport's `http(s)` origin for a page given one, `null` through the relay,
   * which carries no HTTP, so pictures come as data over the connection instead. `entry.ts` fills it before mounting.
   */
  artifactBase: unknownArtifactBase(),
  /**
   * Whether this page speaks for an invitation's guest (`guest:<invite>:<n>`, minted only by `web.guestSignIn`): it acts
   * on the one thread it was invited to, and its `@guest` ceiling never holds `threads.create`, so no surface offers to
   * start a thread or add a project. Unknown until the transport answers: an owner page until then.
   */
  guest: (): boolean => Option.exists(viewer.participant, id => id.startsWith('guest:')),
}

/** What `federation.installation.info` answers, as far as the page needs it. */
const InstallationInfo = Schema.Struct({ did: Schema.String })

/**
 * Reads this installation's did into `viewer.installation` (multiplayer M77), once the participant is known. A guest's
 * ceiling holds no federation read. The welcome already names the loaded plugins, so a page without federation also
 * asks nothing. A client without generation information still tries the read.
 */
export const learnInstallation: Effect.Effect<void, never, KernelClient> = Effect.gen(function* () {
  if (viewer.guest()) return
  const client = yield* KernelClient
  const generation = yield* Stream.runHead(client.generations)
  if (Option.exists(generation, current => !current.plugins.some(plugin => plugin.id === 'federation'))) return
  const answer = yield* client.invokeById('federation.installation.info', {}, { readOnly: true }).pipe(Effect.option)
  const info = Option.flatMap(answer, Schema.decodeUnknownOption(InstallationInfo))
  if (Option.isSome(info)) viewer.installation = Option.some(info.value.did)
})
