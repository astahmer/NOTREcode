import { Result, Schema } from 'effect'
import { keyBindings } from './keys.ts'
import { DockSide, DropTarget } from '@notrecode/runtime-contracts/layout'
import { Params } from './ui/body.ts'
import { GroupAction, KeyCommand, LayoutMessage as Message } from './ui/model.ts'

/**
 * What a user can do to the layout, as data: each action is a name, a Schema input and the layout Messages it sends,
 * so an agent drives the layout exactly as a click or a key would (the shell lifts them into its own Message and the
 * WebMCP bridge registers each as `page.<name>`, plugins/webmcp). Same shape as `PageAction` in
 * `@notrecode/webmcp/contracts`, declared here so the layout does not depend on that plugin. The keyboard commands come
 * from `keyBindings`, so a command added there is an action without another declaration.
 */
export interface LayoutAction {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: Schema.Top
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly messages: (input: Schema.Json) => ReadonlyArray<Message> | string
}

const action = <S extends Schema.Top & Schema.ConstraintDecoder<unknown>>(options: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: S
  readonly messages: (input: S['Type']) => ReadonlyArray<Message>
}): LayoutAction => {
  const decode = Schema.decodeUnknownResult(options.input)
  return {
    name: options.name,
    title: options.title,
    description: options.description,
    input: options.input,
    messages: input => Result.match(decode(input), { onFailure: error => error.message, onSuccess: options.messages }),
  }
}

const PanelId = Schema.String.annotate({ description: 'A panel id from page.state (`p1`, `p2`…).' })
const GroupId = Schema.String.annotate({ description: 'A group id from page.state (`g1`, `g2`…).' })

const commandList = keyBindings.map(binding => `\`${binding.command}\` (${binding.title}, ${binding.keys})`).join(', ')

export const layoutActions: ReadonlyArray<LayoutAction> = [
  action({
    name: 'layout.open',
    title: 'Open a panel',
    description:
      'Opens a panel of a registered kind (page.state lists them: `thread` with `params.threadId`, `usage`, `traces`, plugin kinds) in the focused group, or focuses it when that instance is already open. `to` places it (a tab position, a group edge, the layout edge, floating, a dock); `replace: true` shows it in the focused panel of the same kind instead of a new tab.',
    input: Schema.Struct({
      kind: Schema.String,
      params: Schema.optionalKey(Params),
      title: Schema.optionalKey(Schema.String),
      to: Schema.optionalKey(DropTarget),
      replace: Schema.optionalKey(Schema.Boolean),
    }),
    messages: input => [
      Message.OpenedPanel({
        kind: input.kind,
        params: input.params ?? {},
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.to === undefined ? {} : { to: input.to }),
        ...(input.replace === undefined ? {} : { replace: input.replace }),
      }),
    ],
  }),
  action({
    name: 'layout.move',
    title: 'Move a panel',
    description:
      'Moves an open panel to a place in the layout, as dragging its tab there does: `{ _tag: "Tab", group, index }` a strip position, `{ _tag: "Center", group }` the end of a group, `{ _tag: "Edge", group, edge }` a split, `{ _tag: "Root", edge }` the layout edge, `{ _tag: "Dock", side, index }` a sidebar rail, `{ _tag: "DockEdge", side, edge: "top" | "bottom" }` a sidebar\'s half (a second group stacked there, or the group already on it), `{ _tag: "Float", rect }`. With `copy: true` the panel stays and a second instance of its kind opens there, as a ⌘- or Ctrl-drag does (a thread, one tab per thread, is only shown).',
    input: Schema.Struct({ panel: PanelId, to: DropTarget, copy: Schema.optionalKey(Schema.Boolean) }),
    messages: input => [Message.MovedPanel(input.copy === true ? { panel: input.panel, to: input.to, copy: true } : { panel: input.panel, to: input.to })],
  }),
  action({
    name: 'layout.dock.split',
    title: "Resize a sidebar's stacked groups",
    description:
      "Sets the share (0.15 to 0.85) of a sidebar's height its top group takes while two groups are stacked in it, as dragging the handle between them does.",
    input: Schema.Struct({ side: DockSide, split: Schema.Number }),
    messages: input => [Message.ResizedDockStack({ side: input.side, split: input.split })],
  }),
  action({
    name: 'layout.close',
    title: 'Close a panel',
    description: 'Closes one panel (its tab), as its close button does. A thread is not archived: it only leaves the layout.',
    input: Schema.Struct({ panel: PanelId }),
    messages: input => [Message.ClosedTab({ panel: input.panel })],
  }),
  action({
    name: 'layout.activate',
    title: 'Show a panel',
    description: 'Selects a panel in its group and focuses that group, as clicking its tab does.',
    input: Schema.Struct({ panel: PanelId }),
    messages: input => [Message.ActivatedTab({ panel: input.panel })],
  }),
  action({
    name: 'layout.focusGroup',
    title: 'Focus a group',
    description: 'Makes a group the focused one: where the next panel opens and the commands apply.',
    input: Schema.Struct({ group: GroupId }),
    messages: input => [Message.FocusedGroup({ group: input.group })],
  }),
  action({
    name: 'layout.command',
    title: 'Run a layout command',
    description: `Runs a keyboard command on the focused group, or on \`panel\` (selected and focused first): ${commandList}.`,
    input: Schema.Struct({ command: KeyCommand, panel: Schema.optionalKey(PanelId) }),
    messages: input => [...(input.panel === undefined ? [] : [Message.ActivatedTab({ panel: input.panel })]), Message.Pressed({ command: input.command })],
  }),
  action({
    name: 'layout.group',
    title: 'Act on a group',
    description:
      "Runs one of a group's menu actions: `splitRight`, `splitDown`, `float`, `dock`, `maximize`, `close` (closes every panel in it), `toLeft` / `toRight` (move its tab into a side dock), `toMain`.",
    input: Schema.Struct({ group: GroupId, action: GroupAction }),
    messages: input => [Message.ChoseGroupAction({ group: input.group, action: input.action })],
  }),
  action({
    name: 'layout.menu',
    title: 'Open or close a layout menu',
    description:
      "Opens one of the layout's menus, as its button does: `tabs:phone` (a phone's More panels list), `tabs:<group>` (a group's All tabs list), `menu:<group>` (a group's actions). Naming the open one, or `null`, closes it. `page.state` reports the open one as `layout.menu`.",
    input: Schema.Struct({ menu: Schema.NullOr(Schema.String) }),
    messages: input => [Message.ToggledMenu({ menu: input.menu })],
  }),
]
