/**
 * `ws` (v8) on tauri-electron's own Node layer: WebSocket clients and
 * servers for the main process. The bundler plugins alias `ws` here, because
 * in a webview bundlers pick the package's browser build, a stub that throws
 * ("ws does not work in the browser").
 *
 * The WebSocket protocol (RFC 6455) is implemented once, in JavaScript, on
 * the sockets of the `net` / `tls` shims (tauri-plugin-electron's `node-net`
 * and, for `wss:` and https servers, `node-tls` features): the opening
 * handshake of clients (./ws-client.js) and servers (./ws-server.js, on the
 * `http` server shim's 'upgrade' event), and the frames (./ws-frames.js).
 * No Cargo feature of its own.
 *
 * Covered: `WebSocket` (events 'open', 'message', 'close', 'error', 'ping',
 * 'pong', 'upgrade', 'unexpected-response', 'redirect'; `send`, `ping`,
 * `pong`, `close`, `terminate`, `pause`, `resume`; `binaryType`,
 * `bufferedAmount`, `protocol`, `readyState`, `url`; `addEventListener` and
 * the `on…` attributes), `WebSocketServer` (`port`, `server`, `noServer` +
 * `handleUpgrade`, `path`, `verifyClient`, `handleProtocols`, `clients`) and
 * `createWebSocketStream`.
 *
 * Differences from ws:
 *  - No permessage-deflate. The `perMessageDeflate` option and `send()`'s
 *    `compress` are accepted and ignored: clients do not offer the extension
 *    and servers do not accept it (peers then talk uncompressed, as the
 *    protocol allows), and `extensions` is always ''.
 *  - `WebSocket.Receiver`, `WebSocket.Sender`, `PerMessageDeflate` and
 *    `extension` are not exported.
 *  - The client handshake is not an `http.request()`: the `agent` option is
 *    ignored (one connection per WebSocket, no proxy agents), and the request
 *    object given to 'redirect' / 'unexpected-response' listeners and to
 *    `finishRequest` is a small stand-in (headers, `end`, `abort`, `destroy`).
 *  - `allowSynchronousEvents: false` is ignored (events are emitted as the
 *    frames are parsed).
 *
 * Fallback. A client that cannot get a socket (the feature is off, there is
 * no Tauri, or the page is a sandboxed renderer window) is carried by the
 * webview's own `WebSocket`, behind the same API. A browser decides more by
 * itself, so then:
 *  - `headers`, `origin`, `ca` / `cert` / `key`, `rejectUnauthorized`,
 *    `protocolVersion`, `followRedirects`, `maxPayload` and
 *    `skipUTF8Validation` have no effect (a warning names the ones that were
 *    set), URL credentials are dropped, and the page's origin and the
 *    webview's certificate checks apply;
 *  - there are no 'upgrade', 'unexpected-response', 'redirect', 'ping' or
 *    'pong' events (the webview answers pings itself), and `ping()` /
 *    `pong()` send nothing: only their callbacks run;
 *  - a failed connection is an 'error' without a reason, then 'close';
 *  - `close()` can send 1000 and 3000 to 4999 only (other codes go out as
 *    1000), `terminate()` closes normally but reports 'close' (1006) at once;
 *  - `send()` callbacks run without knowing that the data left, fragments
 *    (`fin: false`) are sent as one message with the last part, and `pause()`
 *    holds events back without stopping the transfer.
 * Servers have no fallback: without `node-net`, `new WebSocketServer({ port })`
 * throws the NotImplementedError naming the feature.
 *
 * Wherever the Node layer is (the main process, windows with
 * `nodeIntegration`), as the built-ins.
 */
import { WebSocket, createWebSocketStream } from './ws-websocket.js'
import { WebSocketServer, parseSubprotocols } from './ws-server.js'

/** ws's `subprotocol.parse(header)`: the Set of names in a `Sec-WebSocket-Protocol` header. */
const subprotocol = { parse: parseSubprotocols }

// The CommonJS shape, `const WebSocket = require('ws')` with everything on the class.
WebSocket.createWebSocketStream = createWebSocketStream
WebSocket.Server = WebSocketServer
WebSocket.subprotocol = subprotocol
WebSocket.WebSocket = WebSocket
WebSocket.WebSocketServer = WebSocketServer

export { WebSocket, WebSocketServer, WebSocketServer as Server, createWebSocketStream, subprotocol }
export default WebSocket
