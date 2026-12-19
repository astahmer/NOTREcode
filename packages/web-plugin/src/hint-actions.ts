import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { Effect, Match, Option, Schema } from 'effect'
import { buttonClasses } from './button-classes.ts'
import type { KernelClient } from './client.ts'

type Client = typeof KernelClient.Service

/**
 * A step a hint names that the page can take itself: the owner's rule is that a warning which says what to do offers the
 * button that does it. `OpenSetting` is a setting the hint names without a value, which only a person can pick.
 */
const ConfigSet = Schema.TaggedStruct('ConfigSet', { key: Schema.NonEmptyString, value: Schema.String })
const PluginEnable = Schema.TaggedStruct('PluginEnable', { plugin: Schema.NonEmptyString })
const ServeRestart = Schema.TaggedStruct('ServeRestart', {})
const OpenSetting = Schema.TaggedStruct('OpenSetting', { key: Schema.NonEmptyString })
const HintAction = Schema.Union([ConfigSet, PluginEnable, ServeRestart, OpenSetting])
type HintAction = typeof HintAction.Type

const placeholder = /[<>]/u
const configSet = /`notre config set ([\w.-]+) ([^`\s]+)`/gu
const pluginEnable = /`notre plugins enable ([\w.@/-]+)`/gu
const serveRestart = /`notre serve --restart`/u
const builtinSetting = /\bset `?plugins\.builtin\.([\w-]+)\.config\.([\w-]+(?:\.[\w-]+)*)`?/gu

/** Every step `text` names that a button can take, in the order the text names them; placeholders (`<plugin>`) never count. */
const of = (text: string): ReadonlyArray<HintAction> => {
  const found = [
    ...[...text.matchAll(configSet)].map(match => ({ at: match.index, action: ConfigSet.make({ key: match[1] ?? '', value: match[2] ?? '' }) })),
    ...[...text.matchAll(pluginEnable)].map(match => ({ at: match.index, action: PluginEnable.make({ plugin: match[1] ?? '' }) })),
    ...[...text.matchAll(builtinSetting)].map(match => ({ at: match.index, action: OpenSetting.make({ key: `${match[1]}.${match[2]}` }) })),
    ...(serveRestart.test(text) ? [{ at: text.search(serveRestart), action: ServeRestart.make({}) }] : []),
  ]
  return found
    .filter(each => !placeholder.test(JSON.stringify(each.action)))
    .toSorted((left, right) => left.at - right.at)
    .map(each => each.action)
}

const label = (action: HintAction): string =>
  Match.valueTags(action, {
    ConfigSet: each => `Set ${each.key}`,
    PluginEnable: each => `Enable ${each.plugin}`,
    ServeRestart: () => 'Restart server',
    OpenSetting: each => `Open ${each.key}`,
  })

/** What the page says once the step ran. */
const done = (action: HintAction): string =>
  Match.valueTags(action, {
    ConfigSet: each => `${each.key} is now ${each.value}.`,
    PluginEnable: each => `${each.plugin} is on.`,
    ServeRestart: () => 'The server is restarting.',
    OpenSetting: each => `Opened ${each.key}.`,
  })

const jsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** A hint's value as the CLI reads it: JSON when it parses (`false`, `"brave"`), else the bare word. */
const decodeValue = (value: string): Schema.Json => Option.getOrElse(jsonValue(value), () => value)

/**
 * Takes the step through the operation the hint's CLI command runs, so grants and guards are the same ones. Opening a
 * setting is the page's (`page.settings.section`), never the server's: it yields nothing here.
 */
const run = (client: Client, action: HintAction): Effect.Effect<void, unknown> =>
  Match.valueTags(action, {
    ConfigSet: each => Effect.asVoid(client.invokeById('config.set', { key: each.key, value: decodeValue(each.value) })),
    PluginEnable: each => Effect.asVoid(client.invokeById('plugins.enable', { id: each.plugin })),
    ServeRestart: () => Effect.asVoid(client.invokeById('serve.restart', {})),
    OpenSetting: () => Effect.void,
  })

/** The attribute a hint's button carries its step in: the page's click listener reads it and runs `page.hint.run`. */
const attribute = 'data-hint-action'
const encodeAction = Schema.encodeSync(Schema.fromJsonString(HintAction))
const decodeAction = Schema.decodeUnknownOption(Schema.fromJsonString(HintAction))

/** The step a hint's button carries in its `data-hint-action`, decoded: none for anything else. */
const decode = (value: string | null): Option.Option<HintAction> => (value === null ? Option.none() : decodeAction(value))

const touchTarget = { minHeight: '44px' } as const
const row = css.class({
  display: 'flex',
  flexWrap: 'wrap',
  gap: 1,
  alignItems: 'center',
  phone: { '& button': touchTarget },
  touch: { '& button': touchTarget },
})

/**
 * One button per step `text` names, which the page runs itself (`page.hint.run`) whichever view drew it: a view needs no
 * message of its own, so every error that names a step offers it. Nothing when the text names none.
 */
const buttons = <M>(h: Html.H<M>, text: string) => {
  const actions = of(text)
  return actions.length === 0
    ? []
    : h.div
        .attr('data-hint-actions', '')
        .class(row)
        .children(
          ...actions.map((action, index) =>
            h.button
              .attr('type', 'button')
              .attr(attribute, encodeAction(action))
              .class(index === 0 ? buttonClasses.primarySm : buttonClasses.secondarySm)
              .children(label(action)),
          ),
        )
}

/** The steps a hint names, as data: read them, label them, take one, or draw them as buttons the page runs. */
export const HintActions = { of, label, done, run, buttons, encode: encodeAction, decode, attribute, HintAction } as const
