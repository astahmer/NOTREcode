import { Effect, Option, Sink, Stream } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { type ChildProcess, ChildProcessSpawner } from 'effect/process'

export interface Asked {
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly environment: NonNullable<ChildProcess.CommandOptions['env']>
}

export interface Answer {
  readonly code?: number
  readonly stdout?: string
  readonly stderr?: string
}

/** git and jj answered from memory, as AGENTS.md Toolchain 6 allows for a decision test. */
export const answering = (answer: (asked: Asked) => Answer | undefined) =>
  ChildProcessSpawner.make(command => {
    if (command._tag !== 'StandardCommand') return Effect.die(new Error('a pipeline is not answered from memory'))
    const asked: Asked = { program: command.command, args: command.args.map(String), cwd: command.options.cwd, environment: command.options.env ?? {} }
    const result = answer(asked)
    if (result === undefined) return Effect.die(new Error(`${asked.program} ${asked.args.join(' ')}: no answer for this command in the test`))
    const stdout = Stream.encodeText(Stream.make(result.stdout ?? ''))
    const stderr = Stream.encodeText(Stream.make(result.stderr ?? ''))
    const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0))
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, code => ({ _tag: 'Exited', code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout,
        stderr,
        all: Stream.merge(stdout, stderr),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    )
  })

export interface HttpAnswer {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
}

interface HttpRequestRecord {
  readonly method: string
  readonly url: string
  readonly body: string | undefined
  /** Every credential header the request carries, whichever forge it is for. */
  readonly credentials: ReadonlyArray<string>
}

/** An in-memory GitHub or GitLab: answers from the test, records every request, never reaches the network. */
export const fakeHttp = (answer: (request: HttpRequestRecord) => HttpAnswer) => {
  const requests: Array<HttpRequestRecord> = []
  const client = HttpClient.make(request =>
    Effect.sync(() => {
      const body = request.body._tag === 'Uint8Array' ? new TextDecoder().decode(request.body.body) : undefined
      const credentials = ['authorization', 'private-token'].flatMap(name => request.headers[name] ?? [])
      // The query of a request made with a URL object is not in its `url` field.
      const url = Option.match(HttpClientRequest.toUrl(request), { onNone: () => request.url, onSome: full => full.href })
      const recorded: HttpRequestRecord = { method: request.method, url, body, credentials }
      requests.push(recorded)
      const reply = answer(recorded)
      return HttpClientResponse.fromWeb(
        request,
        new Response(reply.body instanceof Uint8Array ? reply.body.slice() : JSON.stringify(reply.body), {
          status: reply.status,
          headers: { 'content-type': 'application/json', ...reply.headers },
        }),
      )
    }),
  )
  return { client, requests }
}
