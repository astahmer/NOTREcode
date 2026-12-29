type AgentInvocationDecision =
  | { readonly kind: 'pass-through'; readonly args: ReadonlyArray<string> }
  | { readonly kind: 'run'; readonly args: ReadonlyArray<string>; readonly command: string | null }
  | { readonly kind: 'refuse'; readonly message: string }

export interface AgentDecisionModule {
  readonly parseAgentCommand: (args: ReadonlyArray<string>) => { readonly command: string | null; readonly informational: boolean }
  readonly flagValueBeforeSeparator: (args: ReadonlyArray<string>, flag: string) => string | null
  readonly hasFlagBeforeSeparator: (args: ReadonlyArray<string>, flag: string) => boolean
  readonly decideAgentInvocation: (args: ReadonlyArray<string>) => AgentInvocationDecision
  readonly STALE: string
  readonly SANDBOX_BLOCKED: string
  readonly DAEMON_UNREACHABLE: string
}

interface AgentChecksumDecision {
  readonly kind: 'match' | 'changed'
  readonly message?: string
}

export interface AgentGuardModule {
  readonly decideAgentIosHelperChecksum: (received: string, recorded: string) => AgentChecksumDecision
}

const loadModule = async <A>(source: string, validate: (value: unknown) => value is A): Promise<A> => {
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  const loaded: unknown = await import(/* @vite-ignore */ url)
  if (!validate(loaded)) {
    throw new Error('generated agent module does not expose the expected functions')
  }
  return loaded
}

const isDecisionModule = (value: unknown): value is AgentDecisionModule => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return (
    'parseAgentCommand' in value &&
    typeof value.parseAgentCommand === 'function' &&
    'flagValueBeforeSeparator' in value &&
    typeof value.flagValueBeforeSeparator === 'function' &&
    'hasFlagBeforeSeparator' in value &&
    typeof value.hasFlagBeforeSeparator === 'function' &&
    'decideAgentInvocation' in value &&
    typeof value.decideAgentInvocation === 'function' &&
    'STALE' in value &&
    typeof value.STALE === 'string' &&
    'SANDBOX_BLOCKED' in value &&
    typeof value.SANDBOX_BLOCKED === 'string' &&
    'DAEMON_UNREACHABLE' in value &&
    typeof value.DAEMON_UNREACHABLE === 'string'
  )
}

export const loadAgentDecisionModule = async (source: string): Promise<AgentDecisionModule> => loadModule(source, isDecisionModule)

const isGuardModule = (value: unknown): value is AgentGuardModule => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return 'decideAgentIosHelperChecksum' in value && typeof value.decideAgentIosHelperChecksum === 'function'
}

export const loadAgentGuardModule = async (source: string): Promise<AgentGuardModule> => loadModule(source, isGuardModule)
