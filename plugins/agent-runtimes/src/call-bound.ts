import { flow, Option, Schema } from 'effect'

/**
 * What a CLI's tool call says about its own duration, from its input: run in the background (Claude's
 * `run_in_background`), or bound by a `timeout` field (milliseconds) or a coreutils `timeout <duration>` in its command.
 * The hung-call watchdog never waits on the first and waits on the second until that bound passed: a child's
 * `timeout 3500 landq.sh wait …` is a wait, not a hang.
 */
const CallInput = Schema.Struct({
  command: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  timeout: Schema.optionalKey(Schema.Number),
  run_in_background: Schema.optionalKey(Schema.Boolean),
})
const decodeCallInput = Schema.decodeUnknownOption(CallInput)

const unitMillis = { '': 1_000, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
// `timeout [-k D] [-s SIG] [--flag]… DURATION cmd` at the start of the command or of a `&&`/`;`/`|` segment.
const coreutilsTimeout =
  /(?:^|&&|\|\||[;|]|-[a-z]*c\s+['"]?)\s*timeout\s+(?:(?:-k|--kill-after|-s|--signal)[= ]\S+\s+|--?[A-Za-z][\w-]*\s+)*(\d+(?:\.\d+)?)([smhd]?)\s/

const commandMillis = (command: string) =>
  Option.map(Option.fromNullishOr(coreutilsTimeout.exec(command)), match => {
    const unit = match[2] === 's' || match[2] === 'm' || match[2] === 'h' || match[2] === 'd' ? match[2] : ''
    return Math.round(Number(match[1]) * unitMillis[unit])
  })

const boundOf = (call: typeof CallInput.Type) => {
  if (call.run_in_background === true) return { background: true as const }
  const command = typeof call.command === 'string' || call.command === undefined ? call.command : call.command.join(' ')
  const bounds = [
    ...(call.timeout !== undefined && call.timeout > 0 ? [call.timeout] : []),
    ...(command === undefined ? [] : Option.toArray(commandMillis(command))),
  ]

  return bounds.length === 0 ? {} : { timeoutMillis: Math.max(...bounds) }
}

export const callBound = flow(decodeCallInput, Option.match({ onNone: () => ({}), onSome: boundOf }))
