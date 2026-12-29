import { Efforts, type ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Array, Effect, Option, Record, Schema } from 'effect'
import { AntigravityModels } from './antigravity-models.ts'
import type { CliRunner } from './cli-runner.ts'
import type { AccountKind } from './contracts.ts'
import type { CliOutput, ProfileEnvironment } from './drivers.ts'
import { ProviderLists } from './provider-models.ts'

/**
 * The model catalog of one subscription CLI, read in one account profile's environment: which exact model ids that CLI
 * offers for that login, so a picker offers a (agent, model) pair the CLI can really run instead of a name it may refuse.
 *
 * Every read here is a machine read of the CLI's own catalog in its own profile: no prompt is sent, no turn is spent and
 * no token is touched. The profile files read are the CLIs' own model caches (Codex's, Vibe's), which hold no credential. A CLI that documents no such channel gets no invented one: its
 * catalog is the ids this plugin keeps for that kind (`maintained-models.ts`) or the installation lists instead
 * (`cli.<kind>.models`), labelled `configured` so nothing calls them verified. `cli.<kind>.extraModels` adds ids to
 * whatever list answers, each labelled `configured` on its own.
 */

/** The efforts a CLI's list names per model; a model it names none for (an older CLI) is left out, so the kept ones answer. */
const effortsByModel = (
  models: ReadonlyArray<{ readonly id: string; readonly names: ReadonlyArray<string> | undefined }>,
): Readonly<Record<string, ReadonlyArray<ReasoningEffort>>> =>
  Object.fromEntries(models.flatMap(({ id, names }) => (names === undefined ? [] : [[id, Efforts.among(names)] as const])))

/** A CLI account kind (`api` keys have no CLI, and so no catalog). */
export type CliKind = Exclude<AccountKind, 'api'>

/** What one profile's CLI offers: the exact ids, and how they were learned. */
export interface CatalogReading {
  readonly descriptions?: Readonly<Record<string, string>> | undefined
  readonly ids: ReadonlyArray<string>
  /** Each alias among `ids` (`opus`) and the exact id it resolves to today (`claude-opus-5-5`), when the CLI says. */
  readonly aliases?: Readonly<Record<string, string>> | undefined
  /** The reasoning efforts each id takes, when the CLI says; `maintainedEffortsOf` answers for an id it does not name. */
  readonly efforts?: Readonly<Record<string, ReadonlyArray<ReasoningEffort>>> | undefined
  /**
   * `unread`: an account can read it, nobody asked yet (listing models never starts a CLI). `excluded`: it listed models,
   * and `cli.<kind>.only` allows none of them.
   */
  readonly state: 'discovered' | 'configured' | 'unread' | 'excluded' | 'unavailable'
  /** The ids among `ids` the installation added (`cli.<kind>.extraModels`): `configured`, whatever `state` says. */
  readonly extra?: ReadonlyArray<string> | undefined
  /** One line a picker can show: what was read, or why nothing could be. Never a path, a token or a CLI's raw output. */
  readonly detail: string
}

/**
 * One bounded exchange that asks a CLI for its own catalog: the arguments, the control requests to write, the answer line
 * that ends the read, and the parse. A read that needs a second page to be honest reports it in its detail instead of
 * keeping the process open: the exchange is one page, so an idle CLI is never left waiting on stdin.
 */
interface CatalogSource {
  readonly args: ReadonlyArray<string>
  /** The control requests, given the profile's own directory (a session the CLI opens stays inside that profile). */
  readonly stdin: (directory: string) => ReadonlyArray<string>
  /** The efforts its models take, asked in an exchange of its own after the list, for a CLI whose list names none. */
  readonly efforts?: ((directory: string) => EffortsExchange) | undefined
  /** The line that ends the read; absent, the read lasts until the CLI exits. */
  readonly done?: ((line: string) => boolean) | undefined
  /** None when the answer is not the shape this source knows (an older CLI, a refused request). */
  readonly parse: (lines: ReadonlyArray<string>) => Option.Option<CatalogReading>
}

/** An exchange that asks a CLI which efforts each model takes: every next request follows from the answer before it. */
interface EffortsExchange {
  readonly args: ReadonlyArray<string>
  readonly stdin: ReadonlyArray<string>
  /** The requests an answer line leads to. */
  readonly reply: (line: string) => ReadonlyArray<string>
  readonly done: () => boolean
  /** What the answers said so far: an exchange that broke off keeps the models it got to. */
  readonly learned: () => Readonly<Record<string, ReadonlyArray<ReasoningEffort>>>
}

