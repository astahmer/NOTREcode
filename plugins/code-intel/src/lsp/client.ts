import { Host } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Deferred, Duration, Effect, Option, Queue, Ref, Schema, Scope, Stream } from 'effect'
import { CodeIntelFailure } from '../contracts.ts'
import { DocumentDiagnosticReport, type LspDiagnostic, LspProtocol, PublishDiagnosticsParams, RpcMessage, WorkspaceSymbolResult } from './protocol.ts'

/** A diagnostic in workspace terms: 1-based line and column, no LSP range. */
export interface PublishedDiagnostic {
  readonly line: number
  readonly col: number
  readonly endLine: number
  readonly endCol: number
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  readonly source: string | undefined
}

/** A workspace symbol as the server reported it. */
interface RawSymbol {
  readonly name: string
  readonly kind: number
  readonly uri: string
  readonly line: number
  readonly col: number
  readonly container: string | undefined
}

export interface LspClient {
  readonly language: string
  readonly request: (input: { readonly method: string; readonly params: Json; readonly timeoutMs: number }) => Effect.Effect<unknown, CodeIntelFailure>
  readonly notify: (input: { readonly method: string; readonly params: Json }) => Effect.Effect<void, CodeIntelFailure>
  /** Opens or changes the document, then asks (pull) or waits (push) for the server's diagnostics for it. */
  readonly diagnostics: (input: {
    readonly uri: string
    readonly languageId: string
    readonly text: string
    readonly timeoutMs: number
  }) => Effect.Effect<
    { readonly diagnostics: ReadonlyArray<PublishedDiagnostic>; readonly answered: boolean; readonly reason: string | undefined },
    CodeIntelFailure
  >
  readonly symbols: (input: { readonly query: string; readonly timeoutMs: number }) => Effect.Effect<ReadonlyArray<RawSymbol>, CodeIntelFailure>
  /** Opens or changes a document with its current disk text, without touching diagnostics; returns the version sent. */
  readonly sync: (input: { readonly uri: string; readonly languageId: string; readonly text: string }) => Effect.Effect<number, CodeIntelFailure>
  readonly versionOf: (uri: string) => number | undefined
  /** The server's diagnostics for a document as raw JSON: quickfixes need `data` and `code`, which the decorated form drops. */
  readonly rawDiagnostics: (uri: string) => ReadonlyArray<JsonType>
  readonly features: {
    readonly rename: boolean
    readonly prepareRename: boolean
    readonly codeActions: boolean
    readonly resolveCodeActions: boolean
    readonly definition: boolean
    readonly references: boolean
    readonly hover: boolean
    readonly documentSymbol: boolean
  }
  /** The server process, so a pool can read how much memory it holds. */
  readonly pid: number
  readonly filesChanged: (changes: ReadonlyArray<{ readonly uri: string; readonly type: 1 | 2 | 3 }>) => Effect.Effect<void, CodeIntelFailure>
}

export interface LspClientOptions {
  readonly language: string
  readonly root: string
  readonly rootUri: string
  readonly command: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, string>> | undefined
  readonly initializationOptions: Json
  /** How long `initialize` may take before the server is treated as unusable. */
  readonly startTimeoutMs: number
  /** How many documents stay open before the least recently used one is closed on the server. Defaults to 32. */
  readonly openDocumentLimit?: number
}

/** Documents kept open in one server session: a working set, not every file the workspace ever touched. */
const openDocumentLimit = 32

const failure = (message: string, hint: string, server: string) => new CodeIntelFailure({ message, server, hint })

/** Answers a server-initiated request. `workspace/applyEdit` is refused: edits come back to the caller, not to the server. */
const serverRequestResult = (method: string): Json => {
  if (method === 'workspace/configuration') return []
  if (method === 'workspace/applyEdit')
    return { applied: false, failureReason: 'notrecode applies language-server edits only through code.rename and code.applyAction' }
  return null
}

