/* oxlint-disable antislop/no-export-bag -- Run in terminal's one typing seam: `terminalName` names the shell, `inputPieces` cuts the keys and `textFor` composes what is typed from the caller's folder, and the test drives those three steps as they run; a class would only nest them. */
import type { InvokeError } from '@notrecode/kernel/errors'
import { invoke } from '@notrecode/kernel/kernel-service'
import { type Process, processesList, processesLogs } from '@notrecode/processes/contracts'
import { Clock, Deferred, Duration, Effect, Exit, FileSystem, Path, Scope, Semaphore } from 'effect'
import { type TerminalError, type TerminalRunInput, TerminalRefused, terminalInput, terminalOpen } from './contracts.ts'
import type { ShellReader } from './shell-reader.ts'

/** A terminal's process name, which `notre processes list` reads as whose it is: the thread (or `here`) and a short id. */
export const terminalName = (thread: string | undefined, key: string) => `terminal:${thread ?? 'here'}:${key}`

/** The size a shell gets until a panel shows it and sets its own. */
const initialSize = { cols: 80, rows: 24 }

const ctrlC = '\u0003'

/** What a new terminal shows instead of running code when its shell never showed a prompt that can be read. */
const notSentNotice =
  '\r\nNo command was sent: this terminal did not show a shell prompt in time.\r\nOnce you see a prompt, press Run in terminal again, or paste the command here.\r\n'

/** How long a shell's echo may take to settle after the code is typed. */
const echoSettleMs = 1_000

/** A fish that prints nothing for Ctrl+C is at its prompt once this long passed with no output. */
const quietAfterCtrlCMs = 300

/** The most one `terminal.input` takes. */
const inputLimit = 65_536

/** Code as a keyboard types it: each line ended by Enter (`\r`), the last one too. */
const typedLines = (text: string) => `${text.replaceAll(/\r?\n/gu, '\r')}\r`

/** Cuts data into pieces `terminal.input` takes, in order, never between a surrogate pair. */
export const inputPieces = (data: string): ReadonlyArray<string> => {
  const pieces: Array<string> = []
  for (let from = 0; from < data.length;) {
    let to = Math.min(from + inputLimit, data.length)
    const last = data.charCodeAt(to - 1)
    if (to < data.length && last >= 0xd800 && last <= 0xdbff) to -= 1
    pieces.push(data.slice(from, to))
    from = to
  }
  return pieces
}