/** How many ids one page asks for: bounded so the read stays one short exchange with a large plan. */
const catalogPageLimit = 50

const descriptionsOf = <A extends { readonly description?: string | null }>(models: ReadonlyArray<A>, id: (model: A) => string) => {
  const descriptions = Object.fromEntries(
    models.flatMap(model => {
      const text = model.description?.trim()
      return text ? [[id(model), text] as const] : []
    }),
  )
  return Object.keys(descriptions).length === 0 ? {} : { descriptions }
}

const catalogRequestId = 'notrecode-models'

/**
 * Codex's app-server lists its own models: `model/list` takes a page limit and answers `data` (each entry's `id`, hidden
 * ones flagged) plus the cursor of a next page. This reads the first page and says so when more exist.
 */
const CodexModelList = Schema.Struct({
  /** The request this answers; the read names its own so an unrelated line never stands in for the catalog. */
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  result: Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        description: Schema.optionalKey(Schema.NullOr(Schema.String)),
        hidden: Schema.optionalKey(Schema.Boolean),
        supportedReasoningEfforts: Schema.optionalKey(Schema.Array(Schema.Struct({ reasoningEffort: Schema.String }))),
      }),
    ),
    nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
})
/** One answer line, decoded at the boundary: a line this schema does not know is not a catalog. */
const decodeCodexModelList = Schema.decodeUnknownOption(Schema.fromJsonString(CodexModelList))

/** Claude Code's answer to the stream-json `initialize` control request: the models its own `/model` picker offers. */
const ClaudeInitialize = Schema.Struct({
  type: Schema.Literal('control_response'),
  response: Schema.Struct({
    request_id: Schema.String,
    response: Schema.Struct({
      models: Schema.Array(
        Schema.Struct({
          value: Schema.String,
          description: Schema.optionalKey(Schema.NullOr(Schema.String)),
          resolvedModel: Schema.optionalKey(Schema.String),
          supportsEffort: Schema.optionalKey(Schema.Boolean),
          supportedEffortLevels: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    }),
  }),
})
const decodeClaudeInitialize = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudeInitialize))

/**
 * `claude -p` in stream-json answers `initialize` with the login's model list before any prompt: no message is sent and
 * no token is spent. The aliases (`opus`, `fable`, …) come with the id each resolves to today, and the older models the
 * picker keeps under "more" come by id. `default` is the CLI's own choice, not a model to pick.
 */
const claudeCatalog: CatalogSource = {
  args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
  stdin: () => [JSON.stringify({ type: 'control_request', request_id: catalogRequestId, request: { subtype: 'initialize' } })],
  done: line => line.includes(`"request_id":"${catalogRequestId}"`),
  parse: lines => {
    const line = Array.findLast(lines, each => each.includes(`"request_id":"${catalogRequestId}"`))
    if (Option.isNone(line)) return Option.none()
    const decoded = decodeClaudeInitialize(line.value)
    if (Option.isNone(decoded))
      return Option.some({ ids: [], state: 'unavailable', detail: 'the CLI answered its model list in a shape this version does not know; update notrecode' })
    const models = decoded.value.response.response.models.filter(model => model.value !== 'default')
    const ids = dedupe(
      models.flatMap(model => (model.resolvedModel === undefined || model.resolvedModel === model.value ? [model.value] : [model.value, model.resolvedModel])),
    )
    const aliases = Object.fromEntries(
      models.flatMap(model => (model.resolvedModel === undefined || model.resolvedModel === model.value ? [] : [[model.value, model.resolvedModel] as const])),
    )
    return Option.some({
      ids,
      aliases,
      ...descriptionsOf(models, m => m.value),
      efforts: effortsByModel(
        models.flatMap(model => {
          const names = model.supportedEffortLevels ?? (model.supportsEffort === false ? [] : undefined)
          return [model.value, model.resolvedModel ?? model.value].map(id => ({ id, names }))
        }),
      ),
      state: Array.isReadonlyArrayEmpty(ids) ? 'unavailable' : 'discovered',
      detail: Array.isReadonlyArrayEmpty(ids) ? 'the CLI listed no model for this profile' : `${ids.length} model(s) from the CLI's own catalog`,
    })
  },
}

const codexCatalog: CatalogSource = {
  args: ['app-server'],
  stdin: () => [
    JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'notrecode', version: '0.1.0' } } }),
    JSON.stringify({ id: catalogRequestId, method: 'model/list', params: { limit: catalogPageLimit } }),
  ],
  done: line => line.includes(`"id":"${catalogRequestId}"`),
  parse: lines => {
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]
      if (line === undefined || !line.includes(`"id":"${catalogRequestId}"`)) continue
      const decoded = decodeCodexModelList(line)
      if (Option.isNone(decoded))
        return Option.some({ ids: [], state: 'unavailable', detail: 'the CLI answered its model list in a shape this version does not know; update notrecode' })
      // A hidden model is not one its own picker offers: showing it would advertise a route the CLI keeps for itself.
      const offered = decoded.value.result.data.filter(model => model.hidden !== true)
      const ids = dedupe(offered.map(model => model.id))
      return Option.some({
        ids,
        ...descriptionsOf(offered, m => m.id),
        efforts: effortsByModel(offered.map(model => ({ id: model.id, names: model.supportedReasoningEfforts?.map(level => level.reasoningEffort) }))),
        state: ids.length === 0 ? 'unavailable' : 'discovered',
        detail:
          ids.length === 0
            ? 'the CLI listed no model for this profile'
            : decoded.value.result.nextCursor === null || decoded.value.result.nextCursor === undefined
              ? `${ids.length} model(s) from the CLI's own catalog`
              : `${ids.length} model(s) from the CLI's own catalog; it lists more than one page (${catalogPageLimit} read)`,
      })
    }
    return Option.none()
  },
}

