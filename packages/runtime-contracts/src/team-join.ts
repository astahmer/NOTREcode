import { Effect, Schema } from 'effect'

/**
 * Joining a team with the invite link a teammate sent (multiplayer M39, D105; M55): the reading of the link and the
 * order of the calls, shared by the palette's "Join with a code" form (plugin-manager) and `notre join <link>`
 * (pairing). Both start from a home that may be solo with the team plugin off, and both turn on what the join needs,
 * the way Share does: sharing first (a team is a second person) with federation and the team plugin, then `team.join`,
 * then `team.pick`.
 *
 * Every call goes by operation id through `call`, so the page's client and the CLI's caller run the same steps and this
 * module imports no client: the team plugin's operations are neither plugin's to import, and the CLI loads this file
 * alone. It lives here rather than in either plugin so pairing need not depend on the plugin manager.
 */

/** What a teammate's link joins with: the owner's address and a single-use code, or the link alone (an open team). */
export type JoinTarget = { readonly url: string; readonly code: string } | { readonly link: string }

/** Whether `text` is a team invite link rather than a device pairing value: `notre join` takes both. */
const isLink = (text: string) => {
  const value = text.trim()
  return value.startsWith('notre://') && value.includes('/team/')
}

/**
 * Whether `text` is a team invite code on its own (`mt_` and 18 random bytes, `team.invite`), copied without its link.
 * The code names its team only in the owner's own store, and nothing in it says where that owner answers, so it cannot
 * be joined alone: trying it on every address this home knows would hand a single-use code to installations that are not
 * the owner. The join answers with what to paste instead.
 */
const isCode = (text: string) => /^mt_[\w-]+$/u.test(text.trim())

/** What to paste instead of a bare code: the palette's form and `notre join` say the same sentence. */
const bareCodeHint =
  'That is the invite code alone, and it does not say where the team’s owner answers: paste the whole invite link your teammate sent, from `notre://` to `#code=…`.'

/**
 * The invite link a teammate sends (`notre://<owner>/team/<id>?at=<url>#code=<code>`) read into `team.join`'s input. A
 * link without a code is still a link: an open team takes it alone, and an invite-only owner answers with what to ask
 * for. A bare code, or anything else, gets the sentence that says what to paste.
 */
const targetOf = (text: string): JoinTarget | { readonly hint: string } => {
  const value = text.trim()
  if (isCode(value)) return { hint: bareCodeHint }
  if (!isLink(value)) return { hint: 'Paste the whole invite link your teammate sent: it starts with `notre://` and names a team.' }
  const hash = value.indexOf('#')
  const body = hash === -1 ? value : value.slice(0, hash)
  const query = body.indexOf('?')
  const named = new URLSearchParams(query === -1 ? '' : body.slice(query + 1))
  const url = named.get('at') ?? ''
  if (url === '') return { hint: 'That link carries no address: paste the whole line, which has `?at=<the owner’s url>` in it.' }
  const code = (hash === -1 ? null : new URLSearchParams(value.slice(hash + 1)).get('code')) ?? named.get('code') ?? ''
  return code === '' ? { link: body } : { url, code }
}

/** The part of `sharing.status`'s answer the join reads: whether a second person may sign in yet. */
const Sharing = Schema.Struct({ on: Schema.Boolean })

/** The part of `team.join`'s answer the join reads: the team it landed in. */
const Joined = Schema.Struct({ roster: Schema.Struct({ team: Schema.String, name: Schema.String }) })

/** One call by operation id with a JSON input, answering the encoded output: the page's `invokeById`, the CLI's `invokeEncoded`. */
type JoinCall<E> = (operation: string, input: Schema.Json) => Effect.Effect<unknown, E>

/**
 * The part of `sharing.start`'s answer the join reads: `joined` is there when the server switched federation and the
 * team plugin on for the join (M61); a server older than that ignores `join` and leaves it out.
 */
const Started = Schema.Struct({ joined: Schema.optionalKey(Schema.Array(Schema.String)) })

/**
 * The whole join, in the order a solo home needs it. `served` says whether this installation already serves
 * `team.join`, so a home that has the team plugin writes no config. Otherwise one `sharing.start` with `join` turns on
 * sharing, federation and the team plugin together, recorded as the join's switches so "back to solo" turns them off
 * again (M61, D148), where `plugins.enable` would have written them as the person's own. A server older than that
 * answers without `joined`; then federation is switched on first, since the team plugin requires it and
 * `plugins.enable` refuses it while federation is off. The pick is a convenience: a refused one leaves the person in
 * the team, which is what they asked for.
 */
const joinBy = Effect.fn('team join by invite')(function* <E>(call: JoinCall<E>, target: JoinTarget, served: boolean) {
  const status = yield* Effect.flatMap(call('sharing.status', {}), Schema.decodeUnknownEffect(Sharing))
  if (!served) {
    const started = yield* Effect.flatMap(call('sharing.start', { join: true }), Schema.decodeUnknownEffect(Started))
    if (started.joined === undefined) {
      yield* call('plugins.enable', { id: 'federation' })
      yield* call('plugins.enable', { id: 'team' })
    }
  } else if (!status.on) yield* call('sharing.start', {})
  const joined = yield* Effect.flatMap(call('team.join', target), Schema.decodeUnknownEffect(Joined))
  yield* call('team.pick', { team: joined.roster.team }).pipe(Effect.ignore)

  return { team: joined.roster.team, name: joined.roster.name, started: !status.on, enabled: !served }
})

/** A teammate's invite link, read and joined: what the palette's Join form and `notre join <link>` both run. */
export class TeamJoin {
  static readonly isLink = isLink
  static readonly isCode = isCode
  static readonly bareCodeHint = bareCodeHint
  static readonly targetOf = targetOf
  static readonly joinBy = joinBy
}
