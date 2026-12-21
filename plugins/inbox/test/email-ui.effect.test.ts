import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Result } from 'effect'
import { EmailSettingsForm, EmailSettingsMessage, EmailSettingsNoDeps, type EmailSnapshot, LoadEmail, SaveEmail, TestEmail } from '../src/ui/email.ts'
import { emailSettingsSection } from '../src/ui-metadata.ts'

/**
 * Settings › Notifications › Email (M51):
 *
 * 1. before email is set up the section says it is off and Send test waits for a saved relay;
 * 2. the form reads the stored relay, writes the whole value back with the password as `secret:ALIAS` picked from the
 *    secret store, keeps another person's address and the link, and checks the fields before any write;
 * 3. Send test reports the address and the router's answer, and a refusal reads as an alert with the relay's words;
 * 4. the mail the relay refused for good is listed with its reason.
 */

const stored = {
  smtp: { host: 'smtp.example.test', port: 587, security: 'starttls', username: 'bot', password: 'secret:SMTP_PASS' },
  from: 'notrecode <bot@example.test>',
  recipients: { ann: 'ann@example.test', bob: 'bob@example.test' },
  mode: 'each',
  link: 'https://notre.example.test/',
}

const snapshot = (over: Partial<EmailSnapshot> = {}): EmailSnapshot => ({ stored, aliases: ['SMTP_PASS', 'OTHER'], failed: [], me: 'ann', ...over })

describe('Settings › Notifications › Email', () => {
  it('is contributed as an island under the email plugin, so it never owns the inbox form', () => {
    assert.deepStrictEqual(emailSettingsSection.source, { _tag: 'Island', module: '@notrecode/inbox/ui/email' })
    assert.strictEqual(emailSettingsSection.plugin, 'email')
  })

  it('writes the password as a secret reference, keeps the others, and checks a field before any write', () => {
    const form = { ...EmailSettingsForm.fromStored(stored, 'ann'), address: 'ann@new.test', password: 'OTHER' }
    assert.deepStrictEqual(
      EmailSettingsForm.toStored({ form, stored, me: 'ann' }),
      Result.succeed({
        smtp: { host: 'smtp.example.test', port: 587, security: 'starttls', username: 'bot', password: 'secret:OTHER' },
        from: 'notrecode <bot@example.test>',
        recipients: { bob: 'bob@example.test', ann: 'ann@new.test' },
        mode: 'each',
        link: 'https://notre.example.test/',
      }),
    )
    const bad = EmailSettingsForm.toStored({ form: { ...form, host: ' ', port: '99999' }, stored, me: 'ann' })
    assert.deepStrictEqual(Result.isFailure(bad) ? bad.failure.map(issue => issue.field) : [], ['host', 'port'])
  })

  it.effect('before email is set up it says so, and Send test waits for a saved relay', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(EmailSettingsNoDeps, {})
      s.expectHas(LoadEmail.make())
      s.resolve(LoadEmail, EmailSettingsMessage.Loaded({ snapshot: snapshot({ stored: null, failed: null }) }))
      s.expect(Locator.attr('data-email-settings', 'off')).toExist()
      s.expect(Locator.attr('id', 'email-status')).toHaveText('Email is off: name a relay and save to mail notifications you turn email on for.')
      s.expect(Locator.attr('id', 'email-test')).toHaveAttribute('disabled', '')
    }),
  )

  it.effect('Save checks the fields first, then writes the whole value and reads it back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(EmailSettingsNoDeps, {})
      s.resolve(LoadEmail, EmailSettingsMessage.Loaded({ snapshot: snapshot() }))
      s.expect(Locator.attr('id', 'email-host')).toHaveValue('smtp.example.test')
      s.expect(Locator.attr('id', 'email-address')).toHaveValue('ann@example.test')
      s.type(Locator.attr('id', 'email-from'), '')
      s.submit(Locator.attr('id', 'email-form'))
      s.expect(Locator.attr('data-email-issue', 'from')).toExist()
      s.type(Locator.attr('id', 'email-from'), 'bot@example.test')
      s.submit(Locator.attr('id', 'email-form'))
      s.expectExact(SaveEmail.make({ value: { ...stored, from: 'bot@example.test', recipients: { bob: 'bob@example.test', ann: 'ann@example.test' } } }))
      s.resolve(SaveEmail, EmailSettingsMessage.Saved({ notice: 'Saved.' }))
      s.expect(Locator.attr('id', 'email-notice')).toHaveText('Saved.')
      s.resolve(LoadEmail, EmailSettingsMessage.Loaded({ snapshot: snapshot() }))
    }),
  )

  it.effect('Send test names where it went; a refusal is an alert, and the refused mail is listed with its reason', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(EmailSettingsNoDeps, {})
      s.resolve(LoadEmail, EmailSettingsMessage.Loaded({ snapshot: snapshot() }))
      s.click(Locator.attr('id', 'email-test'))
      s.expectExact(TestEmail.make())
      s.expect(Locator.attr('id', 'email-test')).toHaveText('Working…')
      const refused = EmailSettingsForm.testNotice({
        to: 'ann@example.test',
        state: 'failed',
        reason: 'the relay answered 550 5.1.1 mailbox unavailable',
        routed: null,
      })
      s.resolve(TestEmail, EmailSettingsMessage.Tested({ notice: refused, refused: true }))
      s.expect(Locator.attr('id', 'email-error')).toHaveText(refused)
      s.resolve(
        LoadEmail,
        EmailSettingsMessage.Loaded({
          snapshot: snapshot({ failed: [{ title: 'Test notification from notrecode', reason: 'the relay answered 550 5.1.1 mailbox unavailable', at: 0 }] }),
        }),
      )
      s.expect(Locator.attr('data-email-failed')).toHaveCount(1)
      s.expect(Locator.attr('data-email-reason', '0')).toHaveText('the relay answered 550 5.1.1 mailbox unavailable')
    }),
  )

  it('the test notice says whether a rule would mail, beside where the mail went', () => {
    assert.strictEqual(
      EmailSettingsForm.testNotice({ to: 'ann@example.test', state: 'sent', reason: null, routed: { decision: 'suppress', reason: 'default' } }),
      'Test mail sent to ann@example.test. Email stays off until you turn it on for a kind in Settings › Notification rules.',
    )
    assert.strictEqual(
      EmailSettingsForm.testNotice({ to: 'ann@example.test', state: 'sent', reason: null, routed: { decision: 'deliver', reason: 'preference' } }),
      'Test mail sent to ann@example.test. Your Notification rules send this to email.',
    )
  })

  it('a test the relay could not take for now, or whose settings it refuses, never reads as refused for good', () => {
    const later = EmailSettingsForm.testNotice({ to: 'ann@example.test', state: 'failed', reason: '451 4.3.0 try again later', failure: 'later', routed: null })
    assert.include(later, 'was not sent for now')
    assert.include(later, 'Send it again in a moment')
    assert.notInclude(later, 'refused')
    const relay = EmailSettingsForm.testNotice({
      to: 'ann@example.test',
      state: 'failed',
      reason: '535 5.7.8 authentication failed',
      failure: 'relay',
      routed: null,
    })
    assert.include(relay, 'refuses the server settings')
    const mail = EmailSettingsForm.testNotice({
      to: 'ann@example.test',
      state: 'failed',
      reason: '550 5.1.1 mailbox unavailable',
      failure: 'mail',
      routed: null,
    })
    assert.include(mail, 'refused the test mail to ann@example.test for good')
  })
})
