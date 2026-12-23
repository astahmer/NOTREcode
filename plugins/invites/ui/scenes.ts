import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Invite } from '../src/contracts.ts'

/**
 * Share in the thread header (`plugins/invites/src/ui/share.ts`), opened, in Docs' order (Invite by name, General access,
 * people with a role and Needs approval, Copy link at the foot): an owner with no invitation yet, the read still in flight (no button yet), a refused read (no Share, as the page draws for
 * a person who may not manage), and a thread shared with a member, a commenter guest who joined and a link nobody used
 * yet, on a desktop and on a phone, and a thread shared with a whole team (D73). The waiting scenes add a browser that
 * opened Ana's link and waits for Sam with its two words (multiplayer D66), beside a joined guest named with the browser
 * on its device (D69).
 */

const at = 1_796_490_000_000

const access = (grants: ReadonlyArray<{ readonly participant: string; readonly rights: ReadonlyArray<string> }>) => ({
  thread: 't1',
  org: null,
  visibility: 'shared',
  approvals: 'everyone',
  createdBy: 'local',
  rights: ['read', 'comment', 'queue', 'steer', 'approve', 'manage'],
  enforced: true,
  mayShare: true,
  grants: grants.map(grant => ({ participant: grant.participant, rights: [...grant.rights], grantedBy: 'local', at })),
})

const invite = (id: string, over: Partial<Invite>): Invite => ({
  id,
  thread: 't1',
  role: 'commenter',
  target: 'person',
  name: null,
  rights: ['read', 'comment'],
  createdBy: 'local',
  createdAt: at - 7_200_000,
  expiresAt: at + 86_400_000,
  maxUses: 1,
  uses: 0,
  revokedAt: null,
  status: 'pending',
  joined: [],
  ...over,
})

/** A person's profile as `participants.resolve` answers it: the name the sheet shows. */
const profile = (participant: string, name: string) => ({
  participant,
  installation: null,
  kind: 'human',
  name,
  defaultName: name,
  source: 'custom',
  nickname: null,
  color: 'cobalt',
  avatar: null,
  initials: name.slice(0, 2).toUpperCase(),
  updatedAt: null,
  handle: null,
})

const shared = {
  profiles: [profile('local', 'Sam'), profile('bea', 'Bea')],
  access: access([
    { participant: 'bea', rights: ['read', 'comment', 'queue', 'steer'] },
    { participant: 'guest:inv_lee:*', rights: ['read', 'comment'] },
    { participant: 'guest:inv_link:*', rights: ['read'] },
  ]),
  invites: [
    invite('inv_lee', { name: 'Lee', uses: 1, status: 'joined', joined: [{ participant: 'guest:inv_lee:1', name: 'Lee', at: at - 3_600_000 }] }),
    invite('inv_link', { role: 'viewer', target: 'anyone', rights: ['read'], maxUses: 10 }),
  ],
}

/** The link for anyone two browsers joined: each is its own row with Remove, which ends that guest alone (D86). */
const linkGuests = {
  profiles: [profile('local', 'Sam')],
  access: access([{ participant: 'guest:inv_link:*', rights: ['read', 'comment'] }]),
  invites: [
    invite('inv_link', {
      role: 'commenter',
      target: 'anyone',
      maxUses: 10,
      uses: 2,
      status: 'joined',
      joined: [
        { participant: 'guest:inv_link:1', name: 'Ana', at: at - 3_600_000, device: 'Chrome on Android' },
        { participant: 'guest:inv_link:2', name: null, at: at - 600_000, device: 'Safari on iPhone' },
      ],
    }),
  ],
}

/** One of the caller's organizations as `orgs.list` answers it, with its member count. */
const team = (id: string, name: string, members: number) => ({ id, name, isDefault: id === 'acme', createdBy: 'local', createdAt: at - 86_400_000, members })

const reads = (state: {
  readonly access: ReturnType<typeof access>
  readonly invites: ReadonlyArray<Invite>
  readonly profiles: ReadonlyArray<ReturnType<typeof profile>>
}) => [
  { operation: 'threads.access', reply: { ok: true as const, output: state.access } },
  { operation: 'invites.list', reply: { ok: true as const, output: { thread: 't1', invites: [...state.invites] } } },
  { operation: 'participants.resolve', reply: { ok: true as const, output: { profiles: state.profiles } } },
]

/** Ana's link opened in one browser, which waits for Sam; Lee joined earlier from Safari on his iPhone. */
const waiting = {
  profiles: [profile('local', 'Sam')],
  access: access([{ participant: 'guest:inv_lee:*', rights: ['read', 'comment'] }]),
  invites: [
    invite('inv_lee', {
      name: 'Lee',
      uses: 1,
      status: 'joined',
      joined: [{ participant: 'guest:inv_lee:1', name: 'Lee', at: at - 3_600_000, device: 'Safari on iPhone' }],
    }),
    invite('inv_ana', { name: 'Ana' }),
  ],
}

const pending = {
  operation: 'invites.pending',
  reply: {
    ok: true as const,
    output: {
      thread: 't1',
      pending: [
        {
          id: 'jr_ana',
          invite: 'inv_ana',
          name: 'Ana',
          matchCode: 'amber-otter',
          device: 'Chrome on Android',
          createdAt: at - 60_000,
          expiresAt: at + 540_000,
        },
      ],
    },
  },
}

export default defineScenes({
  plugin: 'invites',
  scenes: [
    {
      id: 'invites-empty',
      label: 'Share on a thread nobody else has access to yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: reads({ access: access([]), invites: [], profiles: [profile('local', 'Sam')] }),
    },
    { id: 'invites-loading', label: 'Who has access is still being read: no Share yet', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'invites-error',
      label: 'Who has access could not be read: no Share, as for a person who may not manage',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'threads.access', reply: { ok: false, error: 'OperationDenied: threads.access is not exposed by this server' } }],
    },
    {
      id: 'invites-populated',
      label: 'Shared with a member, a commenter guest who joined, and an unused link',
      state: 'populated',
      viewport: 'desktop',
      fixtures: reads(shared),
    },
    { id: 'invites-phone', label: 'The same Share sheet on a phone', state: 'phone', viewport: 'phone', fixtures: reads(shared) },
    {
      id: 'invites-waiting',
      label: 'A browser waits on Ana’s link with two words, beside a joined guest named with the browser on its device',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [...reads(waiting), pending],
    },
    { id: 'invites-waiting-phone', label: 'The same waiting row on a phone', state: 'phone', viewport: 'phone', fixtures: [...reads(waiting), pending] },
    {
      id: 'invites-link-guests',
      label: 'Two browsers joined through the link for anyone: each is a row with Remove, which ends that guest alone (D86)',
      state: 'populated',
      viewport: 'desktop',
      fixtures: reads(linkGuests),
    },
    { id: 'invites-link-guests-phone', label: 'The same guests of the link on a phone', state: 'phone', viewport: 'phone', fixtures: reads(linkGuests) },
    {
      id: 'invites-team',
      label: 'Shared with a whole team, which reads its name; Invite by name suggests the caller’s other teams (D73)',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        ...reads({
          access: access([{ participant: 'org:backend', rights: ['read', 'comment'] }]),
          invites: [],
          profiles: [profile('local', 'Sam')],
        }),
        { operation: 'orgs.list', reply: { ok: true as const, output: { enforced: true, orgs: [team('acme', 'Acme', 9), team('backend', 'Backend', 4)] } } },
      ],
    },
  ],
})
