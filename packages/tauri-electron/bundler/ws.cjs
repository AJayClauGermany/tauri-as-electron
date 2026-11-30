// `ws` under the webpack / rspack plugin. CommonJS, because the package's
// export is the WebSocket class itself (`new (require('ws'))(url)`,
// `require('ws').Server`); `import { WebSocketServer } from 'ws'` still works
// (WebSocket.WebSocketServer).
module.exports = require('../src/native/ws.js').default
