/**
 * What the terminal channel never carries, whatever a terminal lists.
 *
 * A decision is the person's: the kernel declares the operations that decide a parked gate (`approval: true` —
 * `runs.approve`, `reviews.accept`, `agent.plan.approve`, the hooks, the compositions…), `consentDecisions` names the few
 * that still do not, and a name that decides or sends is refused by its shape as well, so a terminal that declares
 * `tui.approve` cannot smuggle a decision into the channel. The web channel takes the same position
 * (`plugins/webmcp/src/pages.ts`); a model-supplied confirmation answers nothing either way.
 */

/** Decisions on a parked gate the kernel does not flag `approval: true` yet: they still decide one. */
const consentDecisions: ReadonlySet<string> = new Set([
  'runs.reject',
  'reviews.reject',
  'reviews.requestChanges',
  'questions.answer',
  'questions.answerMany',
  'questions.mark',
  'questions.sendReview',
  'questions.markMockup',
  'questions.sendMockup',
])

/** The names that decide or send wherever they come from, refused even when a terminal claims them as an action. */
const decisionShapes = /(?:^|\.)(?:approve|reject|deny|accept|send|answer|submit)$/u

/** The rules the channel applies to every action a terminal lists, as one namespace. */
export class Policies {
  /** The consent decisions the kernel has not flagged `approval: true` yet. */
  static readonly consentDecisions = consentDecisions

  /** A decision a person takes: the kernel's `approval` family, the consent decisions, and a deciding name. */
  static readonly decision = (options: { readonly action: string; readonly approvals: ReadonlySet<string> }): boolean =>
    options.approvals.has(options.action) || consentDecisions.has(options.action) || decisionShapes.test(options.action)

  /** The channel's own control plane, which no call may reach: pairing and the operations that drive a paired terminal. */
  static readonly internal = (action: string): boolean => /^tui\.(?:pair|offers|tools|call)$/u.test(action)

  /** What a call must never reach, directly or by an indirection: the control plane and a person's decision. */
  static readonly control = (options: { readonly action: string; readonly approvals: ReadonlySet<string> }): boolean =>
    Policies.internal(options.action) || Policies.decision(options)
}
