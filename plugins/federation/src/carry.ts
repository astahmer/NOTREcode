import { type WireError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Message, MessagePart } from '@notrecode/threads/contracts'
import { Effect, Match, Schema } from 'effect'
import type { CarriedAttachment, CarriedSetting, RedactedRule } from './contracts.ts'
import { InvalidRecord } from './errors.ts'
import { type Json, type Redactor, walkStrings } from './redaction.ts'

/**
 * What a thread move carries besides its rows: the stored attachments its messages reference (`artifacts.*`) and its
 * thread-scope settings (`config.*`). Both are reached through the kernel by id, so federation needs neither plugin; a
 * source without them carries nothing, and a target without them refuses a bundle that needs them.
 */

const artifactsGet = 'artifacts.get'
const artifactsPut = 'artifacts.put'
const configDiff = 'config.diff'
const configSet = 'config.set'
const artifactScheme = 'artifact:'
const artifactId = /^sha256:[0-9a-f]{64}$/u

const StoredArtifact = Schema.Struct({
  artifact: Schema.Struct({
    id: Schema.String,
    mediaType: Schema.String,
    size: Schema.Number,
    name: Schema.NullOr(Schema.String),
    pinned: Schema.Boolean,
  }),
  base64: Schema.NullOr(Schema.String),
})
const PutArtifact = Schema.Struct({ id: Schema.String })
const ThreadLayers = Schema.Struct({
  groups: Schema.Array(
    Schema.Struct({
      settings: Schema.Array(Schema.Struct({ key: Schema.String, layers: Schema.Array(Schema.Struct({ source: Schema.String, value: Schema.Json })) })),
    }),
  ),
})

const failed = (reason: string, hint: string) => new InvalidRecord({ reason, hint })
const wireMessage = (error: WireError) => ('message' in error && typeof error.message === 'string' && error.message !== '' ? error.message : error._tag)

const loaded = (operationId: string) =>
  Effect.flatMap(Kernel, kernel => Effect.map(Effect.option(kernel.operation(operationId)), operation => operation._tag === 'Some'))

const call = <A>(options: { readonly operationId: string; readonly input: unknown; readonly output: Schema.Codec<A, unknown>; readonly hint: string }) =>
  Effect.flatMap(Kernel, kernel =>
    kernel.invokeEncoded(options.operationId, options.input).pipe(
      Effect.mapError(error => failed(`${options.operationId} failed: ${wireMessage(error)}`, options.hint)),
      Effect.flatMap(output =>
        Schema.decodeUnknownEffect(options.output)(output).pipe(
          Effect.mapError(error => failed(`${options.operationId} answered an unexpected shape: ${error.message}`, options.hint)),
        ),
      ),
    ),
  )

/** Whether a thread setting holds a `secret:` reference anywhere in its JSON value. */
const holdsSecret = (value: Schema.Json): boolean =>
  typeof value === 'string'
    ? value.startsWith('secret:')
    : Array.isArray(value)
      ? value.some(holdsSecret)
      : typeof value === 'object' && value !== null && Object.values(value).some(holdsSecret)

/** The artifact ids the messages reference, once each, in first-seen order. */
const attachmentIds = (messages: ReadonlyArray<Message>) => [
  ...new Set(
    messages.flatMap(message =>
      message.parts.flatMap(part =>
        part._tag === 'AttachmentRef' && part.uri.startsWith(artifactScheme) && artifactId.test(part.uri.slice(artifactScheme.length))
          ? [part.uri.slice(artifactScheme.length)]
          : [],
      ),
    ),
  ),
]

interface Carried {
  readonly attachments: ReadonlyArray<CarriedAttachment>
  readonly attachmentBytes: number
  readonly settings: ReadonlyArray<CarriedSetting>
  /** Thread settings left behind because they hold a `secret:` reference. */
  readonly credentialSettings: number
}

/** Reads what moves with `thread` on the source installation. */
const collect = Effect.fn('federation carry collect')(function* (options: { readonly thread: string; readonly messages: ReadonlyArray<Message> }) {
  const ids = attachmentIds(options.messages)
  if (ids.length > 0 && !(yield* loaded(artifactsGet)))
    return yield* failed(
      `the thread references ${ids.length} stored attachments, but the artifacts plugin is not loaded here`,
      'Enable the artifacts plugin (notre plugins enable artifacts) so its contents can move with the thread, then export again.',
    )
  const attachments = yield* Effect.forEach(ids, id =>
    Effect.map(
      call({
        operationId: artifactsGet,
        input: { id, include: 'base64' },
        output: StoredArtifact,
        hint: `Check the attachment with \`notre artifacts get ${id}\`; a pruned one must be removed from the thread before it can move.`,
      }),
      stored => ({
        stored,
        carried: { id, mediaType: stored.artifact.mediaType, name: stored.artifact.name, base64: stored.base64 ?? '', pinned: stored.artifact.pinned },
      }),
    ),
  )
  const layers = (yield* loaded(configDiff))
    ? yield* call({
        operationId: configDiff,
        input: { thread: options.thread, project: null },
        output: ThreadLayers,
        hint: 'Check the thread settings with `notre config diff --thread <id>`, then export again.',
      })
    : { groups: [] }
  const threadValues = layers.groups.flatMap(group =>
    group.settings.flatMap(setting => setting.layers.filter(layer => layer.source === 'thread').map(layer => ({ key: setting.key, value: layer.value }))),
  )
  const settings = threadValues.filter(setting => !holdsSecret(setting.value))
  yield* Effect.annotateCurrentSpan({ attachments: attachments.length, settings: settings.length })

  return {
    attachments: attachments.map(each => each.carried),
    attachmentBytes: attachments.reduce((sum, each) => sum + each.stored.artifact.size, 0),
    settings,
    credentialSettings: threadValues.length - settings.length,
  } satisfies Carried
})

