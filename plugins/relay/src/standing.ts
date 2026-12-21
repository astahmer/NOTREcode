import type { Device } from './contracts.ts'

/**
 * How every device list names a phone paired from an invitation (D122): "guest · <invitation label>", so the CLI, the TUI
 * and the web view say in the same words that it is someone's guest, not one of the owner's devices. `undefined` for
 * the owner's own devices. A row paired before the label was kept falls back to the invitation id.
 */
export const guestStanding = (device: Device): string | undefined => {
  if (device.guest === undefined || device.guest === null) return undefined
  return `guest · ${device.guestLabel ?? device.invite ?? device.guest}`
}

/**
 * The command that lets a waiting device in: a guest phone is the sharer's to approve with its match code, as Share
 * does (`invites.approve`); any other device is the owner's to confirm.
 */
export const admitCommand = (device: Device): string =>
  guestStanding(device) === undefined
    ? `notre devices confirm ${device.id} --code ${device.sas ?? 'XXXX-XXXX'}`
    : `notre invites approve ${device.sas ?? 'XXXX-XXXX'}`
