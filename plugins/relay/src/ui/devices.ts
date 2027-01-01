import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Device, devicesList, devicesRevoke, devicesSelf, devicesTrust, relayStatus } from '../contracts.ts'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { admitCommand, guestStanding } from '../standing.ts'

/**
 * Settings › Devices: the phones and laptops paired with this installation, and the one choice only the owner can make —
 * naming one of them their own (`devices.trust { owner: true }`), so it acts with the owner's standing: it reveals
 * secrets, sets the approval mode every agent runs under, saves profiles, and reaches every operation this server
 * serves. The row says what that gives before the dialog opens, the dialog says it again in full, and taking it back
 * (`devices.trust { owner: false }`) or revoking the device entirely (`devices.revoke`, previewed first) stays one press
 * away. Apple's "Devices", Tailscale's Machines and GitHub's Sessions are the row shape: name, what it may do, when it
 * was last used, one quiet action.
 *
 * The owner flag is the owner's own decision, so a page that is not the owner's (a paired phone, an admin device) still
 * lists the devices but offers no "This is my device" button and says where the choice lives. The two reads are
 * `devices.list` and `relay.status` (its `callerOwner`); a refused list is said, never drawn as "no device".
 */

export const DevicesMessage = UiSchema.TaggedEnum({
  Loaded: { devices: Schema.Array(Device), owner: Schema.Boolean, self: Schema.String },
  ClickedMakeMine: { id: Schema.String, name: Schema.String },
  ClickedStopMine: { id: Schema.String, name: Schema.String },
  ClickedRevoke: { id: Schema.String, name: Schema.String, self: Schema.Boolean },
  Trust: { id: Schema.String },
  Untrust: { id: Schema.String },
  Revoke: { id: Schema.String },
  CopyText: { key: Schema.String, text: Schema.String },
  Trusted: { device: Device },
  Revoked: { device: Device },
  Copied: { key: Schema.String },
  Cancelled: {},
  Failed: { message: Schema.String },
})

type DevicesMessage = typeof DevicesMessage.Type

const Model = Schema.Struct({
  devices: Schema.Array(Device),
  /** The caller is this installation's owner: only then does the row offer "Make this my device". */
  owner: Schema.Boolean,
  /** The participant this page speaks for: its row says "This device" and revoking it says what closes. */
  self: Schema.String,
  /** The first read has not answered: the list is unknown, so the view says it is reading. */
  loading: Schema.Boolean,
  /** A write is in flight: one press never names or revokes two devices. */
  busy: Schema.Boolean,
  /** The device whose confirmation command was just copied: its button says Copied until another press. */
  copied: Schema.String,
  error: Schema.String,
})

type Model = typeof Model.Type

const DevicesDef = Html.component({ name: 'Devices', model: Model, message: DevicesMessage, events: IslandEvents })

/** `2026-12-07 16:00` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/**
 * `devices.list`, the owner flag beside it and the device this page is: a refused `relay.status` means this page is not
 * the owner's, and a refused `devices.self` means the page is not a paired device (the owner's own browser is not one).
 */
const loadWith = (client: Context.Service.Shape<typeof KernelClient>) =>
  client.invoke(devicesList, {}).pipe(
    Effect.flatMap(listed =>
      Effect.all(
        {
          status: client.invoke(relayStatus, {}).pipe(Effect.option),
          self: client.invoke(devicesSelf, {}).pipe(Effect.option),
        },
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.map(({ status, self }) =>
          DevicesMessage.Loaded({
            devices: listed.devices,
            owner: Option.match(status, { onNone: () => false, onSome: value => value.callerOwner }),
            self: Option.match(self, { onNone: () => '', onSome: value => value.did }),
          }),
        ),
      ),
    ),
    Effect.match({
      onSuccess: message => message,
      onFailure: error =>
        DevicesMessage.Failed({
          message: `${describeError(error)} Only the owner or an admin sees paired devices here; \`notre devices list\` shows them in a terminal.`,
        }),
    }),
  )

export class LoadDevices extends Command.Service<LoadDevices>()('devices-island/LoadDevices', {
  args: {},
  success: DevicesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => loadWith(client)
    }),
  )
}

/**
 * What the owner's dialogs say, as data: the page dialog draws them unchanged, so the words a person reads are testable
 * without a browser. Each names the device; making one the owner's own says plainly what that gives — secrets, approval
 * modes, profiles — and revoking the device you are on says it closes this page.
 */
export class DeviceQuestions {
  static makeMine(name: string) {
    return {
      title: `Make ${name} your device?`,
      body: 'It acts as you: it can reveal your secrets, set the approval mode every agent runs under, save profiles and reach every operation this server serves. Only you can take that back; it picks the change up on its next call.',
      confirmLabel: 'Make this my device',
    } as const
  }

