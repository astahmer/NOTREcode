import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { ChatChannel } from '../src/contracts.ts'
import { AddChannels, ChannelsMessage, ChannelsNoDeps, LoadAvailable, LoadChannels, RemoveChannel, SetChannel, SetThreadGuests } from '../src/ui/channels.ts'
import { chatBridgeSettingsSection } from '../src/ui-metadata.ts'

const channel = (input: Partial<ChatChannel> & { readonly channel: string; readonly name: string }): ChatChannel => ({
  channel: input.channel,
  guild: input.guild ?? 'g-1',
  name: input.name,
  guildName: input.guildName ?? 'Notrecode',
  profile: input.profile ?? null,
  mode: input.mode ?? 'threads',
  project: null,
  configured: input.configured ?? false,
  addedBy: null,
  addedAt: null,
})

const picker = 'chat-channels-picker'
const configured = channel({ channel: 'c-1', name: 'notrebot', configured: true })
const links = channel({ channel: 'c-2', name: 'links' })

/**
 * Settings › Chat bridge, one assertion per behaviour: the section is contributed; the list shows each channel with its
 * profile and mode, the configured one without Remove; Add channels reads what the bot can see, grouped by server,
 * offers only channels not added yet and adds every pick in one call; changing a mode or removing a channel is one
 * operation, after which the row shows what the bridge stored.
 */
describe('Settings › Chat bridge', () => {
  it('contributes its section as an island from the plugin’s own module', () => {
    assert.strictEqual(chatBridgeSettingsSection._tag, 'SettingsSection')
    assert.deepStrictEqual(chatBridgeSettingsSection.source, { _tag: 'Island', module: '@notrecode/chat-bridge/ui/channels' })
  })

  it.effect('lists the channels with their profile and mode; the configured one cannot be removed here', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ChannelsNoDeps, {})
      s.expectExact(LoadChannels.make())
      s.resolve(
        LoadChannels,
        ChannelsMessage.Loaded({ channels: [configured, { ...links, profile: 'scout', mode: 'links' }], profiles: ['didi', 'scout'], available: null }),
      )
      s.expect(Locator.attr('data-chat-channel', 'c-1')).toExist()
      s.expect(Locator.attr('data-chat-channel-remove', 'c-1')).toBeAbsent()
      s.expect(Locator.attr('data-chat-channel-remove', 'c-2')).toExist()
      s.childEmit(SelectField, 'profile-c-2', SelectFieldEvents.Changed({ value: 'didi' }))
      s.expectExact(SetChannel.make({ channel: 'c-2', profile: 'didi' }))
      s.resolve(SetChannel, ChannelsMessage.Changed({ channels: [configured, { ...links, profile: 'didi', mode: 'links' }] }))
      s.expect(Locator.inside(Locator.attr('data-chat-channel', 'c-2'), Locator.attr('data-chat-channel-mode', 'links'))).toHaveAttribute(
        'aria-pressed',
        'true',
      )
    }),
  )

  it.effect('Add channels offers what the bot can see, grouped by server, and adds every pick in one call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ChannelsNoDeps, {})
      s.resolve(LoadChannels, ChannelsMessage.Loaded({ channels: [configured], profiles: ['didi'], available: null }))
      s.childEmit(Combobox, picker, ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
      s.expectExact(LoadAvailable.make())
      s.resolve(
        LoadAvailable,
        ChannelsMessage.LoadedAvailable({
          channels: [
            { channel: 'c-1', name: 'notrebot', guild: 'g-1', guildName: 'Notrecode', added: true },
            { channel: 'c-2', name: 'links', guild: 'g-1', guildName: 'Notrecode', added: false },
            { channel: 'c-9', name: 'general', guild: 'g-9', guildName: 'Friends', added: false },
          ],
        }),
      )
      s.expect(Locator.attr('data-chat-channels', 'confirm')).toHaveAttribute('disabled', '')
      // The kit asks for the whole selection; an already-added channel never joins it.
      s.childEmit(Combobox, picker, ComboboxEvents.Picked({ value: ['c-2', 'c-9', 'c-1'], reason: 'item-press' }))
      s.expect(Locator.attr('data-chat-channels', 'confirm')).toHaveText('Add 2 channels')
      s.click(Locator.attr('data-chat-channels', 'confirm'))
      s.expectExact(AddChannels.make({ channels: ['c-2', 'c-9'] }))
      s.resolve(AddChannels, ChannelsMessage.Changed({ channels: [configured, links, channel({ channel: 'c-9', name: 'general', guildName: 'Friends' })] }))
      s.expect(Locator.attr('data-chat-channel', 'c-9')).toExist()
    }),
  )

  it.effect('changing a mode and removing a channel each run one operation and show what the bridge stored', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ChannelsNoDeps, {})
      s.resolve(LoadChannels, ChannelsMessage.Loaded({ channels: [configured, links], profiles: ['didi'], available: null }))
      s.click(Locator.inside(Locator.attr('data-chat-channel', 'c-2'), Locator.attr('data-chat-channel-mode', 'links')))
      s.expectExact(SetChannel.make({ channel: 'c-2', mode: 'links' }))
      s.resolve(SetChannel, ChannelsMessage.Changed({ channels: [configured, { ...links, mode: 'links' }] }))
      s.click(Locator.attr('data-chat-channel-remove', 'c-2'))
      s.expectExact(RemoveChannel.make({ channel: 'c-2' }))
      s.resolve(RemoveChannel, ChannelsMessage.Changed({ channels: [configured] }))
      s.expect(Locator.attr('data-chat-channel', 'c-2')).toBeAbsent()
    }),
  )

  it.effect('Discord guests lists the mirrored threads with the same switch as their card; a thread the person may not change shows only its setting', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ChannelsNoDeps, {})
      s.resolve(
        LoadChannels,
        ChannelsMessage.Loaded({
          channels: [configured],
          profiles: [],
          available: null,
          guests: [
            { thread: 't1', name: 'Parser bug', guests: 'off', switchable: true },
            { thread: 't2', name: 'Release notes', guests: 'comment', switchable: false },
          ],
        }),
      )
      const first = Locator.attr('data-chat-guest-thread', 't1')
      s.expect(Locator.inside(first, Locator.attr('data-chat-guests-pick', 'off'))).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.inside(Locator.attr('data-chat-guest-thread', 't2'), Locator.attr('data-chat-guests-pick', 'off'))).toBeAbsent()
      s.expect(Locator.attr('data-chat-guest-thread', 't2')).toHaveText(/comment here as guests/u)
      s.click(Locator.inside(first, Locator.attr('data-chat-guests-pick', 'comment')))
      s.expectExact(SetThreadGuests.make({ thread: 't1', rights: 'comment' }))
      s.resolve(SetThreadGuests, ChannelsMessage.GuestsChanged({ thread: 't1', rights: 'comment' }))
      s.expect(Locator.inside(first, Locator.attr('data-chat-guests-pick', 'comment'))).toHaveAttribute('aria-checked', 'true')
    }),
  )

  it.effect('draws no Discord guests section when no mirrored thread has guests this person could see or change', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ChannelsNoDeps, {})
      s.resolve(LoadChannels, ChannelsMessage.Loaded({ channels: [configured], profiles: [], available: null, guests: [] }))
      s.expect(Locator.attr('data-chat-guest-threads', '')).toBeAbsent()
    }),
  )
})
