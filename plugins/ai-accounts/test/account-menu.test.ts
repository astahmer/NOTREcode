import { assert, describe, it } from '@effect/vitest'
import { AccountMenu } from '../src/ui/account-menu.ts'

const base = { checking: false, launchCommand: undefined, profileDir: undefined, at: 0, count: 1 }

describe('AccountMenu.entries', () => {
  it('row: rename, check, usage, earlier, later, remove', () => {
    assert.deepStrictEqual(AccountMenu.entries({ ...base, place: 'row', at: 1, count: 3 }), [
      { value: 'rename', label: 'Rename account', icon: 'pencil' },
      { value: 'check', label: 'Check again', icon: 'refresh', disabled: false },
      { value: 'usage', label: 'Show usage', icon: 'chart' },
      { value: 'earlier', label: 'Move earlier', icon: 'arrowUp', disabled: false },
      { value: 'later', label: 'Move later', icon: 'arrowDown', disabled: false },
      { value: 'remove', label: 'Remove profile…', icon: 'trash' },
    ])
  })

  it('header: catalog instead of earlier and later', () => {
    assert.deepStrictEqual(AccountMenu.entries({ ...base, place: 'header' }), [
      { value: 'rename', label: 'Rename account', icon: 'pencil' },
      { value: 'check', label: 'Check again', icon: 'refresh', disabled: false },
      { value: 'usage', label: 'Show usage', icon: 'chart' },
      { value: 'catalog', label: 'Refresh model catalog', icon: 'model' },
      { value: 'remove', label: 'Remove profile…', icon: 'trash' },
    ])
  })

  it('card: the two moves in this list’s own words, dead unless a neighbour can change places', () => {
    // A card's move changes the drawn order (`web.statusChips`), not routing: hence "in this list" against a row's words.
    assert.deepStrictEqual(AccountMenu.entries({ ...base, place: 'card', earlier: true }), [
      { value: 'rename', label: 'Rename account', icon: 'pencil' },
      { value: 'check', label: 'Check again', icon: 'refresh', disabled: false },
      { value: 'usage', label: 'Show usage', icon: 'chart' },
      { value: 'earlier', label: 'Move earlier in this list', icon: 'arrowUp', disabled: false },
      { value: 'later', label: 'Move later in this list', icon: 'arrowDown', disabled: true },
      { value: 'remove', label: 'Remove profile…', icon: 'trash' },
    ])
  })

  it('offers the command and folder only when there is one to copy, in every place', () => {
    for (const place of ['row', 'header', 'card'] as const) {
      const values = AccountMenu.entries({ place, checking: false, launchCommand: 'codex', profileDir: '/profiles/work', at: 0, count: 1 }).map(
        entry => entry.value,
      )
      assert.includeMembers(values, ['copy-command', 'copy-folder'])
      assert.isBelow(values.indexOf('usage'), values.indexOf('copy-command'))
      assert.isBelow(values.indexOf('copy-folder'), values.indexOf(values.includes('catalog') ? 'catalog' : place === 'row' ? 'earlier' : 'remove'))
    }
  })

  it('earlier is disabled at the first and later at the last', () => {
    const first = AccountMenu.entries({ ...base, place: 'row', at: 0, count: 3 })
    assert.strictEqual(first.find(entry => entry.value === 'earlier')?.disabled, true)
    assert.strictEqual(first.find(entry => entry.value === 'later')?.disabled, false)
    const last = AccountMenu.entries({ ...base, place: 'row', at: 2, count: 3 })
    assert.strictEqual(last.find(entry => entry.value === 'earlier')?.disabled, false)
    assert.strictEqual(last.find(entry => entry.value === 'later')?.disabled, true)
  })

  it('says Checking… and disables check while a check runs', () => {
    const check = AccountMenu.entries({ ...base, place: 'row', checking: true }).find(entry => entry.value === 'check')
    assert.deepStrictEqual(check, { value: 'check', label: 'Checking…', icon: 'refresh', disabled: true })
  })
})

describe('AccountMenu.copyOf', () => {
  it('writes the notice for a local account', () => {
    assert.deepStrictEqual(AccountMenu.copyOf({ value: 'copy-command', launchCommand: 'codex', profileDir: '/profiles/work', host: 'local' }), {
      text: 'codex',
      notice: 'Copied CLI command.',
    })
    assert.deepStrictEqual(AccountMenu.copyOf({ value: 'copy-folder', launchCommand: 'codex', profileDir: '/profiles/work', host: 'local' }), {
      text: '/profiles/work',
      notice: 'Copied folder path.',
    })
  })

  it('names the host when it is not local', () => {
    assert.deepStrictEqual(AccountMenu.copyOf({ value: 'copy-command', launchCommand: 'codex', profileDir: '/profiles/work', host: 'build-host' }), {
      text: 'codex',
      notice: 'Copied CLI command for build-host.',
    })
    assert.deepStrictEqual(AccountMenu.copyOf({ value: 'copy-folder', launchCommand: 'codex', profileDir: '/profiles/work', host: 'build-host' }), {
      text: '/profiles/work',
      notice: 'Copied folder path for build-host.',
    })
  })

  it('is null when there is nothing to copy', () => {
    assert.isNull(AccountMenu.copyOf({ value: 'copy-command', launchCommand: undefined, profileDir: '/profiles/work', host: 'local' }))
    assert.isNull(AccountMenu.copyOf({ value: 'copy-command', launchCommand: null, profileDir: '/profiles/work', host: 'local' }))
    assert.isNull(AccountMenu.copyOf({ value: 'copy-folder', launchCommand: 'codex', profileDir: null, host: 'local' }))
    assert.isNull(AccountMenu.copyOf({ value: 'copy-folder', launchCommand: 'codex', profileDir: undefined, host: 'local' }))
    assert.isNull(AccountMenu.copyOf({ value: 'rename', launchCommand: 'codex', profileDir: '/profiles/work', host: 'local' }))
  })
})
