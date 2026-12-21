import type { Html } from '@effect/ui/html'
import { PanelParts } from '@notrecode/web-plugin/panel'
import type { ChatGuestRights } from '../contracts.ts'

/** What an admitted chat guest may do, in the words the card and Settings say it. */
export const guestWords = { comment: 'comment', queue: 'ask the agent' } as const

/** The chat platform a mirrored thread lives on, as the card and Settings name it (M57). */
export class ChatPlatform {
  /**
   * `chatBridge.thread`'s `platform`, capitalized. A server built before M57 says nothing, and every such server
   * bridged Discord, so that is the fallback.
   */
  static readonly label = (platform: string | undefined) =>
    platform === undefined || platform === '' || platform === 'none' ? 'Discord' : `${platform.slice(0, 1).toUpperCase()}${platform.slice(1)}`
}

/**
 * Multiplayer M50: the one switch for a mirrored thread's chat guests (Discord's, or Slack's since M57), the same three choices in the thread's card and
 * in Settings › Chat bridge. A radiogroup (Off · Comment · Ask the agent) whose segments are 44px on a phone or a touch
 * screen; each says in its tip what a guest's post becomes. Drawn only for a caller `chatBridge.thread` says may flip
 * it, so nobody meets a control the members guard would refuse.
 */
export const guestsSwitch = <M>(
  h: Html.H<M>,
  options: { readonly value: ChatGuestRights; readonly onPick: (rights: ChatGuestRights) => M; readonly platform?: string | undefined },
) =>
  PanelParts.segmented(h, {
    label: `${ChatPlatform.label(options.platform)} guests`,
    value: options.value,
    choice: true,
    marker: 'data-chat-guests-pick',
    options: [
      { value: 'off', label: 'Off', tip: 'Posts from people who may not prompt stay plain lines; revoke an admitted guest in Share' },
      { value: 'comment', label: 'Comment', tip: 'Each person’s post becomes a comment on the latest message, as a guest of this thread only' },
      {
        value: 'queue',
        label: 'Ask the agent',
        tip: `Each person’s post is a message the agent answers in the same ${ChatPlatform.label(options.platform)} thread`,
      },
    ],
    onPick: rights => options.onPick(rights === 'comment' || rights === 'queue' ? rights : 'off'),
  })

/** The line beside the switch, or alone when the caller may not change it. */
export const guestsSentence = (rights: ChatGuestRights, platform?: string) =>
  rights === 'off'
    ? `${ChatPlatform.label(platform)} guests are off`
    : `People in the ${ChatPlatform.label(platform)} thread can ${guestWords[rights]} here as guests`
