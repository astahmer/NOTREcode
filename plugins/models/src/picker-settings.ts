import { contribute } from '@notrecode/kernel/contribution'
import type { WireError } from '@notrecode/kernel/errors'
import { Participants, callerIsPerson } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { Effect, Option, Schema } from 'effect'
import {
  type EffortChoice,
  FallbackChains,
  ModelSettingFailed,
  modelsFallbacksGet,
  modelsFallbacksSet,
  modelsRouteGet,
  modelsRouteSet,
  PickedRoute,
  type RouteTarget,
} from './picker-contracts.ts'

/**
 * The picker's settings, kept through the config plugin by id (`config.get`/`config.set`/`config.unset`), so models
 * needs no dependency on it: an installation without config answers each call with a hint instead of failing to boot.
 */

const routeKey = 'agent-loop.modelRoute'
const fallbacksKey = 'models.fallbacks'

const Effective = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.optionalKey(Schema.NullOr(Schema.Json)) })) })
const decodeEffective = Schema.decodeUnknownOption(Effective)
const decodeRoute = Schema.decodeUnknownOption(PickedRoute)
const decodeChains = Schema.decodeUnknownOption(FallbackChains)
const encodeRoute = Schema.encodeSync(Schema.toCodecJson(PickedRoute))

const wireMessage = (error: WireError) => ('message' in error && typeof error.message === 'string' && error.message !== '' ? error.message : error._tag)

const failed = (input: { readonly setting: string; readonly error: WireError; readonly hint: string }) =>
  new ModelSettingFailed({ setting: input.setting, message: wireMessage(input.error), hint: input.hint })

const where = (target: RouteTarget) => (target._tag === 'Thread' ? { scope: 'thread', thread: target.thread } : { scope: 'installation' })

const readValue = (input: { readonly key: string; readonly thread: string | undefined; readonly hint: string }) =>
  Effect.flatMap(Kernel, kernel =>
    kernel.invokeEncoded('config.get', input.thread === undefined ? { key: input.key } : { key: input.key, thread: input.thread }).pipe(
      Effect.mapError(error => failed({ setting: input.key, error, hint: input.hint })),
      Effect.map(answer =>
        decodeEffective(answer).pipe(
          Option.map(effective => effective.settings[0]?.value ?? null),
          Option.getOrNull,
        ),
      ),
    ),
  )

const writeValue = (input: {
  readonly key: string
  readonly value: Schema.Json | null
  readonly where: Readonly<Record<string, string>>
  readonly hint: string
}) =>
  Effect.flatMap(Kernel, kernel =>
    (input.value === null
      ? Participants.asPartOf('models')(kernel.invokeEncoded('config.unset', { key: input.key, ...input.where }))
      : Participants.asPartOf('models')(kernel.invokeEncoded('config.set', { key: input.key, value: input.value, ...input.where }))
    ).pipe(Effect.mapError(error => failed({ setting: input.key, error, hint: input.hint }))),
  )

const routeHint = (target: RouteTarget) =>
  target._tag === 'Thread'
    ? `Run \`notre config set ${routeKey} --thread ${target.thread}\` on the host instead.`
    : `Run \`notre config set ${routeKey} --scope installation\` on the host instead.`

const fallbacksHint = `Run \`notre config set ${fallbacksKey}\` on the host instead.`

const readRoute = (target: RouteTarget) =>
  Effect.map(readValue({ key: routeKey, thread: target._tag === 'Thread' ? target.thread : undefined, hint: routeHint(target) }), value =>
    Option.getOrNull(decodeRoute(value)),
  )

/** What the target runs on now, asked as every other reader asks it: a thread with no pick may go on with its last model. */
const routeInEffect = (target: RouteTarget) => Effect.flatMap(Kernel, kernel => kernel.invoke(modelsRouteGet, { target }))

/**
 * The route with only its effort changed: the model and account in effect stay. A target with no route yet has nothing to
 * think longer with, and the hint names the picker that sets one.
 */
const withEffort = (input: { readonly target: RouteTarget; readonly effort: EffortChoice }) =>
  Effect.flatMap(routeInEffect(input.target), route =>
    route === null
      ? Effect.fail(
          new ModelSettingFailed({
            setting: routeKey,
            message: 'No model is picked yet, so there is no effort to change.',
            hint: 'Pick a model first: open the model picker beside Send (page.picker.open).',
          }),
        )
      : Effect.succeed<PickedRoute>({ ...route, effort: input.effort === 'default' ? null : input.effort }),
  )

const readChains = Effect.map(readValue({ key: fallbacksKey, thread: undefined, hint: fallbacksHint }), value =>
  Option.getOrElse(decodeChains(value ?? []), (): FallbackChains => []),
)

/** The route a save keeps, saying whether a person picked its account. */
const picked = Effect.fnUntraced(function* (input: { readonly target: RouteTarget; readonly route: PickedRoute | null }) {
  if (input.route === null || input.route.account === null) return input.route
  if (!(yield* callerIsPerson)) return RoutePick.unmarked(input.route)
  const before = yield* routeInEffect(input.target)

  return RoutePick.saved(input.route, before)
})

export const pickerSettingsContributions = () => [
  contribute(modelsRouteGet).impl({
    name: 'config',
    strength: 'default',
    run: input => readRoute(input.target).pipe(Effect.withSpan('models route get')),
  }),
  contribute(modelsRouteSet).impl({
    name: 'config',
    strength: 'default',
    run: input =>
      Effect.flatMap('effort' in input ? withEffort(input) : picked(input), route =>
        writeValue({
          key: routeKey,
          value: route === null ? null : encodeRoute(route),
          where: where(input.target),
          hint: routeHint(input.target),
        }),
      ).pipe(
        Effect.andThen(routeInEffect(input.target)),
        Effect.withSpan('models route set', { attributes: { target: input.target._tag, effortOnly: 'effort' in input } }),
      ),
  }),
  contribute(modelsFallbacksGet).impl({
    name: 'config',
    strength: 'default',
    run: () => readChains.pipe(Effect.withSpan('models fallbacks get')),
  }),
  contribute(modelsFallbacksSet).impl({
    name: 'config',
    strength: 'default',
    run: input =>
      writeValue({
        key: fallbacksKey,
        value: input.chains.length === 0 ? null : input.chains.map(chain => [...chain]),
        where: { scope: 'installation' },
        hint: fallbacksHint,
      }).pipe(Effect.andThen(readChains), Effect.withSpan('models fallbacks set', { attributes: { chains: input.chains.length } })),
  }),
]
