import { OperationDenied } from './errors.ts'

/**
 * The refusal for an operation this server does not serve. A credential's own ceiling answers with the same value for
 * an operation it may not call, so a caller cannot tell "not exposed" from "exposed, but not to this credential".
 */
export const notExposed = (operationId: string) =>
  new OperationDenied({
    operationId,
    by: 'transport',
    reason: `${operationId} is not exposed by this server`,
    hint: `Add ${operationId} to server.expose with \`notre config set server.expose '["@default","${operationId}"]'\`, or call it in-process.`,
  })
