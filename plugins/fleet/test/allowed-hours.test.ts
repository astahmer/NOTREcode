import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { AllowedHours, HostHours } from '../src/allowed-hours.ts'

const decode = Schema.decodeUnknownOption(AllowedHours)
const hours = (over: Partial<AllowedHours> = {}): AllowedHours => ({ days: HostHours.days, from: '00:00', to: '08:00', timeZone: 'Europe/Paris', ...over })
const instant = (text: string) => Date.parse(text)
const hour = 60 * 60_000

describe('the hours a host may work', () => {
  it('opens and closes in the time zone of the host', () => {
    // 2026-12-23 is a Wednesday; Paris is one hour ahead of UTC.
    assert.deepEqual(HostHours.at(hours(), instant('2026-12-23T22:59:00Z')), { open: false, since: null, changesAt: instant('2026-12-23T23:00:00Z') })
    assert.deepEqual(HostHours.at(hours(), instant('2026-12-23T23:00:00Z')), {
      open: true,
      since: instant('2026-12-23T23:00:00Z'),
      changesAt: instant('2026-12-24T07:00:00Z'),
    })
    assert.isFalse(HostHours.at(hours(), instant('2026-12-24T07:00:00Z')).open, 'closed at the end itself')
  })

  it('counts a night that ends the next morning to the day it started', () => {
    const friday = hours({ days: ['friday'], from: '22:00', to: '06:00', timeZone: 'UTC' })
    assert.isTrue(HostHours.at(friday, instant('2026-12-26T05:59:00Z')).open, 'Saturday morning belongs to Friday')
    assert.isFalse(HostHours.at(friday, instant('2026-12-25T05:59:00Z')).open, 'Friday morning belongs to Thursday')
    assert.equal(HostHours.at(friday, instant('2026-12-26T06:00:00Z')).changesAt, instant('2027-01-01T22:00:00Z'), 'the next Friday, over the year')
  })

  it('joins windows that touch, and never closes when they fill the week', () => {
    const evenings = hours({ days: ['monday'], from: '20:00', to: '24:00', timeZone: 'UTC' })
    assert.equal(HostHours.at(evenings, instant('2026-12-21T21:00:00Z')).changesAt, instant('2026-12-22T00:00:00Z'))
    const wholeDays = hours({ days: ['saturday', 'sunday'], from: '00:00', to: '24:00', timeZone: 'UTC' })
    assert.equal(HostHours.at(wholeDays, instant('2026-12-26T12:00:00Z')).changesAt, instant('2026-12-28T00:00:00Z'))
    const always = hours({ from: '09:00', to: '09:00' })
    assert.deepInclude(HostHours.at(always, instant('2026-12-23T12:00:00Z')), { open: true, changesAt: null })
    assert.isNull(HostHours.leftMs(always, instant('2026-12-23T12:00:00Z')))
  })

  it('keeps the local times when the clock changes', () => {
    // Paris goes from 02:00 to 03:00 on 2026-03-29, so that night has seven hours, and October's has nine.
    assert.equal(HostHours.leftMs(hours(), instant('2026-03-28T23:00:00Z')), 7 * hour)
    assert.equal(HostHours.leftMs(hours(), instant('2026-10-24T22:00:00Z')), 9 * hour)
  })

  it('leaves no time while closed and no limit without hours', () => {
    assert.equal(HostHours.leftMs(hours(), instant('2026-12-23T12:00:00Z')), 0)
    assert.equal(HostHours.leftMs(hours(), instant('2026-12-24T06:30:00Z')), hour / 2)
    assert.isNull(HostHours.leftMs(null, instant('2026-12-23T12:00:00Z')))
  })

  it('names the end of the open hours, or while closed of the next ones', () => {
    assert.equal(HostHours.endsAt(hours(), instant('2026-12-24T06:30:00Z')), instant('2026-12-24T07:00:00Z'))
    assert.equal(HostHours.endsAt(hours(), instant('2026-12-24T07:00:00Z')), instant('2026-12-25T07:00:00Z'))
    assert.isNull(HostHours.endsAt(hours({ from: '09:00', to: '09:00' }), instant('2026-12-23T12:00:00Z')))
  })

  it('says the hours and the days that are not every day', () => {
    assert.equal(HostHours.words(hours()), 'Allowed 00:00–08:00')
    assert.equal(HostHours.words(hours({ days: ['friday', 'monday', 'tuesday', 'wednesday', 'thursday'] })), 'Allowed 00:00–08:00 Mon–Fri')
    assert.equal(HostHours.words(hours({ days: ['sunday', 'saturday'] })), 'Allowed 00:00–08:00 Sat, Sun')
  })

  it('takes every day by default and refuses a time or a zone that does not exist', () => {
    const plain = { from: '00:00', to: '08:00', timeZone: 'Europe/Paris' }
    assert.deepEqual(Option.getOrUndefined(decode(plain))?.days, HostHours.days)
    for (const wrong of [{ from: '24:00' }, { to: '8:00' }, { to: '24:30' }, { timeZone: 'Paris' }, { days: [] }, { days: ['someday'] }])
      assert.isTrue(Option.isNone(decode({ ...plain, ...wrong })), JSON.stringify(wrong))
  })
})
