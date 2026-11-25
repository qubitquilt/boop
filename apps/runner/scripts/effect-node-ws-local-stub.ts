// Build-time compatibility module for Effect's Node WebSocket export.
//
// Bun 1.4's compiler mis-bundles Effect's `export * from "ws"`
// re-export as an undefined namespace. The local review does not use
// WebSocket servers, but Effect's package index loads the re-export.
// These explicit named exports preserve the module graph without the
// compiler bug.

export {
  WebSocket,
  WebSocketServer,
  createWebSocketStream,
} from "ws";
