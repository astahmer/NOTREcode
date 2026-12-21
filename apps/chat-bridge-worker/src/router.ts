/**
 * The router lives in `@notrecode/chat-discord` since M60: the Worker's Durable Object and a NOTREcode server holding the
 * Gateway for several servers (D146 PROPOSED) run the same rules over their own SQLite.
 */
export { type Route, type RoutedKind, type RoutedMove, type RoutedPlace, Router, type RouterSql } from '@notrecode/chat-discord/router'