  static stopMine(name: string) {
    return {
      title: `Stop using ${name} as your device?`,
      body: 'It stops revealing your secrets, setting approval modes and saving profiles on its next call. It stays paired with the grants it was given, and you can make it yours again.',
      confirmLabel: 'Stop using as my device',
    } as const
  }

  /** Revoking a device cannot be undone: the preview names the device and what closes, and says when it is this page's own device. */
  static revoke(name: string, self: boolean) {
    return {
      title: `Revoke ${name}?`,
      body: self
        ? 'This is the device you are using. Its open sessions close, this page stops working, and you must pair again to reach this installation. It cannot be undone.'
        : 'Its open sessions close and its key and token are refused from the next call. It must pair again to reach this installation, and this cannot be undone.',
      confirmLabel: 'Revoke',
    } as const
  }
}

/** Naming a device the owner's own is a person's explicit choice: the dialog says what it gives before anything runs. */
export class AskMakeMine extends Command.Service<AskMakeMine>()('devices-island/AskMakeMine', {
  args: { id: Schema.String, name: Schema.String },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, name }: { readonly id: string; readonly name: string }) =>
        askPerson<DevicesMessage>(dialogs, {
          plugin: 'relay',
          ...DeviceQuestions.makeMine(name),
          tone: 'primary',
          yes: DevicesMessage.Trust({ id }),
          no: DevicesMessage.Cancelled(),
          busy: message => DevicesMessage.Failed({ message }),
        })
    }),
  )
}

export class AskStopMine extends Command.Service<AskStopMine>()('devices-island/AskStopMine', {
  args: { id: Schema.String, name: Schema.String },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, name }: { readonly id: string; readonly name: string }) =>
        askPerson<DevicesMessage>(dialogs, {
          plugin: 'relay',
          ...DeviceQuestions.stopMine(name),
          tone: 'danger',
          yes: DevicesMessage.Untrust({ id }),
          no: DevicesMessage.Cancelled(),
          busy: message => DevicesMessage.Failed({ message }),
        })
    }),
  )
}

/** Revoking a device cannot be undone: the dialog previews what closes before the owner confirms (golden rule 17). */
export class AskRevoke extends Command.Service<AskRevoke>()('devices-island/AskRevoke', {
  args: { id: Schema.String, name: Schema.String, self: Schema.Boolean },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, name, self }: { readonly id: string; readonly name: string; readonly self: boolean }) =>
        askPerson<DevicesMessage>(dialogs, {
          plugin: 'relay',
          ...DeviceQuestions.revoke(name, self),
          tone: 'danger',
          yes: DevicesMessage.Revoke({ id }),
          no: DevicesMessage.Cancelled(),
          busy: message => DevicesMessage.Failed({ message }),
        })
    }),
  )
}

/** Puts one shown command on the clipboard; `key` is the button that says Copied afterwards. */
export class CopyTextCommand extends Command.Service<CopyTextCommand>()('devices-island/CopyTextCommand', {
  args: { key: Schema.String, text: Schema.String },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ key, text }: { readonly key: string; readonly text: string }) =>
      copyText(text).pipe(
        Effect.map(copied =>
          copied ? DevicesMessage.Copied({ key }) : DevicesMessage.Failed({ message: 'Copying is unavailable here: select the command and copy it by hand.' }),
        ),
      ),
    ),
  )
}

