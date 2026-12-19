import type { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Data, Effect, Option, Schema } from 'effect'
import { buttonClasses } from './button-classes.ts'
import type { KernelClient } from './client.ts'
import { PanelParts } from './panel.ts'

type Client = typeof KernelClient.Service

/**
 * A step a hint names that the page can take itself: the owner's rule is that a warning which says what to do offers the
 * button that does it. `OpenSetting` is a setting the hint names without a value, which only a person can pick.
 */
export type HintAction = Data.TaggedEnum<{
  ConfigSet: { readonly key: string; readonly value: string }
  PluginEnable: { readonly plugin: string }
  ServeRestart: {}
  OpenSetting: { readonly key: string }
}>
const HintAction = Data.taggedEnum<HintAction>()

const placeholder = /[<>]/u
const configSet = /`notre config set ([\w.-]+) ([^`\s]+)`/gu
const pluginEnable = /`notre plugins enable ([\w.@/-]+)`/gu
const serveRestart = /`notre serve --restart`/u
const builtinSetting = /\bset `?plugins\.builtin\.([\w-]+)\.config\.([\w-]+(?:\.[\w-]+)*)`?/gu

/** Every step `text` names that a button can take, in the order the text names them; placeholders (`<plugin>`) never count. */
const hintActions = (text: string): ReadonlyArray<HintAction> => {
  const found = [
    ...[...text.matchAll(configSet)].map(match => ({ at: match.index, action: HintAction.ConfigSet({ key: match[1] ?? '', value: match[2] ?? '' }) })),
    ...[...text.matchAll(pluginEnable)].map(match => ({ at: match.index, action: HintAction.PluginEnable({ plugin: match[1] ?? '' }) })),
    ...[...text.matchAll(builtinSetting)].map(match => ({ at: match.index, action: HintAction.OpenSetting({ key: `${match[1]}.${match[2]}` }) })),
    ...(serveRestart.test(text) ? [{ at: text.search(serveRestart), action: HintAction.ServeRestart() }] : []),
  ]
  return found
    .filter(each => !placeholder.test(JSON.stringify(each.action)))
    .toSorted((left, right) => left.at - right.at)
    .map(each => each.action)
}

const label = HintAction.$match({
  ConfigSet: action => `Set ${action.key}`,
  PluginEnable: action => `Enable ${action.plugin}`,
  ServeRestart: () => 'Restart server',
  OpenSetting: action => `Open ${action.key}`,
})

const jsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** A hint's value as the CLI reads it: JSON when it parses (`false`, `"brave"`), else the bare word. */
const decodeValue = (value: string): Schema.Json => Option.getOrElse(jsonValue(value), () => value)

/**
 * Takes the step through the operation the hint's CLI command runs, so grants and guards are the same ones. Opening a
 * setting is the page's (`PluginNeeds.setUp`), never the server's: it yields nothing here.
 */
const run = (client: Client, action: HintAction): Effect.Effect<void, unknown> =>
  HintAction.$match(action, {
    ConfigSet: each => Effect.asVoid(client.invokeById('config.set', { key: each.key, value: decodeValue(each.value) })),
    PluginEnable: each => Effect.asVoid(client.invokeById('plugins.enable', { id: each.plugin })),
    ServeRestart: () => Effect.asVoid(client.invokeById('serve.restart', {})),
    OpenSetting: () => Effect.void,
  })

const touchTarget = { minHeight: '44px' } as const

const styles = {
  base: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    margin: 0,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderRadius: 'md',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  warning: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  danger: css.class({ backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  text: css.class({ margin: 0 }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', phone: { '& button': touchTarget }, touch: { '& button': touchTarget } }),
}

export interface NoticeAction<M> {
  readonly label: string
  readonly onPress: M
  /** The step that fixes it; at most one per notice. The rest are secondary. */
  readonly primary?: boolean
  /** Running: disabled, and the label says so (`Turning on…`). */
  readonly busyLabel?: string | undefined
}

interface NoticeOptions<M> {
  readonly tone: 'warning' | 'danger'
  /** What is wrong, one line; backticks are code. */
  readonly text: string
  /** The buttons that fix it. A notice whose text names a step and offers none breaks the owner's rule (`hintActions`). */
  readonly actions: ReadonlyArray<NoticeAction<M>>
  /** One of the actions is running: all are disabled. */
  readonly busy?: boolean
  /** The attribute tests and the shell find this notice by (`data-notice="insecure-origin"`). */
  readonly marker: string
}

const view = <M>(h: Html.H<M>, options: NoticeOptions<M>) =>
  h.div
    .attr('role', options.tone === 'danger' ? 'alert' : 'status')
    .attr('data-notice', options.marker)
    .attr('data-notice-tone', options.tone)
    .class(styles.base, styles[options.tone])
    .children(
      h.p.class(styles.text).children(...PanelParts.inlineCode(h, options.text)),
      options.actions.length === 0
        ? []
        : h.div.class(styles.actions).children(
            ...options.actions.map(action =>
              Button(h, { props: { type: 'button', disabled: options.busy === true }, onPress: action.onPress })
                .attr('data-notice-action', action.label)
                .attr('aria-busy', options.busy === true && action.busyLabel !== undefined ? 'true' : undefined)
                .class(action.primary === true ? buttonClasses.primarySm : buttonClasses.secondarySm)
                .children(options.busy === true && action.busyLabel !== undefined ? action.busyLabel : action.label),
            ),
          ),
    )

/** A warning or error with the one-click steps that fix it (ui-kit `notice`): read a hint's steps, draw them, take one. */
export const Notice = { view, hintActions, label, run, HintAction } as const