/** A folder as one shell word, whatever it holds. */
const quoted = (folder: string) => `'${folder.replaceAll("'", `'\\''`)}'`

const pollEvery = Duration.millis(50)
// How long the person's Enter waits at most for the shell to say whether it reads a command line.
const enterCheckLimit = Duration.millis(250)

/** A fresh shell's wait polls its log this often, starts its prompt check after this much quiet, types after this much. */
const freshPollMs = 15
const checkQuietMs = 20
const typeQuietMs = 50
const checkGapMs = 50

/** What a fresh terminal's wait reads: its log size, its panel's last resize and whether its shell reads keys now. */
export interface FreshPromptWorld {
  readonly printed: Effect.Effect<number>
  /** When the panel last resized this terminal, in Clock time; `undefined` before one that counts. */
  readonly resizedAt: Effect.Effect<number | undefined>
  readonly atPrompt: Effect.Effect<boolean>
}

export interface FreshPromptWait {
  readonly sized: boolean
  readonly newShellMs: number
  readonly sizedWaitMs: number
}

/**
 * Waits for a fresh shell's prompt in one wait: the log is polled every 15 ms, and the code may be typed once the shell
 * printed something, 50 ms passed since the later of its last output and the panel's resize, its width is set or
 * `sizedWaitMs` passed since the prompt was first seen, and a prompt check started after that output and resize said yes
 * with nothing printed since. A check starts after 20 ms of quiet, never sooner than 50 ms after the last one ended. At
 * `newShellMs` one final check answers, as the old wait did.
 */
export const waitForFreshPrompt = Effect.fn('terminal prompt wait')(function* (world: FreshPromptWorld, options: FreshPromptWait) {
  const startedAt = yield* Clock.currentTimeMillis
  const deadline = startedAt + options.newShellMs
  let lastSize = -1
  let printedAt = Number.NEGATIVE_INFINITY
  let sawOutput = false
  let resizeAt = Number.NEGATIVE_INFINITY
  let yesStartedAt: number | undefined
  let promptSeenAt: number | undefined
  let nextCheckAt = Number.NEGATIVE_INFINITY

  const anchor = () => Math.max(printedAt, resizeAt)
  const validYes = () => yesStartedAt !== undefined && yesStartedAt > printedAt && yesStartedAt > resizeAt

  for (;;) {
    const now = yield* Clock.currentTimeMillis
    if (now >= deadline) return yield* world.atPrompt.pipe(Effect.orElseSucceed(() => false))
    const size = yield* world.printed
    if (size !== lastSize) {
      lastSize = size
      if (size > 0) {
        sawOutput = true
        printedAt = now
      }
    }
    const resized = yield* world.resizedAt
    if (resized !== undefined && resized > resizeAt) resizeAt = resized
    const sizedReady = !options.sized || resizeAt > Number.NEGATIVE_INFINITY || (promptSeenAt !== undefined && now - promptSeenAt >= options.sizedWaitMs)
    const quiet = now - anchor()
    if (sawOutput && validYes() && quiet >= typeQuietMs && sizedReady) return true

    if (sawOutput && !validYes() && now >= nextCheckAt && quiet >= checkQuietMs) {
      const answer = yield* world.atPrompt.pipe(Effect.orElseSucceed(() => false))
      const checkEndedAt = yield* Clock.currentTimeMillis
      const sizeAfter = yield* world.printed
      if (sizeAfter !== lastSize) {
        lastSize = sizeAfter
        if (sizeAfter > 0) {
          sawOutput = true
          printedAt = checkEndedAt
        }
      }
      const resizedAfter = yield* world.resizedAt
      if (resizedAfter !== undefined && resizedAfter > resizeAt) resizeAt = resizedAfter
      nextCheckAt = checkEndedAt + checkGapMs
      if (answer && sizeAfter === size && now > printedAt && now > resizeAt) {
        yesStartedAt = now
        if (promptSeenAt === undefined) promptSeenAt = checkEndedAt
      }
      continue
    }

    const after = yield* Clock.currentTimeMillis
    const wake: Array<number> = [deadline, after + freshPollMs]
    if (sawOutput) {
      const quietNow = after - anchor()
      if (!validYes()) {
        if (quietNow < checkQuietMs) wake.push(anchor() + checkQuietMs)
        const earliestCheck = Math.max(nextCheckAt, anchor() + checkQuietMs)
        if (earliestCheck > after) wake.push(earliestCheck)
      } else if (quietNow < typeQuietMs) {
        wake.push(anchor() + typeQuietMs)
      }
      if (validYes() && options.sized && resizeAt === Number.NEGATIVE_INFINITY && promptSeenAt !== undefined) {
        const sizedAt = promptSeenAt + options.sizedWaitMs
        if (sizedAt > after) wake.push(sizedAt)
      }
    }
    const next = Math.min(...wake.filter(at => at > after))
    yield* Effect.sleep(Duration.millis(Math.max(1, next - after)))
  }
})

/**
 * The code as the shell receives it: from `folder`, when the caller resolved one, so a terminal someone moved to another
 * folder still runs the code where it belongs. The `cd` stands on its own line: joined to the first line with `&&`, a
 * background command would take the whole list with it (`cd '<w>' && pnpm dev &` leaves bash in the folder it was in, and
 * every later line runs there) and `||` would read the `cd`'s failure as its turn. The folder is checked before anything
 * is typed (`fs.stat` here), so the `&&` protected little, and never the lines after the first.
 */
export const textFor = (folder: string | undefined, input: { readonly text: string; readonly folder?: string | undefined }, fresh: boolean) =>
  // A new terminal already starts in the folder the caller asked for, so it takes the code alone.
  folder === undefined || (fresh && input.folder === '') ? input.text : `cd ${quoted(folder)}\n${input.text}`

type RunAnswer = {
  readonly key: string
  readonly name: string
  readonly thread: string | null
  readonly cwd: string
  readonly status: Process['status']
  readonly pid: number | null
  readonly startedAt: number
}

type RunFailure = TerminalError | InvokeError

interface RunEntry {
  readonly identity: string
  readonly answer: Deferred.Deferred<RunAnswer, RunFailure>
  /** The terminal this run went to, once known. */
  terminal: { readonly name: string; readonly pid: number | null } | null
}

interface RunContext {
  readonly identity: string
  readonly entry: RunEntry
}

type WaitingUntil = 'prompt' | 'interrupt'

/**
 * Run in terminal's server half (`terminal.run`): the server that types also picks the terminal, so the code never sits in
 * a panel's saved params, where a reload could run it again, and nothing changes between the check and the keys.
 *
 * An open terminal takes the code only while its shell reads a command line. Ctrl+C goes first, as VS Code sends it: it
 * drops a half-typed line and leaves a continuation prompt (`dquote>`), which would otherwise swallow the code. Keys sent
 * along with Ctrl+C can be lost, so the code waits until the new prompt is up; if a reused terminal never comes back, its
 * code is not typed there and the next open one idle takes it instead.
 *
 * The same code pressed again in the same thread and folder while its run is still going joins that run: it answers the
 * same terminal and types nothing, opening nothing. A press without `open` always opens a new terminal on purpose.
 */
export const makeRunInTerminal = Effect.fn('terminal run setup')(function* (options: {
  readonly shells: ShellReader
  /** The thread's workspace, as `terminal.open` starts a shell in it. */
  readonly workspaceOf: (thread: string) => Effect.Effect<string, never, Effect.Services<ReturnType<typeof invoke>>>
  readonly startupMs: number
  /** How long Run in terminal waits for the first prompt of a terminal it opened; the tab says so meanwhile. */
  readonly newShellMs: number
  /** How long a new terminal named by the caller waits for its panel to resize it before typing. */
  readonly sizedWaitMs: number
  /** Ends the long waits of the follows of a terminal, so a change of what it waits for shows at once. */
  readonly wake: (name: string) => Effect.Effect<void>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scope = yield* Scope.Scope
  // One pick at a time per thread, and a terminal whose code is still on its way is taken: two presses never share a prompt.
  const locks = new Map<string, Semaphore.Semaphore>()
  const lockFor = (thread: string) => {
    const lock = locks.get(thread) ?? Semaphore.makeUnsafe(1)
    locks.set(thread, lock)
    return lock
  }
  const taken = new Set<string>()
  // The last resize of each terminal by Clock time: a late one does not count for a newer shell of the same name.
  const sized = new Map<string, number>()
  // What Run in terminal waits for in each terminal now, sent by `terminal.follow`.
  const waiting = new Map<string, WaitingUntil>()
  // The runs still going, by thread, folder and code: a second press of the same code joins the first.
  const runs = new Map<string, RunEntry>()
  // The newest run entry that went to each terminal, so a follow can forget it once the shell is back at its prompt.
  const wentTo = new Map<string, RunEntry>()
  // The terminals Run in terminal types into right now: keys that reach `terminal.input` meanwhile are its own.
  const typing = new Set<string>()
  // One lock per terminal for `terminal.input`, see `inputLock`.
  const inputLocks = new Map<string, Semaphore.Semaphore>()

  /** Run in terminal's own keys, told apart from the person's while they go out. */
  const ownKeys = (name: string, data: string) =>
    Effect.suspend(() => {
      typing.add(name)
      return invoke(terminalInput, { name, data })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          typing.delete(name)
        }),
      ),
    )

  const setWaiting = (name: string, until: WaitingUntil | null) =>
    Effect.suspend(() => {
      const before = waiting.get(name) ?? null
      if (until === null) waiting.delete(name)
      else waiting.set(name, until)
      return before === until ? Effect.void : options.wake(name)
    })

  const forgetEntryNow = (entry: RunEntry) => {
    if (runs.get(entry.identity) === entry) runs.delete(entry.identity)
    if (entry.terminal !== null && wentTo.get(entry.terminal.name) === entry) wentTo.delete(entry.terminal.name)
  }

  const forgetEntry = (entry: RunEntry) => Effect.sync(() => forgetEntryNow(entry))

  const forget = (context: RunContext) => forgetEntry(context.entry)

  /** Marks the terminal a run went to, forgetting any older entry that went there. */
  const recordTerminal = (entry: RunEntry, shell: Process) =>
    Effect.sync(() => {
      const previous = wentTo.get(shell.name)
      if (previous !== undefined && previous !== entry) forgetEntryNow(previous)
      if (entry.terminal !== null && entry.terminal.name !== shell.name && wentTo.get(entry.terminal.name) === entry) {
        wentTo.delete(entry.terminal.name)
      }
      entry.terminal = { name: shell.name, pid: shell.pid }
      wentTo.set(shell.name, entry)
    })

  /** Forgets a run that went to `name` once its shell is back at its prompt, only when one went there. */
  const settled = (name: string) =>
    Effect.suspend(() => {
      const entry = wentTo.get(name)
      if (entry === undefined || entry.terminal === null || taken.has(name)) return Effect.void
      return Effect.flatMap(options.shells.atPrompt(entry.terminal.pid), atPrompt => (atPrompt ? forgetEntry(entry) : Effect.void))
    })

  const release = (shell: Process) =>
    Effect.sync(() => {
      taken.delete(shell.name)
    })

  const printed = (shell: Process) => Effect.map(fs.stat(shell.log), info => Number(info.size)).pipe(Effect.orElseSucceed(() => 0))

  /**
   * Waits until the shell printed something after `from`, then nothing for a moment, with `when` true; at most `forMs`.
   * True when that happened, false when time ran out. A fish that prints nothing after Ctrl+C is also accepted at its
   * prompt once `emptyMs` passed with no output.
   */
  const untilQuiet = Effect.fn('terminal quiet wait')(function* (
    shell: Process,
    wait: { from: number; when: Effect.Effect<boolean>; forMs: number; emptyMs?: number },
  ) {
    const startedAt = yield* Clock.currentTimeMillis
    const until = startedAt + wait.forMs
    let last = -1
    while ((yield* Clock.currentTimeMillis) < until) {
      const size = yield* printed(shell)
      if (size === last) {
        const waited = size > wait.from || (wait.emptyMs !== undefined && size === wait.from && (yield* Clock.currentTimeMillis) - startedAt >= wait.emptyMs)
        if (waited && (yield* wait.when)) return true
      } else last = size
      yield* Effect.sleep(pollEvery)
    }

    return yield* wait.when
  })

  /**
   * Frees a terminal after its code is typed: as soon as its output is quiet; if it is still printing after `echoSettleMs`,
   * once the shell no longer reads a command line (a running command or its own loop), or else at `startupMs` so a job that
   * prints without a pause cannot keep it taken for ever.
   */
  const settle = Effect.fn('terminal run settle')(function* (shell: Process, from: number) {
    const settleBy = (yield* Clock.currentTimeMillis) + echoSettleMs
    const until = settleBy + options.startupMs
    let last = -1
    for (;;) {
      const now = yield* Clock.currentTimeMillis
      const size = yield* printed(shell)
      if (size === last && size > from) return
      last = size
      if (now >= settleBy && (now >= until || !(yield* options.shells.atPrompt(shell.pid)))) return
      yield* Effect.sleep(pollEvery)
    }
  })

  const type = Effect.fn('terminal run type')(function* (
    shell: Process,
    input: {
      readonly text: string
      readonly fresh: boolean
      readonly sized: boolean
      readonly forgetAtPrompt: Effect.Effect<void>
      readonly forgetUnsent: Effect.Effect<void>
    },
  ) {
    return yield* Effect.gen(function* () {
      const from = input.fresh ? 0 : yield* printed(shell)
      const fish = !input.fresh && (yield* options.shells.foreground(shell.pid))?.shell === 'fish'
      if (!input.fresh) {
        yield* setWaiting(shell.name, 'interrupt')
        yield* ownKeys(shell.name, ctrlC)
      }
      // A fresh shell waits in one pass for its prompt, width and quiet; a reused one comes back after Ctrl+C with new
      // output, except fish that prints nothing for Ctrl+C.
      const ready = input.fresh
        ? yield* waitForFreshPrompt(
            {
              printed: printed(shell),
              resizedAt: Effect.sync(() => {
                const at = sized.get(shell.name)
                return at !== undefined && at >= shell.startedAt ? at : undefined
              }),
              atPrompt: options.shells.atPrompt(shell.pid, { fresh: true }),
            },
            { sized: input.sized, newShellMs: options.newShellMs, sizedWaitMs: options.sizedWaitMs },
          )
        : yield* untilQuiet(shell, {
            from,
            when: options.shells.atPrompt(shell.pid, { fresh: false }),
            forMs: options.startupMs,
            ...(fish ? { emptyMs: quietAfterCtrlCMs } : {}),
          })
      if (!ready || (!input.fresh && !fish && (yield* printed(shell)) <= from)) {
        yield* setWaiting(shell.name, null)
        // The panel follows this append-only output log. Never send the notice to the process reading stdin.
        if (input.fresh) {
          yield* fs
            .writeFileString(shell.log, notSentNotice, { flag: 'a' })
            .pipe(Effect.catch(error => Effect.logWarning(`Run in terminal sent nothing to ${shell.name} and could not say so there`, error)))
          yield* input.forgetUnsent
        }
        yield* release(shell)
        return false
      }
      yield* setWaiting(shell.name, null)
      const before = yield* printed(shell)
      for (const piece of inputPieces(typedLines(input.text))) {
        yield* ownKeys(shell.name, piece)
      }
      // The shell has read Enter once its echo settles: from then on it says itself whether it is busy.
      yield* settle(shell, before).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (yield* options.shells.atPrompt(shell.pid)) yield* input.forgetAtPrompt
          }),
        ),
        Effect.ensuring(release(shell)),
        Effect.forkIn(scope),
      )

      return true
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          yield* setWaiting(shell.name, null)
          yield* release(shell)
        }),
      ),
      Effect.uninterruptible,
    )
  })

  const pick = Effect.fn('terminal run pick')(function* (input: TerminalRunInput, tried: ReadonlySet<string>) {
    const startedAt = yield* Clock.currentTimeMillis
    const deadline = startedAt + options.startupMs + echoSettleMs
    const shells = yield* invoke(processesList, { thread: input.thread })
    // Busy and not starting: asking again every round would start `ps` and `stty` for nothing.
    const busy = new Set<string>()
    for (;;) {
      let soon = false
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first free terminal in order wins
      for (const key of input.open ?? []) {
        if (tried.has(key) || busy.has(key)) continue
        const shell = shells.find(each => each.terminal && each.status === 'running' && each.name === terminalName(input.thread, key))
        if (shell === undefined) continue
        if (taken.has(shell.name)) {
          soon = true
          if ((yield* Clock.currentTimeMillis) >= deadline) continue
          break
        }
        const starting = (yield* Clock.currentTimeMillis) - shell.startedAt < options.startupMs
        if (starting && ((yield* options.shells.foreground(shell.pid))?.commands ?? []).length > 0) {
          busy.add(key)
          continue
        }
        if (yield* options.shells.atPrompt(shell.pid)) {
          taken.add(shell.name)
          return { key, shell }
        }
        if (starting) soon = true
        else busy.add(key)
      }
      if (!soon || (yield* Clock.currentTimeMillis) >= deadline) return undefined
      yield* Effect.sleep(pollEvery)
    }
  })

  const answer = (key: string, shell: Process): RunAnswer => ({
    key,
    name: shell.name,
    thread: shell.thread,
    cwd: shell.cwd,
    status: shell.status,
    pid: shell.pid,
    startedAt: shell.startedAt,
  })

  /** Opens a new terminal, starts typing in its background, logs a failure and answers it. */
  const openNew = Effect.fn('terminal run new')(function* (context: RunContext, input: TerminalRunInput, folder: string | undefined) {
    const at = yield* Clock.currentTimeMillis
    const key = input.key ?? `run-${at.toString(36)}`
    const opened = yield* invoke(terminalOpen, { thread: input.thread, key, size: initialSize })
    const { process: shell } = yield* invoke(processesLogs, { name: opened.name, tail: 1 })
    taken.add(shell.name)
    yield* recordTerminal(context.entry, shell)
    yield* setWaiting(shell.name, 'prompt')
    // A new terminal is shown while its shell starts; its screen says if the shell died meanwhile.
    yield* type(shell, {
      text: textFor(folder, input, true),
      fresh: true,
      sized: input.key !== undefined,
      forgetAtPrompt: forget(context),
      forgetUnsent: forget(context),
    }).pipe(
      Effect.catchCause(cause => Effect.logWarning(`Run in terminal could not type into ${shell.name}`, cause)),
      Effect.forkIn(scope),
    )

    return answer(key, shell)
  })

  const runOnce = Effect.fn('terminal run once')(function* (context: RunContext, input: TerminalRunInput) {
    // An open terminal may have moved to any folder, so a script goes to its own by full path. An absolute folder stays
    // as it is; a missing one fails before any terminal is picked or typed into.
    const folder = input.folder === undefined ? undefined : path.resolve(yield* options.workspaceOf(input.thread), input.folder)
    if (folder !== undefined) {
      const info = yield* fs.stat(folder).pipe(Effect.orElseSucceed(() => undefined))
      if (info === undefined || info.type !== 'Directory') {
        return yield* new TerminalRefused({
          message: `Cannot run in ${folder}: it does not exist or is not a folder.`,
          hint: 'Create that folder in the thread’s workspace or choose one that exists, or leave `folder` out to run in the terminal’s own folder.',
        })
      }
    }

    const lock = lockFor(input.thread)
    const tried = new Set<string>()
    const forgetAtPrompt = forget(context)
    for (;;) {
      const found = yield* lock.withPermit(
        Effect.gen(function* () {
          // Each failed reuse can wait startupMs for a prompt; after two open terminals, a new one is faster.
          const reused = tried.size < 2 ? yield* pick(input, tried) : undefined
          if (reused !== undefined) return { reused }
          const fresh = yield* openNew(context, input, folder)

          return { fresh }
        }),
      )
      if ('fresh' in found) return found.fresh
      const reused = found.reused
      tried.add(reused.key)
      const typed = yield* type(reused.shell, {
        text: textFor(folder, input, false),
        fresh: false,
        sized: false,
        forgetAtPrompt,
        forgetUnsent: Effect.void,
      })
      if (typed) {
        yield* recordTerminal(context.entry, reused.shell)
        return answer(reused.key, reused.shell)
      }
      // The reused shell did not come back after Ctrl+C: it stays untouched, and the next open one idle takes the code.
    }
  })

  const run = Effect.fn('terminal run')(function* (input: TerminalRunInput) {
    // The same press: same thread, folder and code. A press that leaves `open` out asks for a new terminal on purpose.
    const identity = JSON.stringify([input.thread, input.folder, input.text])
    for (;;) {
      const existing = input.open === undefined ? undefined : runs.get(identity)
      if (existing !== undefined) {
        const awaited = yield* Effect.exit(Deferred.await(existing.answer))
        if (Exit.isFailure(awaited)) continue
        const known = awaited.value
        const fetched = yield* Effect.exit(invoke(processesLogs, { name: known.name, tail: 1 }))
        if (Exit.isFailure(fetched)) {
          yield* forget({ identity, entry: existing })
          continue
        }
        const current = fetched.value.process
        const gone = current.status !== 'running' && current.status !== 'orphaned' && current.status !== 'unknown'
        if (gone) {
          yield* forget({ identity, entry: existing })
          continue
        }
        const stillTaken = taken.has(known.name)
        const stillRunning = current.status === 'running' && !(yield* options.shells.atPrompt(current.pid))
        if (stillTaken || stillRunning) return answer(known.key, current)
        yield* forget({ identity, entry: existing })
        continue
      }
      const previous = runs.get(identity)
      if (previous !== undefined) forgetEntryNow(previous)
      const entry: RunEntry = { identity, answer: Deferred.makeUnsafe<RunAnswer, RunFailure>(), terminal: null }
      const context: RunContext = { identity, entry }
      runs.set(identity, entry)
      return yield* runOnce(context, input).pipe(
        Effect.onExit(exit =>
          Effect.gen(function* () {
            if (Exit.isFailure(exit)) yield* forget(context)
            yield* Deferred.done(entry.answer, exit)
          }),
        ),
      )
    }
  }, Effect.uninterruptible)

  return {
    run,
    /** What Run in terminal waits for in `name` now, `null` when nothing. */
    waiting: (name: string): WaitingUntil | null => waiting.get(name) ?? null,
    /** A panel resized `name`: a new terminal named by a press may start typing. */
    resized: (name: string) =>
      Effect.flatMap(Clock.currentTimeMillis, at =>
        Effect.sync(() => {
          sized.set(name, at)
        }),
      ),
    settled,
    /**
     * The person's keys are about to reach `name`. An Enter typed while that shell reads a command line starts their own next
     * command, so the run that went there is over: a later press of the same code no longer joins it. An Enter that answers
     * the running code (a `read`, a question) keeps it, and so does one the shell cannot be asked about.
     */
    beforeInput: (name: string, data: string) =>
      Effect.suspend(() => {
        // While Run still waits to type here (its prompt, the page's width, the quiet after Ctrl+C), its code has not gone
        // out: an Enter of the person's starts nothing of theirs that would end the run.
        if (typing.has(name) || waiting.has(name) || !/[\r\n]/u.test(data)) return Effect.void
        const entry = wentTo.get(name)
        if (entry === undefined || entry.terminal === null) return Effect.void
        // A probe that hangs must not hold the person's key: past the limit the Enter goes out and the run is kept.
        return options.shells.atPrompt(entry.terminal.pid).pipe(
          Effect.timeoutOrElse({ duration: enterCheckLimit, orElse: () => Effect.succeed(false) }),
          Effect.flatMap(atPrompt => (atPrompt ? forgetEntry(entry) : Effect.void)),
        )
      }),
    /** One write at a time into `name`, so a key that waits for the check above is never overtaken by a later one. */
    inputLock: (name: string) => {
      const lock = inputLocks.get(name) ?? Semaphore.makeUnsafe(1)
      inputLocks.set(name, lock)
      return lock
    },
  }
})