export class TrustDevice extends Command.Service<TrustDevice>()('devices-island/TrustDevice', {
  args: { id: Schema.String },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(devicesTrust, { id, owner: true, confirm: true }).pipe(
          Effect.match({
            onSuccess: device => DevicesMessage.Trusted({ device }),
            onFailure: error => DevicesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class UntrustDevice extends Command.Service<UntrustDevice>()('devices-island/UntrustDevice', {
  args: { id: Schema.String },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(devicesTrust, { id, owner: false, confirm: true }).pipe(
          Effect.match({
            onSuccess: device => DevicesMessage.Trusted({ device }),
            onFailure: error => DevicesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class RevokeDevice extends Command.Service<RevokeDevice>()('devices-island/RevokeDevice', {
  args: { id: Schema.String },
  success: DevicesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(devicesRevoke, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: device => DevicesMessage.Revoked({ device }),
            onFailure: error => DevicesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 1.5,
    flexWrap: 'wrap',
    phone: { flexDirection: 'column', alignItems: 'stretch' },
  }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  title: css.class({ display: 'flex', alignItems: 'center', gap: 1, fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  badge: css.class({
    paddingInline: 1,
    paddingBlock: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
  }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 1, phone: { justifyContent: 'flex-start' } }),
  empty: css.class({
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    paddingBlock: 1.5,
    paddingInline: 1.75,
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
  }),
  revokePhone: css.class({ phone: { borderWidth: '1px', borderStyle: 'solid', borderColor: 'danger', backgroundColor: 'danger-subtle' } }),
  phoneButton: css.class({ phone: { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', backgroundColor: 'bg-muted' } }),
  commandRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  code: css.class({
    fontFamily: 'mono',
    fontSize: 'sm',
    paddingInline: 0.5,
    paddingBlock: 0.25,
    backgroundColor: 'bg-muted',
    borderRadius: 'sm',
    display: 'block',
    boxSizing: 'border-box',
    maxWidth: '100%',
    // A command never breaks inside a token: it stays one line and scrolls in place when it is wider than the chip.
    whiteSpace: 'pre',
    overflowWrap: 'normal',
    wordBreak: 'normal',
    overflowX: 'auto',
  }),
}

/** The pairing preset a grant entry stands for, named as a standing: `notre pair --scope` offers view, drive, ui and admin. */
const grantNames = new Map([
  ['@default', 'drive access'],
  ['@ui', 'ui access'],
  ['@admin', 'admin access'],
  ['@tools', 'tools access'],
  ['@guest', 'guest access'],
])

const grantWords = (entry: string): string => grantNames.get(entry) ?? entry

/**
 * What the row says a device may do and when it was last here, in one quiet line. A device still waiting for its match
 * code has no use to report yet: it shows its grant and the code check, nothing else.
 */
const facts = (device: Device): string => {
  const grants = device.expose.length === 0 ? 'no grant' : device.expose.map(grantWords).join(', ')
  if (device.confirmedAt === null) return grants
  const used = device.lastSeenAt === null ? 'never used' : `last used ${moment(device.lastSeenAt)} UTC`
  const expires = device.expiresAt === null ? 'never expires' : `expires ${moment(device.expiresAt)} UTC`
  return [grants, used, expires].join(' · ')
}

/** One paired device: its name and standing, what it may do, and the one choice only the owner can make. */
const deviceRow = DevicesDef.fragment((h, model: Model, device: Device) => {
  const waiting = device.confirmedAt === null
  const guest = guestStanding(device)
  // An invitation's guest is someone else's phone (D122): it never becomes the owner's device.
  const canName = model.owner && !waiting && guest === undefined
  const admit = admitCommand(device)
  const mine = model.self !== '' && device.did === model.self
  return h.li
    .key(device.id)
    .attr('data-device', device.id)
    .attr('data-device-owner', String(device.owner))
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        h.span.class(styles.title).children(
          device.name,
          mine ? h.span.class(styles.badge).children('This device') : [],
          device.owner ? h.span.class(styles.badge).children('Owner device') : [],
          guest === undefined
            ? []
            : h.span
                .class(styles.badge)
                .attr('data-device-guest', device.invite ?? '')
                .children(guest),
          waiting ? h.span.class(styles.badge).children('Waiting for its match code') : [],
        ),
        h.div.class(styles.actions).children(
          canName && device.owner
            ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DevicesMessage.ClickedStopMine({ id: device.id, name: device.name }) })
                .attr('data-device-action', 'stop-mine')
                .class(buttonClasses.secondarySm)
                .children('Stop using as my device')
            : [],
          canName && !device.owner
            ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DevicesMessage.ClickedMakeMine({ id: device.id, name: device.name }) })
                .attr('data-device-action', 'make-mine')
                .class(buttonClasses.secondarySm)
                .children('Make this my device')
            : [],
          Button(h, {
            props: { type: 'button', disabled: model.busy },
            onPress: DevicesMessage.ClickedRevoke({ id: device.id, name: device.name, self: mine }),
          })
            .attr('data-device-action', 'revoke')
            .attr('aria-label', `Revoke ${device.name}`)
            .class(classes(buttonClasses.dangerGhost, styles.revokePhone))
            .children('Revoke'),
        ),
      ),
      h.span.class(styles.facts).children(facts(device)),
      waiting
        ? h.div.class(styles.commandRow).children(
            h.code.class(styles.code).attr('data-command', 'confirm').children(admit),
            Button(h, {
              props: { type: 'button', disabled: model.busy },
              onPress: DevicesMessage.CopyText({ key: device.id, text: admit }),
            })
              .attr('data-device-action', 'copy-confirm')
              .attr('aria-label', guest === undefined ? 'Copy confirm command' : 'Copy approve command')
              .class(classes(buttonClasses.secondarySm, styles.phoneButton))
              .children(model.copied === device.id ? 'Copied' : 'Copy'),
          )
        : [],
    )
})

export const DevicesNoDeps = DevicesDef.make({
  init: $ => $.set({ devices: [], owner: false, self: '', loading: true, busy: false, copied: '', error: '' }).run(LoadDevices.make()),
  update: {
    Loaded: ($, { devices, owner, self }) => $.evolve({ devices, owner, self, loading: false, busy: false, error: '' }),
    ClickedMakeMine: ($, { id, name }) => $.evolve({ error: '' }).run(AskMakeMine.make({ id, name })),
    ClickedStopMine: ($, { id, name }) => $.evolve({ error: '' }).run(AskStopMine.make({ id, name })),
    ClickedRevoke: ($, { id, name, self }) => $.evolve({ error: '' }).run(AskRevoke.make({ id, name, self })),
    Trust: ($, { id }) => $.evolve({ busy: true, error: '' }).run(TrustDevice.make({ id })),
    Untrust: ($, { id }) => $.evolve({ busy: true, error: '' }).run(UntrustDevice.make({ id })),
    Revoke: ($, { id }) => $.evolve({ busy: true, error: '' }).run(RevokeDevice.make({ id })),
    CopyText: ($, { key, text }) => $.evolve({ copied: '', error: '' }).run(CopyTextCommand.make({ key, text })),
    Copied: ($, { key }) => $.evolve({ copied: key }),
    Trusted: ($, { device }) => $.evolve({ busy: false, devices: $.model.devices.map(row => (row.id === device.id ? device : row)) }),
    Revoked: ($, { device }) => $.evolve({ busy: false, devices: $.model.devices.filter(row => row.id !== device.id) }),
    Cancelled: $ => $.evolve({ busy: false }),
    Failed: ($, { message }) => $.evolve({ busy: false, loading: false, error: message }),
  },
  view: (h, model) => {
    const content = (() => {
      if (model.loading) return PanelParts.loading(h, { label: 'Reading the paired devices…' }).attr('id', 'devices-loading').attr('data-devices-loading', '')
      if (model.error !== '') return []
      if (model.devices.length === 0)
        return h.div.attr('id', 'devices-empty').children(
          h.p.class(settingsNote).children('No device is paired yet.'),
          h.p.class(settingsNote).children('Keep this installation reachable first:'),
          h.div.class(styles.commandRow).children(
            h.code.class(styles.code).children('notre serve'),
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DevicesMessage.CopyText({ key: 'serve', text: 'notre serve' }) })
              .attr('data-device-action', 'copy-serve')
              .attr('aria-label', 'Copy serve command')
              .class(classes(buttonClasses.secondarySm, styles.phoneButton))
              .children(model.copied === 'serve' ? 'Copied' : 'Copy'),
          ),
          h.p.class(settingsNote).children('Then pair one from this machine and scan the QR code with your phone:'),
          h.div.class(styles.commandRow).children(
            h.code.class(styles.code).children('notre pair'),
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DevicesMessage.CopyText({ key: 'pair', text: 'notre pair' }) })
              .attr('data-device-action', 'copy-pair')
              .attr('aria-label', 'Copy pair command')
              .class(classes(buttonClasses.secondarySm, styles.phoneButton))
              .children(model.copied === 'pair' ? 'Copied' : 'Copy'),
          ),
        )
      return h.ul
        .attr('id', 'devices-list')
        .class(styles.list)
        .children(...model.devices.map(device => deviceRow(h, model, device)))
    })()
    return h.section
      .attr('id', 'devices-panel')
      .attr('aria-busy', String(model.busy))
      .class(classes(settingsPanel, phoneTargets))
      .children(
        model.error === '' ? h.p.attr('id', 'devices-error') : h.p.attr('id', 'devices-error').attr('role', 'alert').class(inlineError).children(model.error),
        content,
        model.owner || model.loading || model.error !== ''
          ? []
          : h.p
              .attr('id', 'devices-owner-only')
              .class(settingsNote)
              .children('Only this installation’s owner can name a device their own. On the owner’s page the row offers “Make this my device”.'),
      )
  },
})

/** What the section tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const DevicesEvents = IslandEvents

/**
 * Settings › Devices on Effect UI: its Commands read `devices.list` and `relay.status`, and write through `devices.trust` /
 * `devices.revoke` on the page's own connection. Each person's decision is asked in the page dialog before anything runs.
 */
export const Devices = DevicesNoDeps.pipe(
  Component.provide([
    LoadDevices.layer,
    CopyTextCommand.layer,
    TrustDevice.layer,
    UntrustDevice.layer,
    RevokeDevice.layer,
    AskMakeMine.layer.pipe(Layer.provide(PageDialog.layer)),
    AskStopMine.layer.pipe(Layer.provide(PageDialog.layer)),
    AskRevoke.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Devices, events: DevicesEvents } satisfies IslandModule