/**
 * What Codex itself last fetched for a login: every Codex run refreshes `models_cache.json` in its home from the
 * provider's model endpoint, filtered for that login's plan and the installed client's version. The file holds no
 * credential, so reading it discovers a new model with no process and no token, as soon as the account has run once.
 */
const CodexModelsCache = Schema.Struct({
  fetched_at: Schema.String,
  models: Schema.Array(
    Schema.Struct({
      description: Schema.optionalKey(Schema.NullOr(Schema.String)),
      slug: Schema.String,
      visibility: Schema.optionalKey(Schema.String),
      supported_reasoning_levels: Schema.optionalKey(Schema.Array(Schema.Struct({ effort: Schema.String }))),
    }),
  ),
})
const decodeCodexModelsCache = Schema.decodeUnknownOption(Schema.fromJsonString(CodexModelsCache))

/** A reading a CLI's own cache file holds, and when the CLI fetched it. */
interface CachedReading {
  readonly reading: CatalogReading
  readonly at: number
}

const codexCachedReading = (text: string): Option.Option<CachedReading> =>
  Option.flatMap(decodeCodexModelsCache(text), cache => {
    const at = Date.parse(cache.fetched_at)
    // Codex's own picker lists only `visibility: list`; a hidden slug is a route it keeps for itself.
    const offered = cache.models.filter(model => model.visibility === 'list')
    const ids = dedupe(offered.map(model => model.slug))
    if (Number.isNaN(at) || Array.isReadonlyArrayEmpty(ids)) return Option.none()
    const efforts = effortsByModel(offered.map(model => ({ id: model.slug, names: model.supported_reasoning_levels?.map(level => level.effort) })))
    return Option.some({
      at,
      reading: {
        ids,
        ...descriptionsOf(offered, m => m.slug),
        efforts,
        state: 'discovered',
        detail: `${ids.length} model(s) Codex last fetched for this login`,
      },
    })
  })

/**
 * What Vibe itself last fetched from Mistral's model catalog (`enable_model_catalog`, on by default): Vibe 3.2 caches it
 * per account in `model_catalog_cache.json`, one entry per account it signed in with, each stamped in seconds. The file
 * holds ids, labels and capabilities, no credential, so a model Mistral adds shows up once the account ran once.
 */
const VibeModelCatalogCache = Schema.Record(
  Schema.String,
  Schema.Struct({
    stored_at_timestamp: Schema.Number,
    payload: Schema.Struct({
      models: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          description: Schema.optionalKey(Schema.NullOr(Schema.String)),
          capabilities: Schema.optionalKey(Schema.Struct({ completion_chat: Schema.optionalKey(Schema.Boolean) })),
          /** The thinking levels it takes, `none` for off. */
          parameters: Schema.optionalKey(Schema.Struct({ reasoning: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))) })),
        }),
      ),
    }),
  }),
)
const decodeVibeModelCatalogCache = Schema.decodeUnknownOption(Schema.fromJsonString(VibeModelCatalogCache))

