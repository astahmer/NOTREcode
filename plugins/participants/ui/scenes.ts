import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Profile } from '../src/contracts.ts'

/**
 * Settings › You (`plugins/participants/src/ui/profile.ts`): a fresh installation where you are your default name
 * and nobody else is known, the read in flight, a refused read, and a person with a name, a picture and a color beside
 * the agents and people they share threads with, one of them nicknamed — on a desktop and on a phone.
 */

const profile = (participant: string, over: Partial<Profile> = {}): Profile => ({
  participant,
  installation: null,
  kind: 'human',
  name: participant,
  defaultName: participant,
  source: 'default',
  nickname: null,
  color: 'cobalt',
  avatar: null,
  initials: participant.slice(0, 2).toUpperCase(),
  updatedAt: null,
  handle: null,
  ...over,
})

const fresh = profile('local', { initials: 'LO' })

/** A 32×32 PNG portrait: a real picture the section reads back through `participants.avatar`. */
const pictureBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAFEElEQVR42rXUUYqzaBqG4V5OL2DWoIiILWKQICGIIiLx4zNaiiQkVFFUkSJBEUVRZin3MmYVs4gWcjDTB01Xz/w/3MfPdfS+vygpikCRKBlKjlKglCgVSo1yQjmjXFCuKK8obyjvKB8onyg3lC+UO8oDpUFpUTqUHmVAGVEmlBllQfknv6gpqkCVqBlqjlqglqgVao16Qj2jXlCvqK+ob6jvqB+on6g31C/UO+oDtUFtUTvUHnVAHVEn1Bl1QV0BLUUTaBItQ8vRCrQSrUKr0U5oZ7QL2hXtFe0N7R3tA+0T7Yb2hXZHe6A1aC1ah9ajDWgj2oQ2oy1oK6Cn6AJdomfoOXqBXqJX6DX6Cf2MfkG/or+iv6G/o3+gf6Lf0L/Q7+gP9Aa9Re/Qe/QBfUSf0Gf0BX0FjBRDYEiMDCPHKDBKjAqjxjhhnDEuGFeMV4w3jHeMD4xPjBvGF8Yd44HRYLQYHUaPMWCMGBPGjLFgrICZYgpMiZlh5pgFZolZYdaYJ8wz5gXzivnKv//1n8wb5hfmHfOB2WC2mB1mjzlgjpgT5oy5YK6AlWIJLImVYeVYBVaJVWHVWCesM9blD9P/nXXHemA1WC1Wh9VjDVgj1oQ1Yy1YK2Cn2AJbYmfYOXaBXWJX2DX2Cfv8p+vP7Ad2g91id9g99oA9Yk/YM/aCvQJOiiNwJE6Gk+MUOCVOhVPjnP5i/ZnT4LQ4HU6PM+CMOBPOjLPgrMAmZSPYSDYZm5xNwaZkU7Gp2XwP2DRsWjYdm57NwGZkM7GZ2SxsVsBNcQWuxM1wc9wCt8StcGvc7wFug9vidrg97oA74k64M+6CuwLblK1gK9lmbHO2BduSbcW2Zvs9YNuwbdl2bHu2A9uR7cR2ZruwXQEvxRN4Ei/Dy/EKvBKvwqvxvgd4DV6L1+H1eAPeiDfhzXgL3grsUnaCnWSXscvZFexKdhW7mt33gF3DrmXXsevZDexGdhO7md3CbgX2KXvBXrLP2OfsC/Yl+4p9zf57wL5h37Lv2PfsB/Yj+4n9zH5hvwJ+ii/wJX6Gn+MX+CV+hV/jn/D/6g78B36D3+J3+D3+gD/iT/gz/oK/AkFKIAgkQUaQExQEJUFFUBOcCM4Ef37JwZ3gQdAQtAQdQU8wEIwEE8FMsBCsQJgSCkJJmBHmhAVhSVgR1oQnwjPhhfBK+MdfFN4IvwjvhA/ChrAl7Ah7woFwJJwIZ8KFcAWilEgQSaKMKCcqiEqiiqgmOhGdiS5EV6JXojeid6IPok+iG9EX0Z3oQdQQtUQdUU80EI1EE9FMtBCtQJwSC2JJnBHnxAVxSVwR18Qn4jPxhfhK/Er8RvxO/EH8SXwj/iK+Ez+IG+KWuCPuiQfikXginokX4hVIUhJBIkkykpykIClJKpKa5ERyJrmQXEleSd5I3kk+SD5JbiRfJHeSB0lD0pJ0JD3JQDKSTCQzyUKyAoeUg+AgOWQccg4Fh5JDxaHm13/89s0OLYeOQ89h4DBymDjMHBYOKyBShEBIRIbIEQWiRFR/Y/2Z6BA9YkCMiAkxIxbECsgUKZASmSFzZIEs//b6M9kjB+SInJAzckGuwDHlKDhKjhnHnGPxP64/Ow4cR44Tx5njwnEF8pRckEvyjDz/v9af5SP5RD6TL+Qr8JLyIniRvGQ/YP3Zy8TLzMvCywpUKZWgkj9s/Vk1Uy1UK1Cn1OIHrz+rF+oVOKU/Zf3ZaQV+3vqznw78DrLy9NTqIXgpAAAAAElFTkSuQmCC'

