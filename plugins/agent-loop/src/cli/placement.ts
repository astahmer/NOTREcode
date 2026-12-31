import { type CliPreparation, LiveServe } from '@notrecode/cli-plugin'
import { Effect, Option } from 'effect'

/**
 * Where a turn a one-shot command starts runs, decided before anything boots. `Served`: this home's `notre serve` runs
 * it, so it outlives the command (VISION §6 item 10). `Here`: this process runs it and it stops with the command, because
 * no serve answers (`alone`), the serve would hold this home's first token to `server.expose` (`not-owner`), the serve
 * runs the recovery boot (`safe`), the serve would run it under other settings than this folder's (`settings`, with what
 * differs), or the person asked for that (`--local`). A turn sent with `--remote`, `--remote-url` or `--server` is `Here`
 * too as far as the command can tell, and its caller is remote: it keeps its own Ctrl-C.
 *
 * `notre chat`, `notre -p` and `notre runs retry|resume` share it, so each places its work by one rule and says so in the
 * same words.
 */
export type Placement =
  | { readonly _tag: 'Served'; readonly url: string }
  | { readonly _tag: 'Here'; readonly why: 'alone' | 'local' | 'not-owner' | 'safe' }
  | { readonly _tag: 'Here'; readonly why: 'settings'; readonly differs: string }

/**
 * What a command placed: the turn on a thread (`notre chat`, `notre -p`), or a run it retries or resumes (`notre runs
 * retry|resume`), which may be any kind of run, so its line says "the run" where a turn's says "the turn".
 */
type Placed = { readonly thread: string } | { readonly run: string }

/** The line that says where the work runs, so nobody closes a terminal believing it goes on (or stops) when it does not. */
const line = (placement: Placement, remote: boolean, subject: Placed): string | undefined => {
  const named = 'thread' in subject ? `thread ${subject.thread}` : `run ${subject.run}`
  const noun = 'thread' in subject ? 'turn' : 'run'
  if (placement._tag === 'Served') return `[handed to notre serve at ${placement.url}: ${named} runs there; Ctrl-C stops watching and leaves it running]`
  if (remote) return undefined
  if (placement.why === 'local') return `[--local: the ${noun} runs in this process and stops with it]`
  if (placement.why === 'not-owner')
    return `[the ${noun} runs in this process and stops with it: this home's \`notre serve\` runs, but not as the owner's own server (the first of server.tokens is not the owner's token, or the serve bound an address anyone else can reach), so it is not handed turns]`
  if (placement.why === 'safe')
    return `[the ${noun} runs in this process and stops with it: this home's \`notre serve\` runs in --safe mode (core plugins only, no profile, project config or plugin files), so it is not handed turns; restart it without --safe to hand them over]`
  if (placement.why === 'settings')
    return `[the ${noun} runs in this process and stops with it: this home's \`notre serve\` would run it under other settings (${placement.differs}); run it from the serve's folder, or with the same settings, to hand it over]`
  return `[the ${noun} runs in this process and stops with it: no \`notre serve\` runs for this home; start one and the next ${noun} keeps running after this command]`
}

/** What Ctrl-C on a handed turn prints: the turn goes on, and the two ways to keep reading it. */
const detached = (url: string, threadId: string, runId: string | undefined): string =>
  `[detached: ${runId === undefined ? `thread ${threadId}` : `run ${runId}`} keeps running on notre serve at ${url}; follow it with \`notre chat ${threadId} --follow\` or open ${url}/?thread=${threadId}; \`notre threads interrupt ${threadId}\` stops it]`

/**
 * What Ctrl-C on a retried or resumed run the serve drives prints. Leaving drops the call that drives it there, and the
 * serve takes up a run whose drive let go without settling it (its lapse sweep), so the run goes on without this command.
 */
const detachedRun = (url: string, runId: string): string =>
  `[detached: run ${runId} stays with notre serve at ${url}, which carries it on; follow it with \`notre runs follow ${runId}\`; \`notre runs stop ${runId}\` stops it]`

/**
 * What `prepare` hands the boot: where the turn runs when the person named no server, and the serve to hand it to, if any. A
 * turn placed here is driven here even beside a live serve: leaving it would run it under the settings that kept it.
 */
const placed = (here: Placement, serve?: string): CliPreparation<Placement> =>
  serve === undefined ? { value: here, drivesRuns: true } : { value: here, handOff: { url: serve, value: { _tag: 'Served', url: serve } } }

/**
 * The decision itself: this home's live `notre serve` takes the turn when it answers, speaks for the owner, runs the
 * configured boot and would read the settings this folder boots with; otherwise (or with `--local`) the turn stays here.
 */
const decide = Effect.fn('placement decide')(function* (options: { readonly local: boolean }) {
  const here: Placement = { _tag: 'Here', why: options.local ? 'local' : 'alone' }
  if (options.local) return placed(here)
  const serve = yield* (yield* LiveServe).connection
  if (Option.isNone(serve)) return placed(here)
  // Only the owner's own credential is served every operation a turn calls; another token is held to `server.expose`,
  // which may not serve `agent.run`, so its turn stays here rather than fail where it used to work.
  if (serve.value.owner !== true) return placed({ _tag: 'Here', why: 'not-owner' })
  // A recovery boot loads core plugins only: the agent, tools and providers this folder's turn needs may be missing there.
  if (serve.value.safe === true) return placed({ _tag: 'Here', why: 'safe' })
  // The serve runs a turn under its own folder's `.notrecode/` and permission mode: a repository that asks before each
  // tool keeps its turn here rather than have the serve run its tools unasked.
  const differs = serve.value.differs === undefined ? "this CLI cannot tell the serve's settings" : yield* serve.value.differs

  if (differs !== undefined) return placed({ _tag: 'Here', why: 'settings', differs })
  return placed(here, serve.value.url)
})

/** The served placement a command's turn got, when its calls really go to that serve (not to a `--remote` one). */
const servedOf = (placement: Placement, remote: boolean): { readonly url: string } | undefined =>
  placement._tag === 'Served' && remote ? placement : undefined

export const placement = { line, detached, detachedRun, placed, decide, servedOf }