type Json = typeof Schema.Json.Type
/** The decoded JSON value the raw accessors hand back, before any domain decoding. */
type JsonType = typeof Schema.Json.Type

const decodeRpc = Schema.decodeUnknownOption(RpcMessage)
const decodePublish = Schema.decodeUnknownOption(PublishDiagnosticsParams)
const decodeSymbols = Schema.decodeUnknownOption(WorkspaceSymbolResult)
const decodePull = Schema.decodeUnknownOption(DocumentDiagnosticReport)
const decodeInitialized = Schema.decodeUnknownOption(
  Schema.Struct({
    capabilities: Schema.Struct({
      diagnosticProvider: Schema.optionalKey(Schema.Json),
      renameProvider: Schema.optionalKey(Schema.Json),
      codeActionProvider: Schema.optionalKey(Schema.Json),
      definitionProvider: Schema.optionalKey(Schema.Json),
      referencesProvider: Schema.optionalKey(Schema.Json),
      hoverProvider: Schema.optionalKey(Schema.Json),
      documentSymbolProvider: Schema.optionalKey(Schema.Json),
    }),
  }),
)
const decodeRawPublish = Schema.decodeUnknownOption(Schema.Struct({ uri: Schema.String, diagnostics: Schema.Array(Schema.Json) }))
const decodeRawPull = Schema.decodeUnknownOption(Schema.Struct({ items: Schema.Array(Schema.Json) }))
const decodeResolveProvider = Schema.decodeUnknownOption(Schema.Struct({ resolveProvider: Schema.optionalKey(Schema.Boolean) }))

const toPublishedDiagnostic = (diagnostic: LspDiagnostic): PublishedDiagnostic => ({
  line: diagnostic.range.start.line + 1,
  col: diagnostic.range.start.character + 1,
  endLine: diagnostic.range.end.line + 1,
  endCol: diagnostic.range.end.character + 1,
  severity: LspProtocol.severityOf(diagnostic.severity),
  message: diagnostic.message,
  source: diagnostic.source,
})

interface Waiter {
  readonly version: number
  readonly deferred: Deferred.Deferred<ReadonlyArray<PublishedDiagnostic>>
}

/**
 * One language server over stdio: JSON-RPC framing, id-matched requests, publishDiagnostics waiters and a shutdown
 * finalizer. Resources live in the caller's scope, so a plugin unload (or a workspace change) stops the server.
 */
