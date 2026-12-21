import { Caller, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { bareCodeHint, isTeamCode, isTeamLink, joinTargetOf, joinTeamBy } from '@notrecode/plugin-manager/join-flow'
import { Effect, Ref, Schema } from 'effect'
import { PairingCodes, pairingAccept, pairingMethods } from '../contracts.ts'

/** The pairing method a joined value names: a one-time link is opened, a door code is pasted. */
const methodOf = (value: string): 'link' | 'code' => (value.trim().startsWith('notre-door-1:') ? 'code' : 'link')

/** The part of `runtime.info`'s answer the team join reads: which built-ins this installation runs. */
const Running = Schema.Struct({ plugins: Schema.Struct({ builtin: Schema.Array(Schema.String) }) })

/**
 * `notre join <invite link>` (multiplayer M55): a teammate's `notre://…/team/…` link joins their team, the same steps
 * the palette's "Join with a code" takes (`@notrecode/plugin-manager/join-flow`). The team plugin need not be on: like
 * Share, the join turns on sharing, federation and the team plugin first, and an installation that already runs the team
 * plugin writes nothing. Every call goes by id, since this plugin imports neither the team plugin nor the manager's
 * contracts; `runtime.info` says whether the team plugin already runs. Asking it also keeps the command's boot whole (a
 * narrowed boot would answer a different list), so the team plugin `plugins.enable` loads live serves `team.join` here:
 * the row lists no `team.*` id, since the CLI registers no team contract to check one against.
 */
const joinTeamLink = Effect.fn('pairing join team')(function* (value: string) {
  const caller = yield* Caller
  const out = yield* Output
  const target = joinTargetOf(value)
  if ('hint' in target) return yield* failure('that invite link cannot be joined', target.hint, 'invalid_value')
  const running = yield* Effect.flatMap(caller.invokeEncoded('runtime.info', {}), Schema.decodeUnknownEffect(Running))
  const joined = yield* joinTeamBy(caller.invokeEncoded, target, running.plugins.builtin.includes('team'))
  yield* render(
    joined,
    Effect.gen(function* () {
      yield* out.line(`${joined.team}\t${joined.name}`)
      yield* out.status(
        [
          `Joined ${joined.name}.`,
          joined.started ? 'Sharing is on.' : '',
          joined.enabled ? 'Federation and the Team plugin are on.' : '',
          '`notre team list` shows it.',
        ]
          .filter(part => part !== '')
          .join(' '),
      )
    }),
  )
})

/**
 * `notre join` is the only command that makes this installation a device of someone else's, so it never reaches a server
 * (its manifest row declares `remote.localOnly`): the machine that joins is the one that keys itself.
 *
 * `notre join <code|link>`: the other side of a pairing. It hands the value to the pairing method that owns it — the
 * relay's `link` (a one-time link, its secret in the fragment) or `code` (a reusable door, no secret, the owner decides)
 * — and prints who joined, never the token the joiner received.
 *
 * The match code is printed the moment the handshake fixes it (`PairingCodes`), before the owner decides: the whole check
 * is that both people read the same code, so showing it after the answer would compare nothing.
 */
const join = Effect.fn('pairing join')(function* (options: { readonly value: string; readonly name: string; readonly method?: 'link' | 'code' | undefined }) {
  if (options.method === undefined && isTeamLink(options.value)) return yield* joinTeamLink(options.value)
  // A team invite code copied without its link (`mt_…`) is neither a pairing value nor joinable alone: say what to paste
  // before the relay answers that it is not a pairing link.
  if (options.method === undefined && isTeamCode(options.value)) return yield* failure('an invite code alone cannot be joined', bareCodeHint, 'invalid_value')
  const caller = yield* Caller
  const out = yield* Output
  // Joining runs the pairing methods the relay plugin contributes: an installation with the relay off says so instead
  // of answering "unknown operation".
  yield* caller.invoke(pairingMethods, {}).pipe(
    Effect.asVoid,
    Effect.catchIf(
      error => error.code === 'not_found',
      () =>
        failure(
          'the relay is not enabled in this installation',
          'Joining runs the pairing methods the relay plugin contributes, so enable it first: `notre plugins enable relay`. It needs no relay.url of its own.',
        ),
    ),
  )
  const method = options.method ?? methodOf(options.value)
  /** The code the handshake fixed, once the method reported it: never known when the caller cannot be told early. */
  const shown = yield* Ref.make<string | undefined>(undefined)
  const accepted = yield* caller.invoke(pairingAccept, { method, value: options.value.trim(), name: options.name }).pipe(
    Effect.provideService(PairingCodes, {
      show: sas =>
        Effect.andThen(
          Ref.set(shown, sas),
          out.status(
            `match code ${sas}: read it to the other person. They compare it with their screen and only then let this installation in, so a code that differs means someone is between the two machines.`,
          ),
        ),
    }),
  )
  const early = yield* Ref.get(shown)
  yield* render(
    accepted,
    Effect.gen(function* () {
      yield* out.line(`${accepted.installation}\tdevice ${accepted.deviceId}\tvia ${accepted.path.kind}`)
      yield* out.status(
        early === undefined
          ? `Joined ${accepted.installation} with the \`${method}\` method. Compare code ${accepted.sas} with that machine's screen: it compares before it lets this installation in, and every call it makes stays visible there. The token this installation received is not printed or stored; \`notre assist\` (lane A) is what reuses it later.`
          : `Joined ${accepted.installation} with the \`${method}\` method on match code ${early}, which its screen showed before it answered. The token this installation received is not printed or stored; \`notre assist\` (lane A) is what reuses it later.`,
      )
    }),
  )
})

export const joinCommand = defineCliCommand({
  args: Schema.Struct({
    value: Schema.String.annotate({
      description:
        'The `notre-door-1:` code the other machine printed (`notre get-help --method code`), the whole pairing link `notre pair` printed, or a teammate’s `notre://…/team/…` invite link.',
    }),
  }),
  flags: Schema.Struct({
    name: Schema.optionalKey(
      Schema.String.annotate({ description: 'What the other machine shows next to your code, so its owner knows who is asking. Default helper.' }),
    ),
    method: Schema.optionalKey(
      Schema.Literals(['link', 'code']).annotate({
        description: 'Which pairing method to use. Omitted: read from the value (a `notre-door-1:` code is `code`, anything else `link`).',
      }),
    ),
  }),
  run: ({ args, flags }) => join({ value: args.value, name: flags.name ?? 'helper', method: flags.method }),
})