const vibeCachedReading = (text: string): Option.Option<CachedReading> =>
  Option.flatMap(decodeVibeModelCatalogCache(text), cache => {
    const newest = Object.values(cache).reduce<(typeof cache)[string] | undefined>(
      (latest, entry) => (latest === undefined || entry.stored_at_timestamp > latest.stored_at_timestamp ? entry : latest),
      undefined,
    )
    if (newest === undefined) return Option.none()
    // A model Vibe's catalog marks as not chatting (an embedding, a transcriber) is not one a turn can run.
    const offered = newest.payload.models.filter(model => model.capabilities?.completion_chat !== false)
    const ids = dedupe(offered.map(model => model.id))
    if (Array.isReadonlyArrayEmpty(ids)) return Option.none()
    return Option.some({
      at: newest.stored_at_timestamp * 1000,
      reading: {
        ids,
        ...descriptionsOf(offered, m => m.id),
        efforts: effortsByModel(offered.map(model => ({ id: model.id, names: model.parameters?.reasoning ?? undefined }))),
        state: 'discovered',
        detail: `${ids.length} model(s) Vibe last fetched for this login`,
      },
    })
  })

/**
 * The model cache a kind's CLI keeps in its own home (the account's profile directory), read with no process. `alone`:
 * the CLI has no catalog read, so its cache answers however old it is, instead of the kept list.
 */
export const profileModelCacheOf = (
  kind: CliKind,
): { readonly file: string; readonly parse: (text: string) => Option.Option<CachedReading>; readonly alone: boolean } | undefined => {
  switch (kind) {
    case 'codex':
      return { file: 'models_cache.json', parse: codexCachedReading, alone: false }
    case 'vibe':
      return { file: 'model_catalog_cache.json', parse: vibeCachedReading, alone: true }
    default:
      return undefined
  }
}

/**
 * A documented model identifier, as `opencode models` prints it: `<provider>/<model>` (`opencode-go/kimi-k3`,
 * `opencode/deepseek-v4.1-flash-free`). Anything else — a JSON payload, a heading, a provider in the wrong case — is not
 * a model, so it is dropped rather than turned into a row that would be guessed at.
 */
export const opencodeModelIdentifier = /^[a-z0-9][a-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/

/** One answer of `opencode acp`: a session's options, of which `model` lists the models and `thought_level` the current one's efforts. */
const OpencodeAcpAnswer = Schema.Struct({
  id: Schema.String,
  result: Schema.optionalKey(
    Schema.Struct({
      sessionId: Schema.optionalKey(Schema.String),
      configOptions: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            category: Schema.optionalKey(Schema.String),
            options: Schema.optionalKey(Schema.Array(Schema.Struct({ value: Schema.optionalKey(Schema.String) }))),
          }),
        ),
      ),
    }),
  ),
})
const decodeOpencodeAcpAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(OpencodeAcpAnswer))

const opencodeModelRequest = `${catalogRequestId}:`
const opencodeCloseRequest = `${catalogRequestId}-close`

/**
 * How many models one exchange asks about, under the runner's bound on lines: every answer repeats the whole model list,
 * so a profile with hundreds of models would otherwise read without end. The rest answer from the kept efforts.
 */
const opencodeEffortModels = 150

/**
 * `opencode models` prints ids alone, and a level is a variant of one model (`#high`), so the levels are read from its
 * Agent Client Protocol server: a session opened in the profile's own directory is set to each model in turn, and its
 * options then name the levels that model takes. No message is sent and no token is spent, no answer carries a
 * credential, and the session is deleted at the end.
 */
