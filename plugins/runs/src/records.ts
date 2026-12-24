import { Option, Schema } from 'effect'
import { type RecordDiff, type RecordDifference, RecordedPlugin, type RecordEntry, type RunRecord } from './contracts.ts'
import { fingerprint } from './fingerprint.ts'

type Json = typeof Schema.Json.Type

/** The entry the engine writes when a run starts: every loaded plugin with its kernel hash. */
const startEntry = 'run:start'

const StartData = Schema.Struct({ plugins: Schema.Array(RecordedPlugin) })
const decodeStart = Schema.decodeUnknownOption(StartData)

const buildRecord = (input: {
  readonly runId: string
  readonly kind: string
  readonly threadId: string | null
  readonly createdAt: number
  readonly input: Json
  readonly pin: RunRecord['pin']
  readonly entries: ReadonlyArray<RecordEntry>
}): RunRecord => {
  const start = input.entries.find(entry => entry.name === startEntry)
  const plugins = start === undefined ? Option.none() : decodeStart(start.data)
  return {
    runId: input.runId,
    kind: input.kind,
    threadId: input.threadId,
    createdAt: input.createdAt,
    inputHash: fingerprint(input.input),
    pin: input.pin,
    plugins: Option.match(plugins, { onNone: () => [], onSome: data => data.plugins }),
    entries: input.entries.filter(entry => entry.name !== startEntry),
    recorded: start !== undefined,
  }
}

const isObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)

const short = (value: Json | undefined): string => {
  if (value === undefined || value === null) return 'none'
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 60 ? `${text.slice(0, 57)}…` : text
}

/** A sentence per known record field, so a difference says what changed rather than where. */
const explain = (path: string, a: Json | undefined, b: Json | undefined): string => {
  const tool = /\.tools\.byName\.(.+)$/.exec(path)
  if (tool !== null) {
    const name = tool[1] ?? ''
    if (a === undefined) return `tool ${name} was added`
    if (b === undefined) return `tool ${name} was removed`
    return `tool ${name}'s definition changed (${short(a)} → ${short(b)})`
  }
  if (path.endsWith('.tools.fingerprint')) return `the tool definitions changed (${short(a)} → ${short(b)})`
  if (path.endsWith('.system.hash')) return `the system prompt changed (${short(a)} → ${short(b)})`
  if (path.endsWith('.system.ref')) return `the system prompt text is stored as ${short(a)} and ${short(b)}`
  if (path.endsWith('.messages')) return 'the messages sent to the model differ'
  if (path.endsWith('.calls')) return `the tool calls resolve to different operations (${short(a)} → ${short(b)})`
  if (path.endsWith('.model')) return `model ${short(a)} → ${short(b)}`
  if (path.includes('.workspace')) return `workspace revision ${short(a)} → ${short(b)}`
  return `${path}: ${short(a)} → ${short(b)}`
}

/** Field-level differences between two JSON values; arrays and scalars compare whole. */
const diffValues = (path: string, a: Json | undefined, b: Json | undefined, out: Array<RecordDifference>): void => {
  if (isObject(a) && isObject(b)) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) diffValues(`${path}.${key}`, a[key], b[key], out)
    return
  }
  if (a !== undefined && b !== undefined && fingerprint(a) === fingerprint(b)) return
  out.push({ path, a: a ?? null, b: b ?? null, explanation: explain(path, a, b) })
}

/** What a replay's recomputed inputs differ in from the recorded ones: only the keys the check returned. */
const compareInputs = (name: string, recorded: Json, now: Json): ReadonlyArray<RecordDifference> => {
  const out: Array<RecordDifference> = []
  if (!isObject(now)) {
    diffValues(name, recorded, now, out)
    return out
  }
  const before = isObject(recorded) ? recorded : {}
  for (const key of Object.keys(now).sort()) diffValues(`${name}.${key}`, before[key], now[key], out)
  return out
}

const pluginLabel = (plugin: RecordedPlugin) => `${plugin.version}#${plugin.hash}`

const pluginChange = (id: string, left: RecordedPlugin | undefined, right: RecordedPlugin | undefined): string => {
  if (left === undefined) return `plugin ${id} was added (${right === undefined ? '' : pluginLabel(right)})`
  if (right === undefined) return `plugin ${id} was removed (${pluginLabel(left)})`
  if (left.version === right.version) return `plugin ${id}@${left.version} changed what it defines: hash ${left.hash} → ${right.hash}`
  return `plugin ${id} changed: ${pluginLabel(left)} → ${pluginLabel(right)}`
}

/** Plugins added, removed or changed (version or hash) between two plugin lists, as differences. */
const diffPlugins = (a: ReadonlyArray<RecordedPlugin>, b: ReadonlyArray<RecordedPlugin>): ReadonlyArray<RecordDifference> => {
  const before = new Map(a.map(plugin => [plugin.id, plugin]))
  const after = new Map(b.map(plugin => [plugin.id, plugin]))
  const out: Array<RecordDifference> = []
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const left = before.get(id)
    const right = after.get(id)
    if (left !== undefined && right !== undefined && left.version === right.version && left.hash === right.hash) continue
    const explanation = pluginChange(id, left, right)
    out.push({ path: `plugins.${id}`, a: left === undefined ? null : pluginLabel(left), b: right === undefined ? null : pluginLabel(right), explanation })
  }
  return out
}

/** Why two runs differ: plugins first (the usual cause), then kind and input, then each step's fields. */
const diffRecords = (a: RunRecord, b: RunRecord): RecordDiff => {
  const differences: Array<RecordDifference> = []
  for (const record of [a, b])
    if (!record.recorded)
      differences.push({
        path: 'record',
        a: a.recorded,
        b: b.recorded,
        explanation: `run ${record.runId} started with records off (runs.records: false): only its pin and input can be compared`,
      })
  differences.push(...diffPlugins(a.plugins, b.plugins))
  if (a.plugins.length === 0 || b.plugins.length === 0)
    if (a.pin.identity !== b.pin.identity)
      differences.push({ path: 'pin', a: a.pin.identity, b: b.pin.identity, explanation: `the pinned plans differ (${a.pin.identity} → ${b.pin.identity})` })
  if (a.kind !== b.kind) differences.push({ path: 'kind', a: a.kind, b: b.kind, explanation: `run kind ${a.kind} → ${b.kind}` })
  if (a.inputHash !== b.inputHash) differences.push({ path: 'input', a: a.inputHash, b: b.inputHash, explanation: 'the runs started with different input' })
  const later = new Map(b.entries.map(entry => [entry.name, entry]))
  const names = [...a.entries.map(entry => entry.name), ...b.entries.map(entry => entry.name).filter(name => !a.entries.some(entry => entry.name === name))]
  for (const name of names) {
    const left = a.entries.find(entry => entry.name === name)
    const right = later.get(name)
    if (left === undefined || right === undefined) {
      differences.push({
        path: name,
        a: left === undefined ? null : fingerprint(left.data),
        b: right === undefined ? null : fingerprint(right.data),
        explanation: `step ${name} only ran in ${left === undefined ? b.runId : a.runId}`,
      })
      continue
    }
    diffValues(name, left.data, right.data, differences)
  }
  return { a: a.runId, b: b.runId, identical: differences.length === 0, differences }
}

/** Building, comparing and explaining run records (`runs.record`, `runs.diffRecords`, `runs.replay`). */
export class RunRecords {
  static readonly startEntry = startEntry
  static readonly build = buildRecord
  static readonly compareInputs = compareInputs
  static readonly diffPlugins = diffPlugins
  static readonly diff = diffRecords
}
