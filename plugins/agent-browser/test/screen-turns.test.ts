import { expect, it } from '@effect/vitest'
import { makeTurns } from '../src/ui/screen-turns.ts'

const screen = () => {
  const shown: Array<string> = []
  const dropped: Array<string> = []
  const frame: Array<() => void> = []
  const turns = makeTurns<string>({ show: each => shown.push(each), drop: each => dropped.push(each), onNextFrame: then => frame.push(then) })
  const nextFrame = () => {
    for (const each of frame.splice(0)) each()
  }
  return { turns, shown, dropped, nextFrame }
}

it('shows a picture that comes alone at once', () => {
  const { turns, shown, nextFrame } = screen()
  turns.add('a')
  expect(shown).toEqual(['a'])
  nextFrame()
  turns.add('b')
  expect(shown).toEqual(['a', 'b'])
})

it('gives two pictures of one frame a frame each, and keeps the newest of more', () => {
  const { turns, shown, dropped, nextFrame } = screen()
  for (const each of ['a', 'b']) turns.add(each)
  expect(shown).toEqual(['a'])
  nextFrame()
  expect(shown).toEqual(['a', 'b'])
  for (const each of ['c', 'd']) turns.add(each)
  nextFrame()
  expect([shown, dropped]).toEqual([['a', 'b', 'd'], ['c']])
})

it('shows nothing of a page that is gone', () => {
  const { turns, shown, dropped, nextFrame } = screen()
  for (const each of ['a', 'b']) turns.add(each)
  turns.clear()
  nextFrame()
  expect([shown, dropped]).toEqual([['a'], ['b']])
})