const me = profile('local', {
  name: 'Alexandre Stahmer',
  source: 'custom',
  initials: 'AS',
  color: 'cobalt',
  avatar: { hash: 'sha256:5d8f', mediaType: 'image/png' },
  updatedAt: 1_796_490_000_000,
})

const people = [
  me,
  profile('agent:reviewer', {
    kind: 'agent',
    name: 'Code reviewer',
    defaultName: 'reviewer',
    source: 'nickname',
    nickname: 'Code reviewer',
    initials: 'CR',
    color: 'green',
  }),
  profile('agent:default', { kind: 'agent', name: 'default', initials: 'DE', color: 'ink' }),
  profile('token:ci', { kind: 'service', name: 'CI token', defaultName: 'ci', source: 'custom', initials: 'CI', color: 'ink' }),
  profile('guest:inv_7k2:2', { name: 'Guest 2', defaultName: 'Guest 2', initials: 'G2', color: 'green' }),
  profile('device:phone', { kind: 'device', name: 'Alexandre’s iPhone', defaultName: 'phone', source: 'custom', initials: 'AI', color: 'cobalt' }),
]

const get = (output: Profile) => ({ operation: 'participants.get', reply: { ok: true as const, output } })
const list = (profiles: ReadonlyArray<Profile>) => ({ operation: 'participants.list', reply: { ok: true as const, output: { profiles } } })
const picture = { operation: 'participants.avatar', reply: { ok: true as const, output: { mediaType: 'image/png', base64: pictureBase64 } } }

export default defineScenes({
  plugin: 'participants',
  scenes: [
    {
      id: 'participants-empty',
      label: 'A fresh installation: your default name, and nobody else yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [get(fresh), list([fresh])],
    },
    { id: 'participants-loading', label: 'Reading your profile', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'participants-error',
      label: 'The read was refused',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'participants.get', reply: { ok: false, error: 'ParticipantsStorageFailure: profiles could not be read: database is locked' } },
        { operation: 'participants.list', reply: { ok: false, error: 'ParticipantsStorageFailure: profiles could not be read: database is locked' } },
      ],
    },
    {
      id: 'participants-populated',
      label: 'A name, a picture and a color, and the people and agents you share threads with, one nicknamed',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [get(me), list(people), picture],
    },
    { id: 'participants-phone', label: 'The same profile on a phone', state: 'phone', viewport: 'phone', fixtures: [get(me), list(people), picture] },
  ],
})
