import { Option } from 'effect'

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
   * This page came from `mao serve` (`<meta name="maocode-served">`), so it is a client of another machine's
   * installation: the first-run checklist is that installation's own shell work, not the browser's.
   */
  served: false,
  /**
   * This page reached the installation from another machine: served, and its origin is not this machine's loopback
   * (`remoteView`). The first-run card is the host's own shell work, so the empty page names
   * `mao setup` on the host instead of drawing it.
   */
  remote: false,
  /**
   * Where this page fetches a stored file's bytes over HTTP (`GET /artifacts/<id>?token=…` from `artifacts.get`): `''`
   * for the served page (its own origin), the transport's `http(s)` origin for a page given one, `null` through the relay,
   * which carries no HTTP, so pictures come as data over the connection instead. `entry.ts` fills it before mounting.
   */
  artifactBase: unknownArtifactBase(),
  /**
   * Whether this page speaks for an invitation's guest (`guest:<invite>:<n>`, minted only by `web.guestLogin`): it acts
   * on the one thread it was invited to, and its `@guest` ceiling never holds `threads.create`, so no surface offers to
   * start a thread or add a project. Unknown until the transport answers: an owner page until then.
   */
  guest: (): boolean => Option.exists(viewer.participant, id => id.startsWith('guest:')),
}
