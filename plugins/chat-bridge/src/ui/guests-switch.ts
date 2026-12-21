import type { Html } from '@effect/ui/html'
import { PanelParts } from '@notrecode/web-plugin/panel'
import type { ChatGuestRights } from '../contracts.ts'

/** What an admitted Discord guest may do, in the words the card and Settings say it. */
export const guestWords = { comment: 'comment', queue: 'ask the agent' } as const

/**
 * Multiplayer M50: the one switch for a mirrored thread's Discord guests, the same three choices in the thread's card and
 * in Settings › Chat bridge. A radiogroup (Off · Comment · Ask the agent) whose segments are 44px on a phone or a touch
 * screen; each says in its tip what a guest's post becomes. Drawn only for a caller `chatBridge.thread` says may flip
 * it, so nobody meets a control the members guard would refuse.
 */
export const guestsSwitch = <M>(h: Html.H<M>, options: { readonly value: ChatGuestRights; readonly onPick: (rights: ChatGuestRights) => M }) =>
  PanelParts.segmented(h, {
    label: 'Discord guests',
    value: options.value,
    choice: true,
    marker: 'data-chat-guests-pick',
    options: [
      { value: 'off', label: 'Off', tip: 'Posts from people who may not prompt stay plain lines; revoke an admitted guest in Share' },
      { value: 'comment', label: 'Comment', tip: 'Each person’s post becomes a comment on the latest message, as a guest of this thread only' },
      { value: 'queue', label: 'Ask the agent', tip: 'Each person’s post is a message the agent answers in the same Discord thread' },
    ],
    onPick: rights => options.onPick(rights === 'comment' || rights === 'queue' ? rights : 'off'),
  })

/** The line beside the switch, or alone when the caller may not change it. */
export const guestsSentence = (rights: ChatGuestRights) =>
  rights === 'off' ? 'Discord guests are off' : `People in the Discord thread can ${guestWords[rights]} here as guests`