const opencodeEfforts = (directory: string): EffortsExchange => {
  const request = (id: string, method: string, params: Schema.Json) => JSON.stringify({ jsonrpc: '2.0', id, method, params })
  const learned = new Map<string, ReadonlyArray<ReasoningEffort>>()
  let session: string | undefined
  let waiting: ReadonlyArray<string> = []
  let ended = false

  const next = (): ReadonlyArray<string> => {
    if (session === undefined) return []
    const [model, ...rest] = waiting
    if (model === undefined) return [request(opencodeCloseRequest, 'session/delete', { sessionId: session })]
    waiting = rest

    return [request(`${opencodeModelRequest}${model}`, 'session/set_config_option', { sessionId: session, configId: 'model', value: model })]
  }

  return {
    args: ['acp'],
    stdin: [
      request('initialize', 'initialize', { protocolVersion: 1, clientCapabilities: {} }),
      request(catalogRequestId, 'session/new', { cwd: directory, mcpServers: [] }),
    ],
    reply: line => {
      const answer = Option.getOrUndefined(decodeOpencodeAcpAnswer(line))
      if (answer === undefined) return []
      const options = answer.result?.configOptions
      if (answer.id === catalogRequestId) {
        session = answer.result?.sessionId
        ended = session === undefined
        const models = options?.find(option => option.id === 'model')?.options ?? []
        waiting = models.flatMap(({ value }) => (value === undefined ? [] : [value])).slice(0, opencodeEffortModels)

        return next()
      }
      if (answer.id.startsWith(opencodeModelRequest)) {
        const levels = options?.find(option => option.category === 'thought_level')?.options ?? []
        if (options !== undefined)
          learned.set(answer.id.slice(opencodeModelRequest.length), Efforts.among(levels.flatMap(({ value }) => (value === undefined ? [] : [value]))))

        return next()
      }
      if (answer.id === opencodeCloseRequest) ended = true

      return []
    },
    done: () => ended,
    learned: () => Object.fromEntries(learned),
  }
}

/**
 * OpenCode lists the models its profile can run with `opencode models`, one id per line, then exits. `--standalone` runs
 * a private server inside this profile's XDG directories: OpenCode 2 otherwise asks one background service shared by
 * every profile, which would answer for its own home instead of this account's.
 */
const opencodeCatalog: CatalogSource = {
  args: ['models', '--standalone'],
  stdin: () => [],
  efforts: opencodeEfforts,
  parse: lines => {
    const ids = dedupe(lines.map(line => line.trim()).filter(line => opencodeModelIdentifier.test(line)))
    return ids.length === 0 ? Option.none() : Option.some({ ids, state: 'discovered', detail: `${ids.length} model(s) from the CLI's own catalog` })
  },
}

/**
 * `agy models` asks Google for the login's list and prints one id per model and reasoning level, spending no tokens. A
 * signed-out agy prints nothing and still exits 0.
 */
const antigravityCatalog: CatalogSource = {
  args: ['models'],
  stdin: () => [],
  parse: lines => {
    const models = AntigravityModels.grouped(lines)
    return models.length === 0
      ? Option.none()
      : Option.some({
          ids: models.map(model => model.id),
          efforts: Object.fromEntries(models.map(model => [model.id, model.efforts])),
          state: 'discovered',
          detail: `${models.length} model(s) from the CLI's own catalog`,
        })
  },
}

/**
 * The Copilot CLI's Agent Client Protocol answer to `session/new`: the models its own `/model` picker offers the login
 * (`availableModels`), each flagged by whether the plan enables it. `auto` is the CLI's own choice, not a model to pick.
 */
const CopilotSessionNew = Schema.Struct({
  id: Schema.Literal(catalogRequestId),
  result: Schema.Struct({
    models: Schema.Struct({
      availableModels: Schema.Array(
        Schema.Struct({
          description: Schema.optionalKey(Schema.NullOr(Schema.String)),
          modelId: Schema.String,
          _meta: Schema.optionalKey(Schema.Struct({ copilotEnablement: Schema.optionalKey(Schema.String) })),
        }),
      ),
    }),
  }),
})
const decodeCopilotSessionNew = Schema.decodeUnknownOption(Schema.fromJsonString(CopilotSessionNew))

/**
 * `copilot --acp` lists the login's models when a session opens, before any prompt: no message is sent and no token is
 * spent. The session opens in the profile's own directory and is never prompted, so the CLI keeps it out of its session
 * list; its empty state folder stays inside that profile.
 */