/**
 * Re-stores what moved with `thread` on the target, refusing an attachment whose bytes do not hash to its id and keeping
 * its pinned state. The bundle carries only the settings the target named in `hosting.probe`, so a setting it cannot
 * store now fails the import instead of being dropped.
 */
const restore = Effect.fn('federation carry restore')(function* (options: {
  readonly thread: string
  readonly attachments: ReadonlyArray<CarriedAttachment>
  readonly settings: ReadonlyArray<CarriedSetting>
}) {
  if (options.attachments.length > 0 && !(yield* loaded(artifactsPut)))
    return yield* failed(
      'the moved thread carries stored attachments, but the artifacts plugin is not loaded on this installation',
      'Enable the artifacts plugin here (notre plugins enable artifacts), then export the thread again from its current host.',
    )
  yield* Effect.forEach(
    options.attachments,
    attachment =>
      Effect.gen(function* () {
        const stored = yield* call({
          operationId: artifactsPut,
          input: {
            base64: attachment.base64,
            mediaType: attachment.mediaType,
            thread: options.thread,
            pinned: attachment.pinned ?? true,
            ...(attachment.name === null ? {} : { name: attachment.name }),
          },
          output: PutArtifact,
          hint: 'Check the artifacts storage on this installation (disk space, permissions), then export the thread again.',
        })
        if (stored.id !== attachment.id)
          return yield* failed(
            `attachment ${attachment.id} arrived with bytes that hash to ${stored.id}`,
            'The bundle was altered or truncated in transit; export the thread again from its current host.',
          )
      }),
    { discard: true },
  )
  if (options.settings.length === 0) return
  if (!(yield* loaded(configSet)))
    return yield* failed(
      'the moved thread carries thread settings, but the config plugin is not loaded on this installation',
      'Enable the config plugin here (notre plugins enable config), then export the thread again from its current host.',
    )
  yield* Effect.forEach(
    options.settings,
    setting =>
      Effect.flatMap(Kernel, kernel =>
        kernel
          .invokeEncoded(configSet, { key: setting.key, value: setting.value, scope: 'thread', thread: options.thread })
          .pipe(
            Effect.mapError(error =>
              failed(
                `config.set failed: ${wireMessage(error)}`,
                `Check the setting ${setting.key} with \`notre config get ${setting.key}\` on this installation, then export the thread again.`,
              ),
            ),
          ),
      ),
    { discard: true },
  )
})

/**
 * What a move ships after the installation's redaction rules: every message text, every string inside a tool call, a
 * tool result or an extension part, an attachment's display name, and every thread-setting value. An attachment uri
 * names its bytes by content hash and stays as is, or the target could not re-store it; ids and signatures are never
 * rewritten. `redacted` counts, per rule, the carried values (strings) it changed.
 */
const redact = (options: { readonly redactor: Redactor; readonly messages: ReadonlyArray<Message>; readonly settings: ReadonlyArray<CarriedSetting> }) => {
  const fired = new Map<string, number>()
  const text = (input: string) => {
    const result = options.redactor.text(input)
    for (const rule of result.rules) fired.set(rule, (fired.get(rule) ?? 0) + 1)
    return result.text
  }
  const json = (value: Json) => walkStrings(value, text)
  const part = (each: MessagePart): MessagePart =>
    Match.valueTags(each, {
      Text: (value): MessagePart => ({ _tag: 'Text', text: text(value.text) }),
      ToolCall: (value): MessagePart => ({ _tag: 'ToolCall', callId: value.callId, tool: value.tool, input: json(value.input) }),
      ToolResult: (value): MessagePart => ({ _tag: 'ToolResult', callId: value.callId, output: json(value.output), isError: value.isError }),
      AttachmentRef: (value): MessagePart => (value.name === undefined ? value : { ...value, name: text(value.name) }),
      Extension: (value): MessagePart => ({ _tag: 'Extension', kind: value.kind, data: json(value.data) }),
    })
  const messages = options.messages.map((message): Message => ({ ...message, parts: message.parts.map(part) }))
  const settings = options.settings.map((setting): CarriedSetting => ({ key: setting.key, value: json(setting.value) }))
  const redacted = [...fired].map(([rule, values]): RedactedRule => ({ rule, values }))
  return { messages, settings, redacted }
}

export const ThreadCarry = { collect, restore, redact }
