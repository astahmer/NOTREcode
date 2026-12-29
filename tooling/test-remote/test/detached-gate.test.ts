import { stubRows } from './stub-part.ts'

/** Runs that a landing gate holds back or fences in, and runs that move to another host or lose theirs. */
stubRows('runs beside a landing gate or on another host', {
  silent: 4,
  alone: 6,
  lockwait: 2,
  fenced: 5,
  crawls: 2,
  gate: 5,
  seat: 3,
  'seat-turns': 11,
  'seat-behind': 13,
  'line-length': 2,
  renamed: 1,
  moves: 7,
  hosts: 9,
  leaves: 2,
  takeover: 3,
  slowed: 2,
  beside: 2,
  closed: 6,
  'hold-note': 3,
  opening: 9,
  limited: 3,
  'tool-version': 5,
})
