import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { agentsList } from '@notrecode/agent-loop/contracts'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import {
  ChatChannel,
  ChatChannelMode,
  ChatChannelOption,
  ChatGuestRights,
  chatBridgeBindings,
  chatBridgeChannelsAdd,
  chatBridgeChannelsAvailable,
  chatBridgeChannelsList,
  chatBridgeChannelsRemove,
  chatBridgeChannelsSet,
  chatBridgeGuests,
  chatBridgeThread,
} from '../contracts.ts'
import { guestsSentence, guestsSwitch, ChatPlatform } from './guests-switch.ts'

/**
 * Settings › Chat bridge: the channels the bot listens in, each with its agent profile and mode, and Add channels; then
 * Discord guests (M50), the newest mirrored threads each with the same switch as the thread's own card.
 * Slack's and Linear's "Add to channel" picker: one searchable list of what the bot can see, grouped by server,
 * several picks, one Add; Raycast's filter-as-you-type and Enter to toggle. Every read and write is a chatBridge
 * operation through the page's own connection.
 */
const Offered = Schema.Struct({ ...ChatChannelOption.fields, added: Schema.Boolean })
type Offered = typeof Offered.Type

/**
 * One mirrored thread under Discord guests (M50): what its guests may do and whether this person may change it. Only
 * threads someone could act on are listed — switchable, or guests already on — so a viewer sees no dead controls.
 */
export const GuestThread = Schema.Struct({
  thread: Schema.String,
  name: Schema.String,
  guests: ChatGuestRights,
  switchable: Schema.Boolean,
  /** The platform the thread is bridged to (M57), so the section names Slack's guests as Slack's. */
  platform: Schema.optionalKey(Schema.String),
})
export type GuestThread = typeof GuestThread.Type

/** The newest mirrored threads Settings lists under Discord guests; older ones keep the switch in their own card. */
const guestThreadsShown = 20

export const ChannelsMessage = UiSchema.TaggedEnum({
  Loaded: {
    channels: Schema.Array(ChatChannel),
    profiles: Schema.Array(Schema.String),
    available: Schema.NullOr(Schema.Array(Offered)),
    guests: Schema.optionalKey(Schema.Array(GuestThread)),
  },
  LoadedAvailable: { channels: Schema.Array(Offered) },
  Toggled: { open: Schema.Boolean },
  Typed: { value: Schema.String },
  Picked: { values: Schema.Array(Schema.String) },
  PressedAdd: {},
  Changed: { channels: Schema.Array(ChatChannel) },
  PressedRemove: { channel: Schema.String },
  PickedProfile: { channel: Schema.String, profile: Schema.String },
  PickedMode: { channel: Schema.String, mode: ChatChannelMode },
  PickedGuests: { thread: Schema.String, rights: ChatGuestRights },
  GuestsChanged: { thread: Schema.String, rights: ChatGuestRights },
  Failed: { message: Schema.String },
})

const failed = (error: unknown) => ChannelsMessage.Failed({ message: describeError(error) })

/**
 * The newest mirrored threads with their guest setting, read per thread so each says whether this caller may flip it.
 * A thread whose state cannot be read is left out; no list at all is no section, never a failed Settings page.
 */
const guestThreads = (client: KernelClient['Service']) =>
  client.invoke(chatBridgeBindings, {}).pipe(
    Effect.map(result => [...result.bindings].sort((a, b) => b.createdAt - a.createdAt).slice(0, guestThreadsShown)),
    Effect.flatMap(bindings =>
      Effect.forEach(
        bindings,
        binding =>
          client.invoke(chatBridgeThread, { thread: binding.thread }).pipe(
            Effect.map(state => [
              {
                thread: binding.thread,
                name: binding.name,
                guests: state.guests ?? 'off',
                switchable: state.guestsSwitch === true,
                ...(state.platform === undefined ? {} : { platform: state.platform }),
              },
            ]),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 4 },
      ),
    ),
    Effect.map(rows => rows.flat().filter(row => row.switchable || row.guests !== 'off')),
    Effect.orElseSucceed((): ReadonlyArray<GuestThread> => []),
  )

export class LoadChannels extends Command.Service<LoadChannels>()('chat-channels/Load', { args: {}, success: ChannelsMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => () =>
        Effect.all([
          client.invoke(chatBridgeChannelsList, {}),
          client.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => [])),
          // The names the platform gives the channels, for a configured channel nobody added here; unreachable is fine.
          client.invoke(chatBridgeChannelsAvailable, {}).pipe(
            Effect.map(result => result.channels),
            Effect.orElseSucceed(() => null),
          ),
          guestThreads(client),
        ]).pipe(
          Effect.match({
            onFailure: failed,
            onSuccess: ([listed, agents, available, guests]) =>
              ChannelsMessage.Loaded({ channels: listed.channels, profiles: agents.map(agent => agent.id), available, guests }),
          }),
        ),
    ),
  )
}

