import {
  claudeCodeAgentId,
  claudeCodeProtocolId,
  codexAgentId,
  codexProtocolId,
  copilotAgentId,
  copilotProtocolId,
  opencodeAgentId,
  opencodeProtocolId,
  piAgentId,
  piProtocolId,
  vibeAgentId,
  vibeProtocolId,
  type ExternalRuntimeOptions,
} from '@maocode/agent-runtime-contracts'
import { externalAgentPlugin } from './plugin.ts'

// The contract this adapter implements, re-exported so a consumer or a test reads a runtime's types beside its
// constructors; @maocode/agent-runtime-contracts stays the source and is what a provider imports alone.
export * from '@maocode/agent-runtime-contracts'
export {
  builtinProtocols,
  claudeCodeProtocol,
  codexProtocol,
  copilotProtocol,
  opencodeProtocol,
  piProtocol,
  protocolsLayer,
  vibeProtocol,
  withProtocols,
} from './protocols.ts'
export { externalAgentPlugin } from './plugin.ts'
export { McpGateway, McpGatewayServers, PlainChatRoot } from './mcp-gateway.ts'
export { CliLedger } from './cli-ledger.ts'
export { keeperPlugin } from './keeper/plugin.ts'
export { vibeDefaultModel } from './protocol-vibe.ts'
export { piReadOnlyTools } from './protocol-pi.ts'
export { commandcodeAgentId } from './protocol-commandcode.ts'
export { commandcodeRuntime } from './commandcode-runtime.ts'

/** Claude Code headless (`claude -p --output-format stream-json --input-format stream-json --verbose`). */
export const claudeCodeRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: claudeCodeAgentId,
    description: 'Claude Code through `claude -p`, resuming its own session per thread and running in the thread workspace.',
    protocol: claudeCodeProtocolId,
    ...options,
  })

/** OpenAI Codex non-interactive (`codex exec --json`), resuming its own thread per maocode thread. */
export const codexRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: codexAgentId,
    description: 'OpenAI Codex through `codex exec --json`, resuming its own thread and running in the maocode thread workspace.',
    protocol: codexProtocolId,
    ...options,
  })

/** OpenCode non-interactive (`opencode run --format json --standalone`), resuming its own session per maocode thread. */
export const opencodeRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: opencodeAgentId,
    description: 'OpenCode through `opencode run --format json --standalone`, resuming its session per thread and running in the thread workspace.',
    protocol: opencodeProtocolId,
    ...options,
  })

/** GitHub Copilot non-interactive (`copilot -p --output-format json`), resuming its own session per maocode thread. */
export const copilotRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: copilotAgentId,
    description: 'GitHub Copilot through `copilot -p --output-format json`, resuming its session per thread and running in the thread workspace.',
    protocol: copilotProtocolId,
    ...options,
  })

/**
 * Mistral Vibe non-interactive (`vibe -p --output streaming --output-dir`), resuming its session per maocode thread. Its
 * default model is DeepSeek V4.1 Flash, asked for per turn; `model` overrides it and never touches the user's config.
 */
export const vibeRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: vibeAgentId,
    description: 'Mistral Vibe through `vibe -p --output streaming`, resuming its session per thread and running in the thread workspace.',
    protocol: vibeProtocolId,
    ...options,
  })

/** pi non-interactive (`pi --mode json`), resuming its own session per maocode thread; read-only tools unless the thread is full-access. */
export const piRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: piAgentId,
    description: 'pi through `pi --mode json`, resuming its session per thread and running in the thread workspace.',
    protocol: piProtocolId,
    ...options,
  })
