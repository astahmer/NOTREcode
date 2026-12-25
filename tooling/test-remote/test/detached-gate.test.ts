import { stubRows } from './stub-part.ts'

/** Runs that a landing gate holds back or fences in, and runs that move to another host or lose theirs. */
stubRows('runs beside a landing gate or on another host', {
  silent: 4,
  newest: 8,
  fenced: 5,
  alone: 6,
  moves: 7,
  lockwait: 2,
  hosts: 9,
  crawls: 2,
  leaves: 2,
  gate: 5,
  takeover: 3,
  slowed: 2,
  beside: 2,
})
