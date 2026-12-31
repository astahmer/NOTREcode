import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Pair a phone (owner round 9, dshfiles' sidebar QR): a one-time sign-in link to this server's web UI as a QR code a
 * phone's camera opens, minted through `web.signIn` on a person's press. The panel is this plugin's island, loaded only
 * when it is drawn.
 */
export const pairPhonePanel = {
  _tag: 'PanelKind',
  plugin: 'web-auth',
  id: 'pair-phone',
  title: 'Pair a phone',
  category: 'people',
  icon: 'qr',
  multiple: false,
  description: 'A one-time QR code that signs a phone in to this notrecode.',
  source: { _tag: 'Island', module: '@notrecode/web-auth/ui/pair-phone' },
} satisfies UiContribution

/**
 * Access requests: the people asking this server to let them in, each approved or refused by a person. Each pending
 * request is also an inbox notice (`web.access-request`), so the pill counts them again on every `inbox.changes` signal.
 */
export const accessRequestsPanel = {
  _tag: 'PanelKind',
  plugin: 'web-auth',
  id: 'access-requests',
  title: 'Access requests',
  category: 'people',
  icon: 'at',
  multiple: false,
  description: 'People asking to join, to approve or refuse.',
  badge: { operation: 'web.accessRequests', field: 'requests', watch: 'inbox.changes', watchSnapshot: false, watchOnly: { kind: 'web.access-request' } },
  source: { _tag: 'Island', module: '@notrecode/web-auth/ui/access-requests' },
} satisfies UiContribution

/**
 * The left rail foot's QR (DSH's footer: link, QR, settings): an island (`./ui/pair-phone-popover.ts`) whose popover
 * draws the code inline, as dshfiles' does, a row of the phone's menu. Rank 550: after the theme switch (500), right
 * before Settings (600).
 */
export const pairPhoneLauncher = {
  _tag: 'SlotItem',
  plugin: 'web-auth',
  slot: 'shell.rail-foot',
  id: 'pair-phone',
  title: 'Pair a phone',
  icon: 'qr',
  rank: 550,
  source: { _tag: 'Island', module: '@notrecode/web-auth/ui/pair-phone-popover' },
} satisfies UiContribution

/**
 * Settings › Sign-out timer: when this browser signs out, and the two ways to push it out (`web.extend`). Configured on
 * the server, so a Settings section; listed while web-auth is on.
 */
export const signOutTimerSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'web-auth',
  id: 'session',
  title: 'Sign-out timer',
  group: 'harness',
  category: 'people',
  icon: 'clock',
  keywords: 'session sign out expiry idle extend timer',
  description: 'How long a browser stays signed in while idle.',
  rank: 6,
  source: { _tag: 'Island', module: '@notrecode/web-auth/ui/sign-out-timer' },
} satisfies UiContribution

/** Settings › Phone lock: the optional four-digit PIN that locks this person's phones after some minutes unused. */
export const phoneLockSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'web-auth',
  id: 'phone-lock',
  title: 'Phone lock',
  group: 'harness',
  category: 'people',
  icon: 'lock',
  keywords: 'pin code lock unlock phone mobile passcode security',
  description: 'A four-digit PIN that locks your phones when they sit unused.',
  rank: 5,
  source: { _tag: 'Island', module: '@notrecode/web-auth/ui/phone-lock' },
} satisfies UiContribution

/** Settings › Signed-in browsers: the browsers signed in to this installation, and this device's own sign-out. */
export const browsersSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'web-auth',
  id: 'sessions',
  title: 'Signed-in browsers',
  group: 'harness',
  category: 'people',
  icon: 'globe',
  keywords: 'sessions browsers devices sign out revoke',
  description: 'The browsers signed in to this installation.',
  rank: 4,
  source: { _tag: 'Island', module: '@notrecode/web-auth/ui/browsers' },
} satisfies UiContribution