export class LoadAvailable extends Command.Service<LoadAvailable>()('chat-channels/Available', { args: {}, success: ChannelsMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => () =>
        client
          .invoke(chatBridgeChannelsAvailable, {})
          .pipe(Effect.match({ onFailure: failed, onSuccess: result => ChannelsMessage.LoadedAvailable({ channels: result.channels }) })),
    ),
  )
}

export class AddChannels extends Command.Service<AddChannels>()('chat-channels/Add', {
  args: { channels: Schema.Array(Schema.String) },
  success: ChannelsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        client
          .invoke(chatBridgeChannelsAdd, { channels: input.channels })
          .pipe(Effect.match({ onFailure: failed, onSuccess: result => ChannelsMessage.Changed({ channels: result.channels }) })),
    ),
  )
}

/** One write, then the list again: the row shows what the bridge stored, never what the page guessed. */
const writeThenList = <E>(client: KernelClient['Service'], write: Effect.Effect<unknown, E>) =>
  write.pipe(
    Effect.andThen(client.invoke(chatBridgeChannelsList, {})),
    Effect.match({ onFailure: failed, onSuccess: result => ChannelsMessage.Changed({ channels: result.channels }) }),
  )

export class RemoveChannel extends Command.Service<RemoveChannel>()('chat-channels/Remove', {
  args: { channel: Schema.String },
  success: ChannelsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(KernelClient, client => input => writeThenList(client, client.invoke(chatBridgeChannelsRemove, { channels: [input.channel], confirm: true }))),
  )
}

export class SetChannel extends Command.Service<SetChannel>()('chat-channels/Set', {
  args: { channel: Schema.String, profile: Schema.optionalKey(Schema.String), mode: Schema.optionalKey(ChatChannelMode) },
  success: ChannelsMessage,
}) {
  static readonly layer = this.toLayer(Effect.map(KernelClient, client => input => writeThenList(client, client.invoke(chatBridgeChannelsSet, input))))
}

/** Sets one mirrored thread's Discord guests from Settings, the same `chatBridge.guests` the thread's card calls. */
export class SetThreadGuests extends Command.Service<SetThreadGuests>()('chat-channels/Guests', {
  args: { thread: Schema.String, rights: ChatGuestRights },
  success: ChannelsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        client
          .invoke(chatBridgeGuests, input)
          .pipe(Effect.match({ onFailure: failed, onSuccess: result => ChannelsMessage.GuestsChanged({ thread: result.thread, rights: result.rights }) })),
    ),
  )
}

const Model = Schema.Struct({
  guests: Schema.Array(GuestThread),
  channels: Schema.NullOr(Schema.Array(ChatChannel)),
  profiles: Schema.Array(Schema.String),
  available: Schema.NullOr(Schema.Array(Offered)),
  open: Schema.Boolean,
  query: Schema.String,
  picked: Schema.Array(Schema.String),
  busy: Schema.Boolean,
  error: Schema.String,
})

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  toolbar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  count: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  rows: css.class({
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 180px max-content 88px',
    alignItems: 'center',
    gap: 1,
    paddingInline: 1.5,
    paddingBlock: 1,
    '&:not(:first-child)': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) max-content', rowGap: 1 },
  }),
  name: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  channel: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  server: css.class({ fontSize: 'xs', color: 'fg-subtle' }),
  profile: css.class({ minWidth: 0, phone: { gridColumn: '1 / -1' } }),
  configured: css.class({ fontSize: 'xs', color: 'fg-subtle', textAlign: 'center' }),
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    width: '360px',
    maxHeight: 'min(440px, var(--available-height, 440px))',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      maxHeight: '80dvh',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      paddingBottom: 1.5,
    },
  }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'lg' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  heading: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: '44px' },
  }),
  check: css.class({ flex: 'none', width: '16px', display: 'flex', color: 'fg-muted' }),
  entryLabel: css.class({ flex: 1, minWidth: 0 }),
  entryNote: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs' }),
  footer: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, paddingInline: 0.75, paddingTop: 0.5 }),
  note: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'sm' }),
  guestSection: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  guestTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  guestRow: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    paddingInline: 1.5,
    paddingBlock: 1,
    '&:not(:first-child)': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  guestName: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 200px' }),
}

const modeOptions = [
  { value: 'threads', label: 'Threads' },
  { value: 'links', label: 'Links' },
] as const

const Def = Html.component({ name: 'ChatBridgeChannels', model: Model, message: ChannelsMessage, events: IslandEvents })

