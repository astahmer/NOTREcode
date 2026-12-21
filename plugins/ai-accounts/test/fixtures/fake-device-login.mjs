#!/usr/bin/env node
// A stand-in for the official CLIs at their device-code sign-in: `codex login --device-auth` and
// `copilot login --device-code`. It stands where the trusted configured binary stands, so a test drives the real adapter
// through the real spawner without a subscription, and no test ever contacts a provider.
//
// It answers from its argv and its environment, because the adapter hands a child an argv and an environment and nothing
// else:
//   FAKE_DEVICE_LOGIN_MODE         split | malformed-url | oversized | expired | declined | no-challenge | no-confirm |
//                                  hang | recorded  (default: split)
//   FAKE_DEVICE_LOGIN_EXPECT_HOME  the profile home the adapter pins; "" accepts any
//   FAKE_DEVICE_LOGIN_CODE         the one-time code `split` and the failure modes print (default ABCD-EFGH)
//   FAKE_DEVICE_LOGIN_SENTINEL     a token-like run a CLI might print; no typed event, message or hint may carry it
//   FAKE_DEVICE_LOGIN_EMAIL        the identity `login status` reports, as Codex prints it; none when unset
//
// Before answering it refuses what a real CLI would not be handed: an argv other than the documented device-flow one
// (exit 9), a profile home other than the pinned one (exit 8) and any credential override the adapter has to scrub
// (exit 7). A test that gets an answer therefore knows what reached the child, and a test that expects one of those
// refusals proves the check bites.
const mode = process.env.FAKE_DEVICE_LOGIN_MODE ?? 'split'
const expectedHome = process.env.FAKE_DEVICE_LOGIN_EXPECT_HOME ?? ''
const code = process.env.FAKE_DEVICE_LOGIN_CODE ?? 'ABCD-EFGH'
const sentinel = process.env.FAKE_DEVICE_LOGIN_SENTINEL ?? ''
const email = process.env.FAKE_DEVICE_LOGIN_EMAIL ?? ''

const argv = process.argv.slice(2)
const write = text => process.stdout.write(text)
const writeErr = text => process.stderr.write(text)

/** The credentials that outrank a device-code login, per provider: an inherited one would sign in someone else. */
const overriddenNames = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']

const refuse = (exitCode, why) => {
  writeErr(`${why}\n`)
  process.exit(exitCode)
}

const deviceArgs = argv.includes('--device-auth') ? 'codex' : argv.includes('--device-code') ? 'copilot' : null
const isStatus = argv.length === 2 && argv[0] === 'login' && argv[1] === 'status'
if (!isStatus && !(argv.length === 2 && argv[0] === 'login' && deviceArgs !== null))
  refuse(9, `argv is ${JSON.stringify(argv)}, not a documented device-code sign-in`)

const home = deviceArgs === 'copilot' ? process.env.COPILOT_HOME : process.env.CODEX_HOME
if (expectedHome !== '' && home !== expectedHome) refuse(8, 'the profile home is not the one the adapter pinned')
const inherited = overriddenNames.filter(name => process.env[name] !== undefined)
if (inherited.length > 0) refuse(7, `an ambient credential reached the CLI: ${inherited.join(', ')}`)

/** The device flow as Codex 0.44+ prints it: the header, the link, then the one-time code with its lifetime. */
const codexChallenge = url =>
  [
    'Follow these steps to sign in with ChatGPT using device code:',
    '',
    `1. Open this link in your browser: ${url}`,
    `2. Enter this one-time code: ${code} (expires in 15 minutes)`,
    '',
  ].join('\n')

/** The device flow as Copilot CLI prints it: the code first, then the page the owner opens. */
const copilotChallenge = url => [`! First copy your one-time code: ${code}`, `Press Enter to open ${url} in your browser...`, ''].join('\n')

const codexUrl = 'https://auth.openai.com/codex/device'
const copilotUrl = 'https://github.com/login/device'

if (isStatus) {
  // `codex login status` prints on stderr, and exits 1 when signed out.
  if (mode === 'no-confirm') {
    writeErr('Not logged in\n')
    process.exitCode = 1
  } else writeErr(email === '' ? 'Logged in using ChatGPT\n' : `Logged in using ChatGPT (${email})\n`)
} else {
  const challenge = deviceArgs === 'copilot' ? copilotChallenge(copilotUrl) : codexChallenge(codexUrl)
  if (mode === 'split') {
    // The same answer, cut across writes: a reader that expects one line per chunk learns nothing from it.
    const half = challenge.indexOf('one-time code')
    write(challenge.slice(0, half))
    writeErr(sentinel === '' ? '' : `debug: reusing session ${sentinel}\n`)
    write(challenge.slice(half))
  } else if (mode === 'recorded') {
    write(challenge)
  } else if (mode === 'malformed-url') {
    // A page outside the documented flow, promising the code to whoever opens it: a URL is a claim, not an instruction.
    write(codexChallenge('https://codex-device.example.com/authorize?code=SECRETmustnotleak#fragment'))
  } else if (mode === 'oversized') {
    // A line no challenge lives in: the adapter must bound it, not keep it.
    write('x'.repeat(128 * 1024))
  } else if (mode === 'expired') {
    write(challenge)
    refuse(1, `error: your device code is invalid or has expired\n${sentinel}`)
  } else if (mode === 'declined') {
    write(challenge)
    refuse(1, 'Authorization denied by the account owner.')
  } else if (mode === 'no-challenge') {
    write('Signed in.\n')
  } else if (mode === 'no-confirm') {
    write(challenge)
  } else if (mode === 'hang') {
    // An approval nobody gives: it answers only to a signal, so a test waits on the process table, not on time.
    write(challenge)
    process.on('SIGTERM', () => process.exit(0))
    setInterval(() => {}, 1000)
  } else {
    refuse(2, `unknown mode ${mode}`)
  }
}

// A child whose reader has already given up gets EPIPE, which is the point of `oversized` and never a test failure.
process.stdout.on('error', () => {})
