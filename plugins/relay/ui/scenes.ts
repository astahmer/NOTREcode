import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * Settings › Devices (`plugins/relay/src/ui/devices.ts`): the phones and laptops paired with this installation, and the
 * owner's choice to name one their own. The entry states plus the page a non-owner sees, on a desktop and on a phone.
 */

const at = 1_796_490_000_000

const device = (change: { readonly id: string; readonly name: string; readonly owner?: boolean; readonly waiting?: boolean; readonly approve?: boolean }) => ({
  id: change.id,
  did: `did:key:z6Mk${change.id}`,
  name: change.name,
  expose: ['@default'],
  expiresAt: null,
  approve: change.approve === true,
  owner: change.owner === true,
  ownerGrantedAt: change.owner === true ? at - 86_400_000 : null,
  ownerGrantedBy: change.owner === true ? 'local' : null,
  confirmedAt: change.waiting === true ? null : at - 86_400_000,
  sas: change.waiting === true ? 'ABCD-EFGH' : null,
  createdAt: at - 86_400_000,
  lastSeenAt: at - 3_600_000,
  revokedAt: null,
})

const status = (callerOwner: boolean) => ({
  relay: 'wss://relay.example.com',
  rendezvous: 'rdv_0123456789',
  installation: 'did:key:z6Mkinstallation',
  peerUrl: null,
  connection: 'connected',
  path: { kind: 'relay', via: 'wss://relay.example.com' },
  direct: [],
  devicePaths: [],
  sessions: 1,
  devices: 3,
  pendingPairings: 0,
  callerOwner,
})

const laptop = device({ id: 'dev_laptop', name: 'Work laptop', owner: true, approve: true })
const phone = device({ id: 'dev_phone', name: 'Pixel 9' })
const tablet = device({ id: 'dev_tablet', name: 'Samsung tablet', waiting: true })

const devices = [laptop, phone, tablet]

const read = (callerOwner: boolean) => [
  { operation: 'devices.list', reply: { ok: true as const, output: { devices } } },
  { operation: 'relay.status', reply: { ok: true as const, output: status(callerOwner) } },
  { operation: 'devices.self', reply: { ok: true as const, output: phone } },
]

export default defineScenes({
  plugin: 'relay',
  scenes: [
    {
      id: 'relay-devices-empty',
      label: 'No device is paired yet: the command that pairs one',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'devices.list', reply: { ok: true as const, output: { devices: [] } } },
        { operation: 'relay.status', reply: { ok: true as const, output: status(true) } },
      ],
    },
    {
      id: 'relay-devices-loading',
      label: 'The paired devices are still being read',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'relay-devices-error',
      label: 'The paired devices could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'devices.list', reply: { ok: false as const, error: 'OperationDenied: devices.list is not exposed by this server' } },
        { operation: 'relay.status', reply: { ok: true as const, output: status(false) } },
      ],
    },
    {
      id: 'relay-devices-populated',
      label: 'The owner’s page: one owner device, one paired phone, one waiting for its code',
      state: 'populated',
      viewport: 'desktop',
      fixtures: read(true),
    },
    {
      id: 'relay-devices-not-owner',
      label: 'A paired phone’s page: the list, no owner choice, where the choice lives',
      state: 'populated',
      viewport: 'desktop',
      fixtures: read(false),
    },
    { id: 'relay-devices-phone', label: 'The owner’s list on a phone', state: 'phone', viewport: 'phone', fixtures: read(true) },
  ],
})
