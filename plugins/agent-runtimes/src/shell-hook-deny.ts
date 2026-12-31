/** The way out of a guard that is itself broken, in the words of the setting that disables it. */
export const disableHint = 'If the guard itself is broken, turn the hook off for launched sessions: notre config set agent-runtimes.shellHook false.'

/** The PreToolUse answer both CLIs read on stdout to refuse the call, with the reason the model sees. */
export const denyOutput = (reason: string) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
