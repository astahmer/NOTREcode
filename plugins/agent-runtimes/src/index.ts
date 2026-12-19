import {
  antigravityAgentId,
  antigravityProtocolId,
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
} from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalRuntimeOptions } from '@notrecode/agent-runtime-contracts/runtime-options'
import { externalAgentPlugin } from './plugin.ts'

export {
  antigravityProtocol,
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

/** OpenAI Codex non-interactive (`codex exec --json`), resuming its own thread per notrecode thread. */
export const codexRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: codexAgentId,
    description: 'OpenAI Codex through `codex exec --json`, resuming its own thread and running in the NOTREcode thread workspace.',
    protocol: codexProtocolId,
    ...options,
  })

/** OpenCode non-interactive (`opencode run --format json --standalone`), resuming its own session per notrecode thread. */
export const opencodeRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: opencodeAgentId,
    description: 'OpenCode through `opencode run --format json --standalone`, resuming its session per thread and running in the thread workspace.',
    protocol: opencodeProtocolId,
    ...options,
  })

/** GitHub Copilot non-interactive (`copilot -p --output-format json`), resuming its own session per notrecode thread. */
export const copilotRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: copilotAgentId,
    description: 'GitHub Copilot through `copilot -p --output-format json`, resuming its session per thread and running in the thread workspace.',
    protocol: copilotProtocolId,
    ...options,
  })

/**
 * Mistral Vibe non-interactive (`vibe -p --output streaming --output-dir`), resuming its session per notrecode thread. Its
 * default model is DeepSeek V4.1 Flash, asked for per turn; `model` overrides it and never touches the user's config.
 */
export const vibeRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: vibeAgentId,
    description: 'Mistral Vibe through `vibe -p --output streaming`, resuming its session per thread and running in the thread workspace.',
    protocol: vibeProtocolId,
    ...options,
  })

/** pi non-interactive (`pi --mode json`), resuming its own session per notrecode thread; read-only tools unless the thread is full-access. */
export const piRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: piAgentId,
    description: 'pi through `pi --mode json`, resuming its session per thread and running in the thread workspace.',
    protocol: piProtocolId,
    ...options,
  })

/** Google's Antigravity CLI non-interactive (`agy -p --output-format stream-json`), resuming its conversation per notrecode thread. */
export const antigravityRuntime = (options: ExternalRuntimeOptions = {}) =>
  externalAgentPlugin({
    id: antigravityAgentId,
    description: 'Google Antigravity through `agy -p --output-format stream-json`, resuming its conversation per thread and running in the thread workspace.',
    protocol: antigravityProtocolId,
    ...options,
  })
