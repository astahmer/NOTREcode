/* oxlint-disable antislop/no-export-bag -- the cut and its hook answer are one family: `cutOutput`, `outputCapAnswer`, `launchOutputCap` and the draw are what the hook, the turn and the tests read, and folding them into a class would only add a level of nesting. */
import { Effect, Option, Random, Schema } from 'effect'

/**
 * The cut of a Bash result longer than `agent-runtimes.claudeOutputCap`: the start and the end are kept, the middle is
 * replaced by one marker line that names the saved full text. Lengths are counted in UTF-16 code units, and a cut never
 * splits a surrogate pair.
 */

/** What a cut left: the text the model reads, the characters and the lines (1-based, inclusive) that were left out. */
export interface OutputCut {
  readonly text: string
  readonly characters: number
  readonly lines: readonly [number, number]
}

/** The start keeps three eighths of the cap, the end five eighths. */
const headShare = 3 / 8
const tailShare = 5 / 8

/** The start of the cut point: the last line end inside the first `budget` units, else the budget itself (never half a pair). */
const headEndAt = (text: string, budget: number): number => {
  const newline = text.lastIndexOf('\n', budget - 1)
  let end = newline >= 0 ? newline + 1 : budget
  if (newline < 0 && end > 0 && isHigh(text.charCodeAt(end - 1))) end -= 1
  return end
}

/** The start of the tail: the first line start inside the last `budget` units, else the budget itself (never half a pair). */
const tailStartAt = (text: string, budget: number): number => {
  const from = text.length - budget
  const newline = text.indexOf('\n', from)
  let start = newline >= 0 && newline < text.length - 1 ? newline + 1 : from
  if (newline < 0 && start < text.length && isLow(text.charCodeAt(start))) start += 1
  return start
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff

const countNewlines = (text: string, end: number) => {
  let count = 0
  for (let index = text.indexOf('\n'); index >= 0 && index < end; index = text.indexOf('\n', index + 1)) count += 1
  return count
}

/** The marker line, as the model reads it: the true count, the lines, the saved full text, and how to search or read it. */
const cutMarker = (characters: number, lines: readonly [number, number], fullPath: string) =>
  `[CUT: ${characters} characters (lines ${lines[0]}-${lines[1]}) left out here. Start and end are shown. Full text: ${fullPath}. Do not read the whole file. Search it: grep -n "<word>" ${fullPath}, or read up to 80 lines: sed -n '${lines[0]},${lines[0] + 79}p' ${fullPath}]`

/** `undefined` when the text fits the cap; else what the model reads in its place. */
export const cutOutput = (text: string, cap: number, fullPath: string): OutputCut | undefined => {
  if (text.length <= cap) return undefined
  const headEnd = headEndAt(text, Math.floor(cap * headShare))
  const tailStart = tailStartAt(text, Math.floor(cap * tailShare))
  if (tailStart <= headEnd) return undefined
  const characters = tailStart - headEnd
  const first = countNewlines(text, headEnd) + 1
  const last = countNewlines(text, tailStart) + (tailStart === 0 || text[tailStart - 1] === '\n' ? 0 : 1)
  const lines: readonly [number, number] = [first, Math.max(first, last)]
  const head = text.slice(0, headEnd)
  const tail = text.slice(tailStart)
  const marker = cutMarker(characters, lines, fullPath)
  return { text: `${head}${head.endsWith('\n') || head === '' ? '' : '\n'}${marker}\n${tail}`, characters, lines }
}

/** What the hook reads of a Bash result: its `tool_response` whole (every field is given back), and the command, which may read a saved full text. */
const bashPayload = Schema.Struct({
  hook_event_name: Schema.optionalKey(Schema.String),
  tool_input: Schema.optionalKey(Schema.Struct({ command: Schema.optionalKey(Schema.String) })),
  tool_response: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

/** The CLI's own note that it saved a long result to a file: such a result is left as the CLI wrote it. */
const savedByCli = (stdout: string) => stdout.includes('<persisted-output>') || stdout.includes('Full output saved to')

/**
 * The hook's answer for one payload: `undefined` (print nothing) when the result fits, is a picture, or is a command that
 * reads the folder of full texts; else the same `tool_response` with only `stdout` replaced by the cut. `save` writes the
 * full text before the answer is given and yields its path; when it fails, the answer is nothing and the original stands.
 */
export const outputCapAnswer = Effect.fn('agent-runtimes output-cap answer')(function* (
  payload: string,
  input: { readonly cap: number; readonly folder: string },
  save: (text: string) => Effect.Effect<string, unknown>,
) {
  const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(bashPayload))(payload).pipe(Effect.option)

  if (Option.isNone(parsed)) return undefined
  const response = parsed.value.tool_response
  const stdout = response?.stdout
  // A failed command is never cut: the CLI sends it as a failure, not as a result, and an interrupted one is left whole.
  const failed = parsed.value.hook_event_name === 'PostToolUseFailure' || response?.interrupted === true
  if (failed || response === undefined || typeof stdout !== 'string' || response.isImage === true || savedByCli(stdout)) return undefined
  if (stdout.length <= input.cap || parsed.value.tool_input?.command?.includes(input.folder) === true) return undefined

  const path = yield* save(stdout).pipe(Effect.option)

  if (Option.isNone(path)) return undefined
  const cut = cutOutput(stdout, input.cap, path.value)
  if (cut === undefined) return undefined
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...response, stdout: cut.text } } }
})

/**
 * The cap a launch runs with, by precedence: the thread's own value (0 included); else, while the trial runs (`trial`), the
 * cap the session kept in its marker or the one drawn for a session this launch opens; else the installation's; 0 (off)
 * when none. A kept or drawn value does not outlive the trial: once it is removed or has stopped, sessions take the
 * installation's value. The caller passes `stored` only for the session it resumes and `drawn` only when it opens one.
 */
export const launchOutputCap = (input: {
  readonly thread?: number | undefined
  readonly trial: boolean
  readonly stored?: number | undefined
  readonly drawn?: number | undefined
  readonly installation?: number | undefined
}) => input.thread ?? (input.trial ? (input.stored ?? input.drawn) : undefined) ?? input.installation ?? 0

/** The cap for a session about to open: one of the trial's caps, each as likely (`claudeOutputCapTrial`), or none without a trial. */
const drawCap = (trial: readonly [number, ...number[]] | undefined) => (trial === undefined ? Effect.succeed(undefined) : Random.choice(trial))

export const OutputCapTrials = { draw: drawCap }
