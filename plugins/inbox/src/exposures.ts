import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s inbox rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'inbox.list',
    render: {
      _tag: 'Table',
      rows: 'items',
      columns: [
        { label: 'ID', value: '{id}' },
        { label: 'KIND', value: '{kind|map:needsApproval=needs approval}' },
        // Who asks leads the row, as the web row's reason does (`codex asked you: Which style?`).
        { label: 'TITLE', value: '[[{reason}: ]]{title}' },
      ],
      empty: 'nothing unread; `notre inbox --status all` shows the items already read.',
      after: [
        // A row waiting on a tool whose plugin declares its answers (a question's Answer and Skip): one copyable line each.
        { each: 'items', lines: [{ each: 'answers', lines: ['[[{id|head:8}  {label}: {cli}]]'] }] },
        '[[{@count|unless:0} item(s) · `notre inbox read <id>` marks it read, `notre inbox read-all` all]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'inbox.counts',
    render: {
      _tag: 'Text',
      lines: ['unread        {unread}', 'needs you     {needsYou}', '[[unseen        {unseen}]]', '', { each: 'byKind', lines: ['{kind|pad:14}{unread}'] }],
    },
  },

  { _tag: 'Tool', operation: 'inbox.markRead', render: { _tag: 'Text', lines: ['marked {marked} read'] } },

  { _tag: 'Tool', operation: 'inbox.markAllRead', render: { _tag: 'Text', lines: ['marked {marked} read'] } },

  { _tag: 'Tool', operation: 'inbox.get' },

  { _tag: 'Tool', operation: 'inbox.act', cli: { positional: ['id', 'action'] }, render: { _tag: 'Text', lines: ['Action applied.'] } },

  { _tag: 'Tool', operation: 'inbox.markSeen' },

  { _tag: 'Tool', operation: 'inbox.markUnread' },

  { _tag: 'Tool', operation: 'inbox.archive' },

  { _tag: 'Tool', operation: 'inbox.unarchive' },

  { _tag: 'Tool', operation: 'inbox.snooze' },

  { _tag: 'Tool', operation: 'notifications.send' },

  {
    _tag: 'Tool',
    operation: 'notifications.categories',
    render: {
      _tag: 'Text',
      lines: [{ each: 'categories', lines: ['{id}\t{channels|join:,}\t{sound|default:(silent)}\t{title}'] }],
    },
  },

  { _tag: 'Tool', operation: 'notifications.route' },

  { _tag: 'Tool', operation: 'push.publicKey' },

  { _tag: 'Tool', operation: 'push.subscribe' },

  {
    _tag: 'Tool',
    operation: 'push.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'subscriptions',
          empty: 'no push subscription for this participant; turn push on in Settings → Notifications.',
          lines: ['{id}\t{origin}\t{label|default:-}\t{failures} failures'],
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'push.unsubscribe' },

  {
    _tag: 'Tool',
    operation: 'push.test',
    render: { _tag: 'Text', lines: ['{delivered}\tdelivered\t{gone}\tgone\t{failed}\tfailed'] },
  },

  // M51: the email form's Send test and its refused-mail list, as `notre inbox email test` and `notre inbox email status`.
  {
    _tag: 'Tool',
    operation: 'inbox.email.test',
    render: {
      _tag: 'Text',
      lines: [
        'test mail to {to}: {state}',
        // The reason already names who said it (`the relay answered 553 …`, `could not reach …`): quoted bare.
        '[[{reason}]]',
        // No commas inside a `map` value: they separate its pairs.
        '[[{failure|map:mail=refused for good: check the address,relay=the relay refuses the server settings (login or sender): mail waits until they are fixed,later=not sent for now: send it again in a moment}]]',
        '[[your rules for email now: {routed.decision} ({routed.reason})]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'inbox.email.status',
    render: {
      _tag: 'Text',
      lines: [
        'address {address|default:none: add yours under Settings › Notifications › Email}\tmode {mode}',
        { each: 'failed', empty: 'no mail refused or unconfirmed', lines: ['{at|time}\t{title}\t{reason}'] },
      ],
    },
  },

  // A member's own address, the one part of inbox.email they write (`notre inbox email set-address`).
  {
    _tag: 'Tool',
    operation: 'inbox.email.setAddress',
    render: { _tag: 'Text', lines: ['your address: {address|default:none, you get no mail}'] },
  },

  { _tag: 'Internal', operation: 'inbox.watch', reason: 'subscription: the inbox views follow it; inbox.list is the exposed read' },

  { _tag: 'Internal', operation: 'inbox.changes', reason: 'subscription: the web views’ change signal; inbox.watch carries the rows' },

  {
    _tag: 'Internal',
    operation: 'inbox.threadBadges',
    reason: 'Internal to the thread rows’ badges: per-thread counts in one grouped read; inbox.counts is the exposed count',
  },

  {
    _tag: 'Internal',
    operation: 'inbox.threadCounts',
    reason: 'Internal to `threads.facts`: how many unread inbox rows the caller holds per thread, in one grouped read; not a tool of its own',
  },

  {
    _tag: 'Internal',
    operation: 'inbox.readCommitted',
    reason: 'internal to the inbox plugin: the reads it committed, settled by finalize taps; inbox.markRead is the exposed write',
  },

  { _tag: 'Internal', operation: 'notifications.deliver', reason: 'internal to the inbox plugin: delivery channels observe it' },

  {
    _tag: 'Internal',
    operation: 'push.forget',
    reason: 'relay plumbing: a guest phone that is gone takes its push subscriptions with it; in-process only, never a tool',
  },

  { _tag: 'Internal', operation: 'notifications.terminal', reason: 'tool and process output carries terminal notifications into it' },

  { _tag: 'Internal', operation: 'notify.act', reason: 'delivery seam: applies a notification action as the local event recipient' },

  { _tag: 'Internal', operation: 'notify.publish', reason: 'producer seam: plugins publish their notification events through Notify.publish' },

  { _tag: 'Internal', operation: 'notify.resolve', reason: 'producer seam: plugins close the notifications they published through Notify' },
]