const copilotCatalog: CatalogSource = {
  args: ['--acp'],
  stdin: directory => [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: catalogRequestId, method: 'session/new', params: { cwd: directory, mcpServers: [] } }),
  ],
  done: line => line.includes(`"id":"${catalogRequestId}"`),
  parse: lines => {
    const line = Array.findLast(lines, each => each.includes(`"id":"${catalogRequestId}"`))
    if (Option.isNone(line)) return Option.none()
    const decoded = decodeCopilotSessionNew(line.value)
    if (Option.isNone(decoded))
      return Option.some({ ids: [], state: 'unavailable', detail: 'the CLI answered its model list in a shape this version does not know; update notrecode' })
    // A model the plan does not enable is not one a turn can run: the picker would offer a route the CLI refuses.
    const ids = dedupe(
      decoded.value.result.models.availableModels
        .filter(model => model.modelId !== 'auto' && (model._meta?.copilotEnablement ?? 'enabled') === 'enabled')
        .map(model => model.modelId),
    )
    return Option.some({
      ids,
      ...descriptionsOf(
        decoded.value.result.models.availableModels.filter(m => ids.includes(m.modelId)),
        m => m.modelId,
      ),
      state: Array.isReadonlyArrayEmpty(ids) ? 'unavailable' : 'discovered',
      detail: Array.isReadonlyArrayEmpty(ids) ? 'the CLI listed no model for this profile' : `${ids.length} model(s) from the CLI's own catalog`,
    })
  },
}

/**
 * Why a kind has no catalog read, or what happens when its read did not answer. Vibe documents no non-interactive model
 * list this plugin can run without a sign-in prompt or a turn: its list comes from its own cache once the account ran.
 */
const catalogUnknown = {
  claude: 'Claude Code lists its models when a stream-json session starts; a profile that did not answer falls back to the ids AI accounts keeps for it.',
  codex: 'Codex app-server lists its models; a profile whose app-server did not answer falls back to the ids AI accounts keeps for it.',
  opencode: 'OpenCode lists its models with `opencode models`; a profile that did not answer falls back to the ids AI accounts keeps for it.',
  copilot: 'The Copilot CLI lists its models when an ACP session opens; a profile that did not answer falls back to the ids AI accounts keeps for it.',
  vibe: 'Vibe lists its models once the account ran a turn (its own model cache); until then its catalog is the ids AI accounts keeps for it (cli.vibe.models replaces them, cli.vibe.extraModels adds to them).',
  antigravity: 'agy lists its models with `agy models`, after a network fetch; a login that did not answer falls back to the ids AI accounts keeps for it.',
} satisfies Record<CliKind, string>

/** The machine read of one kind, when that CLI documents one; the other kinds only ever answer from `configured`. */
const catalogSourceOf = (kind: CliKind): CatalogSource | undefined => {
  switch (kind) {
    case 'codex':
      return codexCatalog
    case 'claude':
      return claudeCatalog
    case 'opencode':
      return opencodeCatalog
    case 'copilot':
      return copilotCatalog
    case 'antigravity':
      return antigravityCatalog
    default:
      return undefined
  }
}

/**
 * A reading as this installation offers it. First the installation's own additions (`cli.<kind>.extraModels`) after its
 * ids: an id the reading already lists keeps its own label, each new one is `extra`, and a reading that listed nothing
 * becomes `configured` with them. Then the allow-list (`ai-accounts.cli.<kind>.only`), cut last so neither the read nor those
 * additions can offer an id it leaves out: an older release a CLI keeps under "more", or one it gains later, stays off
 * until someone names it. An alias row survives only while its own id is allowed — the exact ids a person blessed are
 * the rows. An unset (or empty) list leaves the reading whole, and one that names none of its ids is
 * `excluded`, with what to allow instead in `detail`.
 */
export const withAllowedModels = ({
  reading,
  extraModels,
  only,
  kind,
}: {
  readonly reading: CatalogReading
  readonly extraModels: ReadonlyArray<string>
  readonly only: ReadonlyArray<string>
  readonly kind: CliKind
}): CatalogReading => {
  const extra = dedupe(extraModels).filter(id => !reading.ids.includes(id))
  const added: CatalogReading = Array.isReadonlyArrayEmpty(extra)
    ? reading
    : {
        ...reading,
        ids: [...reading.ids, ...extra],
        extra,
        state: reading.state === 'discovered' ? 'discovered' : 'configured',
        detail: `${reading.detail} ${extra.length} added by cli.${kind}.extraModels.`,
      }
  const allowed = dedupe(only)
  if (Array.isReadonlyArrayEmpty(allowed)) return added
  // A reading that lists nothing but allowed ids is already what the list says: its own detail stays as it answered.
  if (added.ids.every(id => allowed.includes(id))) return added
  const ids = added.ids.filter(id => allowed.includes(id))
  if (ids.length === 0) {
    const { message, hint } = ProviderLists.noneListed({ kind, only: allowed, listed: added.ids })
    return { ids, state: 'excluded', detail: `${message}. ${hint}` }
  }
  const aliases = Record.filter(added.aliases ?? {}, (_, alias) => ids.includes(alias))

  return {
    ...added,
    ids,
    ...(added.aliases === undefined ? {} : { aliases }),
    ...(added.extra === undefined ? {} : { extra: added.extra.filter(id => ids.includes(id)) }),
    detail: `${added.detail} ${added.ids.length - ids.length} id(s) left out by ai-accounts.cli.${kind}.only.`,
  }
}