export const ChannelsNoDeps = Def.make({
  init: $ =>
    $.set({ guests: [], channels: null, profiles: [], available: null, open: false, query: '', picked: [], busy: false, error: '' }).run(LoadChannels.make()),
  update: {
    Loaded: ($, { channels, profiles, available, guests }) => $.evolve({ channels, profiles, available, guests: guests ?? [] }),
    LoadedAvailable: ($, { channels }) => $.evolve({ available: channels }),
    Toggled: ($, { open }) => {
      if (!open) return $.evolve({ open, query: '', picked: [] })
      return $.model.open ? $ : $.evolve({ open, query: '', picked: [], error: '' }).run(LoadAvailable.make())
    },
    Typed: ($, { value }) => $.evolve({ query: value }),
    Picked: ($, { values }) => $.evolve({ picked: values.filter(value => $.model.available?.some(each => each.channel === value && !each.added) === true) }),
    PressedAdd: $ =>
      $.model.busy || $.model.picked.length === 0 ? $ : $.evolve({ busy: true, error: '' }).run(AddChannels.make({ channels: $.model.picked })),
    Changed: ($, { channels }) => $.evolve({ channels, busy: false, open: false, picked: [], query: '' }),
    PressedRemove: ($, { channel }) => ($.model.busy ? $ : $.evolve({ busy: true, error: '' }).run(RemoveChannel.make({ channel }))),
    PickedProfile: ($, { channel, profile }) => $.evolve({ busy: true, error: '' }).run(SetChannel.make({ channel, profile })),
    PickedMode: ($, { channel, mode }) => $.evolve({ busy: true, error: '' }).run(SetChannel.make({ channel, mode })),
    PickedGuests: ($, { thread, rights }) =>
      $.model.busy || $.model.guests.some(row => row.thread === thread && row.guests === rights)
        ? $
        : $.evolve({ busy: true, error: '' }).run(SetThreadGuests.make({ thread, rights })),
    GuestsChanged: ($, { thread, rights }) =>
      $.evolve({ busy: false, guests: $.model.guests.map(row => (row.thread === thread ? { ...row, guests: rights } : row)) }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const channels = model.channels
    const available = model.available ?? []
    const items = available.map(each => ({ value: each.channel, label: `#${each.name}`, group: each.guildName, disabled: each.added }))
    const picker = Combobox(h, {
      key: 'chat-channels-picker',
      props: {
        open: model.open,
        inputValue: model.query,
        items,
        multiple: true,
        value: [...model.picked],
        inputInPopup: true,
        autoHighlight: true,
        id: 'chat-channels-add',
        side: 'bottom',
        align: 'end',
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => ChannelsMessage.Toggled({ open: true }),
        RequestedClose: ({ reason }) => (reason === 'none' ? undefined : ChannelsMessage.Toggled({ open: false })),
        Picked: ({ value }) => ChannelsMessage.Picked({ values: Array.isArray(value) ? value : typeof value === 'string' ? [value] : [] }),
        RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? ChannelsMessage.Typed({ value: inputValue }) : undefined),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: combobox =>
        h.span.children(
          combobox
            .trigger(h.button)
            .attr('type', 'button')
            .attr('data-chat-channels', 'add')
            .class(buttonClasses.secondarySm)
            .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true'), 'Add channels'),
          combobox.positioner(h.div.class(styles.positioner)).children(
            combobox
              .popup(h.div.class(styles.popup))
              .attr('data-chat-channels-picker', '')
              .children(
                combobox
                  .input(h.input)
                  .attr('aria-label', 'Search channels')
                  .attr('placeholder', 'Search channels…')
                  .attr('autocomplete', 'off')
                  .attr('spellcheck', 'false')
                  .class(styles.search),
                combobox.list(h.div.class(styles.list)).children(
                  ...combobox.groups.map(group =>
                    combobox.group({ element: h.div, group: group.key ?? '' }).children(
                      combobox
                        .groupLabel({ element: h.div, group: group.key ?? '' })
                        .class(styles.heading)
                        .children(group.key ?? ''),
                      ...group.items.map(item =>
                        combobox
                          .item({ element: h.div, value: item.value })
                          .class(styles.entry)
                          .attr('data-chat-channel-option', item.value)
                          .children(
                            h.span
                              .class(styles.check)
                              .children(
                                (item.disabled === true || model.picked.includes(item.value)) && h.span.class(iconMasks.check).attr('aria-hidden', 'true'),
                              ),
                            h.span.class(classes(styles.entryLabel, truncate)).children(item.label),
                            item.disabled === true && h.span.class(styles.entryNote).children('Added'),
                          ),
                      ),
                    ),
                  ),
                ),
                model.available === null
                  ? h.p.class(styles.note).children('Reading the channels the bot can see…')
                  : combobox
                      .empty(h.div)
                      .children(h.p.class(styles.note).children(available.length === 0 ? 'The bot can post in no channel yet.' : 'No channel matches.')),
                h.div.class(styles.footer).children(
                  h.span.class(styles.count).children(model.picked.length === 0 ? '' : `${model.picked.length} picked`),
                  h.button
                    .attr('type', 'button')
                    .attr('data-chat-channels', 'confirm')
                    .attr('disabled', model.picked.length === 0 || model.busy ? '' : undefined)
                    .class(buttonClasses.primarySm)
                    .on('click', ChannelsMessage.PressedAdd())
                    .children(model.picked.length <= 1 ? 'Add channel' : `Add ${model.picked.length} channels`),
                ),
              ),
          ),
        ),
    })
    const profileOptions = [{ value: '', label: 'Default profile' }, ...model.profiles.map(profile => ({ value: profile, label: profile }))]
    const named = (channel: ChatChannel) => available.find(each => each.channel === channel.channel)
    const rowView = (channel: ChatChannel) =>
      h.div
        .key(channel.channel)
        .class(styles.row)
        .attr('data-chat-channel', channel.channel)
        .children(
          h.div
            .class(styles.name)
            .children(
              h.span.class(classes(styles.channel, truncate)).children(`#${named(channel)?.name ?? channel.name}`),
              h.span.class(classes(styles.server, truncate)).children(named(channel)?.guildName ?? channel.guildName),
            ),
          h.div.class(styles.profile).children(
            SelectField(h, {
              key: `profile-${channel.channel}`,
              props: {
                id: `chat-channel-profile-${channel.channel}`,
                label: 'Agent profile',
                value: channel.profile ?? '',
                placeholder: 'Default profile',
                options: profileOptions,
                wide: true,
              },
              onEmit: event => ChannelsMessage.PickedProfile({ channel: channel.channel, profile: event.value }),
            }),
          ),
          PanelParts.segmented(h, {
            label: 'Mode',
            value: channel.mode,
            options: modeOptions,
            marker: 'data-chat-channel-mode',
            onPick: mode => ChannelsMessage.PickedMode({ channel: channel.channel, mode: mode === 'links' ? 'links' : 'threads' }),
          }),
          channel.configured
            ? h.span.class(styles.configured).attr('data-tip', 'Set in chat-bridge.discordChannel').children('Configured')
            : h.button
                .attr('type', 'button')
                .attr('aria-label', `Remove #${channel.name}`)
                .attr('data-chat-channel-remove', channel.channel)
                .class(buttonClasses.ghostSm)
                .on('click', ChannelsMessage.PressedRemove({ channel: channel.channel }))
                .children('Remove'),
        )
    return h.div
      .class(styles.root)
      .attr('data-chat-channels', channels === null ? 'loading' : 'ready')
      .children(
        h.div
          .class(styles.toolbar)
          .children(
            h.span.class(styles.count).children(channels === null ? '' : `${channels.length} ${channels.length === 1 ? 'channel' : 'channels'}`),
            picker,
          ),
        channels === null
          ? PanelParts.loading(h, { label: 'Reading the channels…', rows: 2 })
          : channels.length === 0
            ? PanelParts.empty(h, { title: 'The bot listens in no channel', icon: iconMasks.chat })
            : h.div.class(styles.rows).children(channels.map(rowView)),
        model.guests.length > 0 &&
          h.section
            .class(styles.guestSection)
            .attr('aria-label', `${ChatPlatform.label(model.guests[0]?.platform)} guests`)
            .attr('data-chat-guest-threads', '')
            .children(
              h.h3.class(styles.guestTitle).children(`${ChatPlatform.label(model.guests[0]?.platform)} guests`),
              h.div.class(styles.rows).children(
                model.guests.map(row =>
                  h.div
                    .key(row.thread)
                    .class(styles.guestRow)
                    .attr('data-chat-guest-thread', row.thread)
                    .children(
                      h.div
                        .class(styles.guestName)
                        .children(
                          h.span.class(classes(styles.channel, truncate)).children(row.name),
                          h.span.class(classes(styles.server, truncate)).children(guestsSentence(row.guests, row.platform)),
                        ),
                      row.switchable &&
                        guestsSwitch(h, {
                          value: row.guests,
                          platform: row.platform,
                          onPick: rights => ChannelsMessage.PickedGuests({ thread: row.thread, rights }),
                        }),
                    ),
                ),
              ),
            ),
        model.error !== '' && PanelParts.error(h, { message: model.error }),
      )
  },
})

export default {
  component: ChannelsNoDeps.pipe(
    Component.provide([LoadChannels.layer, LoadAvailable.layer, AddChannels.layer, RemoveChannel.layer, SetChannel.layer, SetThreadGuests.layer], {
      local: true,
    }),
  ),
  events: IslandEvents,
} satisfies IslandModule