export const makeLspClient = (options: LspClientOptions): Effect.Effect<LspClient, CodeIntelFailure, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [binary, ...args] = options.command
    if (binary === undefined) return yield* failure('no command for the language server', 'Set `servers[].command` on code-intel.', options.language)
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(binary, args, {
          cwd: options.root,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          extendEnv: true,
          forceKillAfter: '1 second',
          env: options.environment,
        }),
      )
      .pipe(
        Effect.mapError(
          error =>
            new CodeIntelFailure({
              message: `could not start the ${options.language} language server (${options.command.join(' ')}): ${error.message}`,
              server: options.language,
              hint: 'Install it (typescript-language-server, tsgo or tsrs) or point code-intel at it with `servers[].command`.',
            }),
        ),
      )

    /** Frames waiting for the server's stdin; a full queue makes the next request wait instead of growing memory. */
    const outgoing = yield* Queue.bounded<Uint8Array>(256)
    const pending = new Map<number, Deferred.Deferred<unknown, CodeIntelFailure>>()
    const waiters = new Map<string, Set<Waiter>>()
    const latest = new Map<string, ReadonlyArray<PublishedDiagnostic>>()
    const raw = new Map<string, ReadonlyArray<JsonType>>()
    const open = new Map<string, { readonly version: number; readonly text: string }>()
    const stderrTail = yield* Ref.make('')
    let nextId = 1
    let dead = false
    let pullDiagnostics = false
    const features = {
      rename: false,
      prepareRename: false,
      codeActions: false,
      resolveCodeActions: false,
      definition: false,
      references: false,
      hover: false,
      documentSymbol: false,
    }
    const decoder = new TextDecoder()

    const failAll = (message: string) =>
      Effect.forEach(
        [...pending.values()],
        deferred => Deferred.fail(deferred, failure(message, 'Retry after the server restarts, or call again later.', options.language)),
        { discard: true },
      ).pipe(Effect.map(() => pending.clear()))

    const send = (message: Json): Effect.Effect<void, CodeIntelFailure> =>
      Effect.gen(function* () {
        if (dead)
          return yield* failure(
            `the ${options.language} language server is not running`,
            'The server crashed or was stopped; the next call starts it again.',
            options.language,
          )
        yield* Queue.offer(outgoing, LspProtocol.frame(message)).pipe(Effect.orDie)
      })

    const route = (message: Json): Effect.Effect<void> => {
      const respond = (rpc: typeof RpcMessage.Type): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (typeof rpc.id !== 'number') return
          const deferred = pending.get(rpc.id)
          if (deferred === undefined) return
          pending.delete(rpc.id)
          if (rpc.error !== undefined)
            return yield* Deferred.fail(deferred, failure(rpc.error.message, 'The language server rejected this request.', options.language))
          yield* Deferred.succeed(deferred, rpc.result ?? null)
        })
      const publish = (params: Json): Effect.Effect<void> =>
        Effect.gen(function* () {
          const decoded = decodePublish(params)
          if (Option.isNone(decoded)) return
          const notification: PublishDiagnosticsParams = decoded.value
          const diagnostics = notification.diagnostics.map(toPublishedDiagnostic)
          latest.set(notification.uri, diagnostics)
          const rawPublish = decodeRawPublish(params)
          if (Option.isSome(rawPublish)) raw.set(rawPublish.value.uri, rawPublish.value.diagnostics)
          const waiting = waiters.get(notification.uri)
          if (waiting === undefined) return
          const resolved: Array<Waiter> = []
          for (const waiter of waiting) {
            if (notification.version !== undefined && notification.version < waiter.version) continue
            resolved.push(waiter)
          }
          for (const waiter of resolved) waiting.delete(waiter)
          yield* Effect.forEach(resolved, waiter => Deferred.succeed(waiter.deferred, diagnostics), { discard: true })
        })
      const answerServerRequest = (id: string | number, method: string): Effect.Effect<void> =>
        send({ jsonrpc: '2.0', id, result: serverRequestResult(method) }).pipe(
          Effect.catchCause(cause => Effect.logDebug('could not answer a language server request', { cause: String(cause) })),
        )
      return Effect.gen(function* () {
        const decoded = decodeRpc(message)
        if (Option.isNone(decoded)) return
        const rpc = decoded.value
        if (rpc.method === 'textDocument/publishDiagnostics') return yield* publish(rpc.params ?? null)
        if (rpc.id !== undefined && rpc.method === undefined) return yield* respond(rpc)
        if (rpc.id !== undefined && rpc.method !== undefined) return yield* answerServerRequest(rpc.id, rpc.method)
      }).pipe(Effect.catchCause(cause => Effect.logDebug('dropped a language server message', { cause: String(cause) })))
    }

    /** Releases one document on the server: `didClose` for a document this client opened, and the open entry goes. */
    const closeDocument = (uri: string) =>
      Effect.gen(function* () {
        if (!open.has(uri)) return
        yield* notify({ method: 'textDocument/didClose', params: { textDocument: { uri } } })
        open.delete(uri)
      })

    /**
     * Puts `uri` at the most recent end of the working set (a `Map` keeps insertion order) and closes what falls out of
     * it, so a long session over a large workspace does not keep every file it ever read open on the server.
     */
    const keepRecent = (uri: string, document: { readonly version: number; readonly text: string }) =>
      Effect.gen(function* () {
        open.delete(uri)
        open.set(uri, document)
        const excess = open.size - (options.openDocumentLimit ?? openDocumentLimit)
        if (excess <= 0) return
        yield* Effect.forEach([...open.keys()].slice(0, excess), closeDocument, { discard: true })
      })

    const stop = Effect.gen(function* () {
      dead = true
      yield* failAll(`the ${options.language} language server stopped`)
      yield* handle.kill().pipe(Effect.catchCause(() => Effect.logDebug('language server kill failed', { language: options.language })))
      const exited = yield* Effect.timeoutOption(handle.exitCode.pipe(Effect.catchCause(() => Effect.succeed(undefined))), Duration.seconds(1))
      if (Option.isSome(exited)) return
      yield* handle
        .kill({ killSignal: 'SIGKILL' })
        .pipe(Effect.catchCause(() => Effect.logDebug('language server SIGKILL failed', { language: options.language })))
      yield* Effect.timeoutOption(handle.exitCode.pipe(Effect.catchCause(() => Effect.succeed(undefined))), Duration.seconds(1))
    }).pipe(Effect.catchCause(cause => Effect.logWarning('language server shutdown failed', { language: options.language, cause: String(cause) })))
    yield* Effect.addFinalizer(() => stop)

    yield* handle.stderr.pipe(
      Stream.runForEach(chunk => Ref.update(stderrTail, tail => (tail + decoder.decode(chunk, { stream: true })).slice(-2_000))),
      Effect.catchCause(cause => Effect.logDebug('language server stderr could not be read', { cause: String(cause) })),
      Effect.forkScoped,
    )
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(handle.stdin),
      Effect.catchCause(cause =>
        Effect.gen(function* () {
          dead = true
          yield* Effect.logDebug('language server stdin closed', { language: options.language, cause: String(cause) })
          yield* failAll(`the ${options.language} language server closed its input`)
        }),
      ),
      Effect.forkScoped,
    )
    const parser = LspProtocol.parser()
    yield* handle.stdout.pipe(
      Stream.runForEach(chunk =>
        Effect.flatMap(
          Effect.sync(() => parser.push(chunk)),
          messages => Effect.forEach(messages, route, { discard: true }),
        ),
      ),
      Effect.catchCause(cause =>
        Effect.gen(function* () {
          dead = true
          yield* Effect.logDebug('language server stdout closed', { language: options.language, cause: String(cause) })
          yield* failAll(`the ${options.language} language server exited`)
        }),
      ),
      Effect.forkScoped,
    )

    const request: LspClient['request'] = input =>
      Effect.gen(function* () {
        const id = nextId++
        const deferred = yield* Deferred.make<unknown, CodeIntelFailure>()
        pending.set(id, deferred)
        yield* send({ jsonrpc: '2.0', id, method: input.method, params: input.params })
        const answered = yield* Effect.timeoutOption(Deferred.await(deferred), Duration.millis(input.timeoutMs))
        pending.delete(id)
        if (Option.isSome(answered)) return answered.value
        return yield* failure(
          `${options.language} did not answer ${input.method} within ${input.timeoutMs} ms`,
          'A server that is still indexing may need a larger `diagnostics.timeoutMs` or `startTimeoutMs`; check stderr with the same command in a terminal.',
          options.language,
        )
      })

    const notify: LspClient['notify'] = input => send({ jsonrpc: '2.0', method: input.method, params: input.params })

    const diagnostics: LspClient['diagnostics'] = input =>
      Effect.gen(function* () {
        const previous = open.get(input.uri)
        const unchanged = previous !== undefined && previous.text === input.text
        if (!pullDiagnostics && unchanged) {
          const known = latest.get(input.uri)
          if (known !== undefined) return { diagnostics: known, answered: true, reason: undefined }
        }
        // Unchanged text keeps the version it was opened with: a publish sent for that document still answers, where a
        // bumped version would wait for a report the server has no reason to send again.
        const version = unchanged && previous !== undefined ? previous.version : previous === undefined ? 1 : previous.version + 1
        const deferred = yield* Deferred.make<ReadonlyArray<PublishedDiagnostic>>()
        const waiter: Waiter = { version, deferred }
        const set = waiters.get(input.uri) ?? new Set<Waiter>()
        set.add(waiter)
        waiters.set(input.uri, set)
        open.set(input.uri, { version, text: input.text })
        if (previous === undefined) {
          yield* notify({
            method: 'textDocument/didOpen',
            params: { textDocument: { uri: input.uri, languageId: input.languageId, version, text: input.text } },
          })
        } else if (!unchanged) {
          yield* notify({
            method: 'textDocument/didChange',
            params: { textDocument: { uri: input.uri, version }, contentChanges: [{ text: input.text }] },
          })
        }
        yield* keepRecent(input.uri, { version, text: input.text })
        if (pullDiagnostics) {
          // TypeScript native servers answer pull requests and never publish for source files.
          set.delete(waiter)
          const outcome = yield* request({ method: 'textDocument/diagnostic', params: { textDocument: { uri: input.uri } }, timeoutMs: input.timeoutMs }).pipe(
            Effect.map(result => ({ _tag: 'Report' as const, result })),
            Effect.catch(error => Effect.succeed({ _tag: 'Failed' as const, reason: `${error.message}. ${error.hint}` })),
          )
          if (outcome._tag === 'Failed') return { diagnostics: latest.get(input.uri) ?? [], answered: false, reason: outcome.reason }
          const decoded = decodePull(outcome.result)
          if (Option.isNone(decoded))
            return { diagnostics: [], answered: false, reason: 'the server returned a diagnostic report this client does not understand' }
          const rawPull = decodeRawPull(outcome.result)
          if (Option.isSome(rawPull)) raw.set(input.uri, rawPull.value.items)
          const items = decoded.value.items.map(toPublishedDiagnostic)
          latest.set(input.uri, items)
          return { diagnostics: items, answered: true, reason: undefined }
        }
        const received = yield* Effect.timeoutOption(Deferred.await(deferred), Duration.millis(input.timeoutMs))

        set.delete(waiter)
        return Option.isSome(received)
          ? { diagnostics: received.value, answered: true, reason: undefined }
          : { diagnostics: latest.get(input.uri) ?? [], answered: false, reason: undefined }
      })

    const symbols: LspClient['symbols'] = input =>
      Effect.gen(function* () {
        const result = yield* request({ method: 'workspace/symbol', params: { query: input.query }, timeoutMs: input.timeoutMs })

        const decoded = decodeSymbols(result ?? [])
        if (Option.isNone(decoded)) return []
        return decoded.value.flatMap(symbol => {
          const range = symbol.location.range
          if (range === undefined) return []
          return [
            {
              name: symbol.name,
              kind: symbol.kind,
              uri: symbol.location.uri,
              line: range.start.line + 1,
              col: range.start.character + 1,
              container: symbol.containerName,
            },
          ]
        })
      })

    const sync: LspClient['sync'] = input =>
      Effect.gen(function* () {
        const previous = open.get(input.uri)
        // The text the server already has costs no message, but the document was just read: it stays recent.
        if (previous !== undefined && previous.text === input.text) return yield* Effect.as(keepRecent(input.uri, previous), previous.version)
        const version = previous === undefined ? 1 : previous.version + 1
        open.set(input.uri, { version, text: input.text })
        if (previous === undefined) {
          yield* notify({
            method: 'textDocument/didOpen',
            params: { textDocument: { uri: input.uri, languageId: input.languageId, version, text: input.text } },
          })
        } else {
          yield* notify({
            method: 'textDocument/didChange',
            params: { textDocument: { uri: input.uri, version }, contentChanges: [{ text: input.text }] },
          })
        }
        yield* keepRecent(input.uri, { version, text: input.text })

        return version
      })

    const versionOf: LspClient['versionOf'] = uri => open.get(uri)?.version

    const rawDiagnostics: LspClient['rawDiagnostics'] = uri => raw.get(uri) ?? []

    const filesChanged: LspClient['filesChanged'] = changes =>
      Effect.gen(function* () {
        // A deleted file is a document the server may still have open, and it is closed first: the watch notification
        // then describes a file the server has already let go of.
        yield* Effect.forEach(
          changes.filter(change => change.type === 3),
          change => closeDocument(change.uri),
          { discard: true },
        )
        yield* notify({ method: 'workspace/didChangeWatchedFiles', params: { changes } })
      })

    /**
     * The end of a session: every document the client opened is closed before the server goes. A server keeps the text
     * it was handed until `didClose`, and one killed with documents open checks a file nobody is editing any more.
     * `shutdown` is the last frame it reads, so its answer proves the closes reached it before the kill; a server that
     * does not answer is one this client cannot keep open, and the kill is what it gets.
     */
    const release = Effect.gen(function* () {
      yield* Effect.forEach(
        [...open.keys()],
        uri =>
          closeDocument(uri).pipe(
            Effect.catchCause(cause =>
              Effect.logDebug('could not close a document on the language server', { language: options.language, cause: String(cause) }),
            ),
          ),
        { discard: true },
      )
      yield* request({ method: 'shutdown', params: null, timeoutMs: 500 }).pipe(
        Effect.catchCause(cause => Effect.logDebug('language server did not answer shutdown', { language: options.language, cause: String(cause) })),
      )
      yield* notify({ method: 'exit', params: null }).pipe(
        Effect.catchCause(cause => Effect.logDebug('could not send exit to the language server', { language: options.language, cause: String(cause) })),
      )
    })

    yield* request({
      method: 'initialize',
      params: LspProtocol.initializeParams({
        processId: (yield* Host).pid,
        rootUri: options.rootUri,
        initializationOptions: options.initializationOptions ?? null,
      }),
      timeoutMs: options.startTimeoutMs,
    }).pipe(
      Effect.mapError(
        error =>
          new CodeIntelFailure({
            message: `the ${options.language} language server failed to initialize: ${error.message}`,
            server: options.language,
            hint: 'Check that the command really speaks LSP on stdio, then raise `diagnostics.startTimeoutMs` if it is only slow to start.',
          }),
      ),
      Effect.tapError(() => Effect.sync(() => (dead = true))),
      Effect.tap(result =>
        Effect.sync(() => {
          const decoded = decodeInitialized(result)
          if (Option.isNone(decoded)) return
          const capabilities = decoded.value.capabilities
          pullDiagnostics = capabilities.diagnosticProvider !== undefined
          features.rename = capabilities.renameProvider !== undefined && capabilities.renameProvider !== false
          features.prepareRename = LspProtocol.preparesRename(capabilities.renameProvider)
          features.codeActions = capabilities.codeActionProvider !== undefined && capabilities.codeActionProvider !== false
          const provider = decodeResolveProvider(capabilities.codeActionProvider ?? null)
          features.resolveCodeActions = Option.isSome(provider) && provider.value.resolveProvider === true
          // A provider is `true` or an options object; absent or `false` means the server does not answer the request.
          const provides = (value: Json | undefined) => value !== undefined && value !== false && value !== null
          features.definition = provides(capabilities.definitionProvider)
          features.references = provides(capabilities.referencesProvider)
          features.hover = provides(capabilities.hoverProvider)
          features.documentSymbol = provides(capabilities.documentSymbolProvider)
        }),
      ),
    )
    yield* notify({ method: 'initialized', params: {} })
    // Registered after the reader and writer fibers, so closing the scope runs it first, while the server still reads:
    // a finalizer registered before them would run after those fibers were interrupted, with nobody to write the frames.
    yield* Effect.addFinalizer(() => release)

    return {
      language: options.language,
      request,
      notify,
      diagnostics,
      symbols,
      sync,
      versionOf,
      rawDiagnostics,
      features,
      filesChanged,
      pid: Number(handle.pid),
    }
  }).pipe(Effect.withSpan('language-server start', { attributes: { language: options.language } }))
