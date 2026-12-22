import { Component, Head } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { makeLayoutView } from '@notrecode/docklayout/ui/view'
import type { Effect } from 'effect'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { PageUrl } from '../url-state.ts'
import { makePluginContributions } from './plugin-contributions.ts'
import type { ShellRegistry } from './shell-layout.ts'
import { ShellMessage, ShellModel } from './shell-model.ts'
import { makeShellSubscriptions, type ShellSubscriptionOptions } from './shell-subscriptions.ts'
import type { PageActions } from '../shell-actions.ts'
import { makeShellActions, makeShellUpdate, shellCommands } from './shell-update.ts'
import { makeShellView } from './shell-view.ts'

/**
 * The shell as one Effect UI root component (`plans/30-effect-ui.md` §6): its Model is the composed one the
 * page's commands and the ui-control snapshot read, its parts are the thread panels, the layout and the small
 * children, and every view that was an island is a child. The entry mounts `ShellRoot` with the page's connection
 * (`KernelClient`) and layout store (`LayoutStore`); the root provides every Command it issues.
 */
export interface ShellRootOptions {
  /** The page's panel kinds and slot items (`shell-layout.ts` registers the shell's own; plugins register theirs). */
  readonly registry: ShellRegistry
  /** The shell actions (`shell-actions.ts`): the palette's page rows and WebMCP's `page.*` tools run through them. */
  readonly loadShellActions: Effect.Effect<PageActions>
  readonly pageAgent?: ShellSubscriptionOptions['pageAgent']
}

export const makeShellRoot = (options: ShellRootOptions) => {
  const shellActions = makeShellActions(options.loadShellActions)
  // The page's one dialog surface: the shell draws it and every child asks through it (`page-dialog.ts`).
  const shell = makeShellUpdate({ registry: options.registry, shellActions, dialogs: pageDialogs })
  const subscriptions = makeShellSubscriptions({
    shell,
    registry: options.registry,
    shellActions,
    loadPluginUi: makePluginContributions(options.registry),
    dialogs: pageDialogs,
    pageAgent: options.pageAgent,
  })
  const shellView = makeShellView({ registry: options.registry, shellActions, layoutView: makeLayoutView(options.registry) })
  const Shell = Html.component({ name: 'Shell', model: ShellModel, message: ShellMessage }).make({
    init: $ => {
      const started = shell.init(PageUrl.search())
      return $.set(started.model).run(...started.commands)
    },
    update: ($, message) => {
      const next = shell.update($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    subscriptions: $ => subscriptions($.model),
    head: $ => [Head.title(shellView.title($.model))],
    view: (h, model) => shellView.view(h, model),
  })
  return { ShellRoot: Shell.pipe(Component.provide(shellCommands)), shell }
}