const dedupe = (ids: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(ids.filter(id => id.trim() !== ''))]

interface CatalogRead {
  readonly kind: CliKind
  /** The CLI to run, already resolved from the plugin's `cli.<kind>.binary` override or the driver's own name. */
  readonly binary: string
  /** Leading arguments from that override, before the source's own. */
  readonly args: ReadonlyArray<string>
  /** The profile's environment: the account the read answers for, selected by environment only. */
  readonly environment: ProfileEnvironment
  /** The profile's own directory, where a session the read opens is kept. */
  readonly directory: string
  /** The ids this kind falls back to: the installation's `cli.<kind>.models`, else the plugin's maintained list. */
  readonly configured: ReadonlyArray<string>
  /** The aliases among `configured` and the ids they resolve to, kept with them. */
  readonly configuredAliases: Readonly<Record<string, string>>
  readonly runner: CliRunner
  readonly timeout: number
  readonly cwd?: string | undefined
}

/**
 * Reads one profile's catalog. A CLI that refuses, is missing or times out does not fail the caller: the reading says
 * `unavailable` (or falls back to the configured ids) so `agents.list` still answers with its agents.
 */
export const readCatalog = Effect.fn('catalog read')(function* (input: CatalogRead): Effect.fn.Return<CatalogReading, never, Kernel> {
  const configured = dedupe(input.configured)
  const source = catalogSourceOf(input.kind)
  const configuredReading = (why: string): CatalogReading =>
    configured.length === 0
      ? { ids: [], state: 'unavailable', detail: why }
      : {
          ids: configured,
          aliases: input.configuredAliases,
          state: 'configured',
          detail: `${why} Listing the ${configured.length} kept id(s): cli.${input.kind}.models replaces them, cli.${input.kind}.extraModels adds to them.`,
        }
  if (source === undefined) return configuredReading(catalogUnknown[input.kind])
  const call = { binary: input.binary, environment: input.environment, cwd: input.cwd, timeout: input.timeout }
  const output = yield* (
    input.runner
      .run({ ...call, args: [...input.args, ...source.args], stdin: source.stdin(input.directory), done: source.done })
      // One span per catalog read, with the kind and no payload: the read names its profile only through the environment.
      .pipe(Effect.withSpan('account catalog run', { attributes: { kind: input.kind } }), Effect.option)
  )
  if (Option.isNone(output)) return configuredReading(`${input.binary} did not answer its model list.`)
  const answer: CliOutput = output.value
  if (answer.exitCode !== 0 && answer.stdout.length === 0)
    return configuredReading(`${input.binary} could not list its models (exit ${answer.exitCode ?? 'signal'}).`)
  const read = Option.getOrElse(source.parse(answer.stdout), () => configuredReading(`${input.binary} answered no model list.`))
  // An installation's own list stands in whenever the CLI listed nothing: a refused request, an older build, or a
  // login with no models says nothing about ids a person checked against that CLI's picker.
  if (read.ids.length === 0) return configuredReading(read.detail)
  const exchange = source.efforts?.(input.directory)
  if (exchange === undefined) return read
  // After the list, never beside it: two OpenCode processes that set up the same new profile at once make one of them fail.
  yield* input.runner
    .run({ ...call, args: [...input.args, ...exchange.args], stdin: exchange.stdin, reply: exchange.reply, done: exchange.done })
    .pipe(Effect.withSpan('account efforts run', { attributes: { kind: input.kind } }), Effect.ignore)

  return { ...read, efforts: exchange.learned() }
})
