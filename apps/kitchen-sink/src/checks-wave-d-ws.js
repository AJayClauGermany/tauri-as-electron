// Checks for the `ws` package (WebSocket clients and servers in the main
// process). Everything stays on loopback. Same shape as checks.js and, like
// it, runs unchanged on Electron (the real `ws`) and on Tauri (tauri-electron's
// implementation on its net / http layer: the "node-net" feature of
// tauri-plugin-electron).
import http from 'node:http'
import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'

function check(condition, message) {
  if (!condition) throw new Error(`Check failed: ${message}`)
}

/** A WebSocketServer on a free loopback port. */
async function listen(options = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...options })
  await once(wss, 'listening')
  return { wss, url: `ws://127.0.0.1:${wss.address().port}` }
}

/** Close a server and whatever is still connected to it. */
function shutdown(wss) {
  for (const client of wss.clients) client.terminate()
  return new Promise((resolve) => wss.close(() => resolve()))
}

/** The next message of a socket as `[text, isBinary]`. */
async function nextMessage(ws) {
  const [data, isBinary] = await once(ws, 'message')
  return [isBinary ? data : data.toString(), isBinary]
}

/** How a connection attempt ends: 'open', or the error of the handshake. */
function outcome(ws) {
  return new Promise((resolve) => {
    ws.once('open', () => resolve('open'))
    ws.once('error', (error) => resolve(error.message))
  })
}

export const waveDWsChecks = [
  { id: 'ws: server on port 0, client sends text and binary, fragments and 100 KiB', run: async () => {
    const { wss, url } = await listen()
    const requests = []
    wss.on('connection', (socket, request) => {
      requests.push(request.url)
      socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }))
    })
    const ws = new WebSocket(`${url}/echo?room=1`)
    await once(ws, 'open')
    check(ws.readyState === WebSocket.OPEN && ws.url === `${url}/echo?room=1`, `${ws.readyState} ${ws.url}`)

    ws.send('grüße ✓')
    const [text, textIsBinary] = await nextMessage(ws)
    check(text === 'grüße ✓' && textIsBinary === false, `text: ${text} ${textIsBinary}`)

    ws.send(new Uint8Array([0, 1, 254, 255]))
    const [bytes, bytesAreBinary] = await nextMessage(ws)
    check(Buffer.isBuffer(bytes) && bytes.equals(Buffer.from([0, 1, 254, 255])) && bytesAreBinary === true, `binary: ${bytes.toString('hex')}`)

    // Three frames, one message.
    ws.send('one ', { fin: false })
    ws.send('two ', { fin: false })
    ws.send('three', { fin: true })
    const [joined] = await nextMessage(ws)
    check(joined === 'one two three', `fragments: ${joined}`)

    // Above 64 KiB the frame has a 64-bit length.
    const large = Buffer.alloc(100 * 1024)
    for (let i = 0; i < large.length; i++) large[i] = (i * 31) % 251
    await new Promise((resolve, reject) => ws.send(large, (error) => (error ? reject(error) : resolve())))
    const [echoed] = await nextMessage(ws)
    check(echoed.length === large.length && echoed.equals(large), `large: ${echoed.length} bytes`)

    check(wss.clients.size === 1 && requests[0] === '/echo?room=1', `${wss.clients.size} ${requests[0]}`)
    ws.terminate()
    await once(ws, 'close')
    await shutdown(wss)
    return `text, binary, fragments and ${large.length} bytes echoed`
  } },

  { id: 'ws: ping / pong, subprotocol, close code and reason', run: async () => {
    const { wss, url } = await listen()
    const server = { pings: [], closed: null }
    const serverClosed = new Promise((resolve) => {
      wss.on('connection', (socket) => {
        socket.on('ping', (data) => server.pings.push(data.toString()))
        socket.on('close', (code, reason) => resolve([code, reason.toString()]))
      })
    })
    const ws = new WebSocket(url, ['kitchen.v2', 'kitchen.v1'])
    await once(ws, 'open')
    // Without handleProtocols the server takes the client's first choice.
    check(ws.protocol === 'kitchen.v2', `protocol: ${ws.protocol}`)

    const pong = once(ws, 'pong')
    ws.ping('are you there?')
    const [answer] = await pong
    check(answer.toString() === 'are you there?', `pong: ${answer}`)
    check(server.pings[0] === 'are you there?', `server saw: ${server.pings}`)

    // The server pings: the client answers by itself and reports the ping.
    const [serverSocket] = [...wss.clients]
    const serverPong = once(serverSocket, 'pong')
    const clientPing = once(ws, 'ping')
    serverSocket.ping('from the server')
    check((await clientPing)[0].toString() === 'from the server', 'client ping event')
    check((await serverPong)[0].toString() === 'from the server', 'server pong event')

    const closed = once(ws, 'close')
    ws.close(4321, 'kitchen closed')
    check(ws.readyState === WebSocket.CLOSING, `closing: ${ws.readyState}`)
    const [code, reason] = await closed
    check(code === 4321 && reason.toString() === 'kitchen closed', `client close: ${code} ${reason}`)
    check(ws.readyState === WebSocket.CLOSED, `closed: ${ws.readyState}`)
    const [serverCode, serverReason] = await serverClosed
    check(serverCode === 4321 && serverReason === 'kitchen closed', `server close: ${serverCode} ${serverReason}`)
    await shutdown(wss)
    return `pong "${answer}", protocol ${ws.protocol}, close ${code} "${reason}"`
  } },

  { id: 'ws: http server + noServer / handleUpgrade, verifyClient checks a header', run: async () => {
    const server = http.createServer((req, res) => res.end('plain http'))
    const wss = new WebSocketServer({
      noServer: true,
      verifyClient: (info) => info.req.headers['x-kitchen-token'] === 'open sesame',
    })
    wss.on('connection', (socket, request) => socket.send(`welcome to ${request.url}`))
    server.on('upgrade', (request, socket, head) => {
      if (request.url === '/socket') wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request))
      else socket.destroy()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `ws://127.0.0.1:${server.address().port}/socket`

    const allowed = new WebSocket(url, { headers: { 'X-Kitchen-Token': 'open sesame' } })
    const [greeting] = await nextMessage(allowed)
    check(greeting === 'welcome to /socket', `greeting: ${greeting}`)

    // Without the header the upgrade is answered with 401.
    const refused = await outcome(new WebSocket(url))
    check(refused === 'Unexpected server response: 401', `refused: ${refused}`)

    // A listener gets the HTTP response instead.
    const curious = new WebSocket(url, { headers: { 'X-Kitchen-Token': 'wrong' } })
    curious.on('error', () => {})
    const [request, response] = await once(curious, 'unexpected-response')
    check(response.statusCode === 401, `status: ${response.statusCode}`)
    request.destroy()
    curious.terminate()

    // The same server still answers ordinary requests.
    const body = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${server.address().port}/`, (res) => {
        let text = ''
        res.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('end', () => resolve(text))
      }).on('error', reject)
    })
    check(body === 'plain http', `http: ${body}`)

    allowed.terminate()
    await once(allowed, 'close')
    await shutdown(wss)
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
    return `${greeting}; without the header: ${refused}`
  } },

  { id: 'ws: maxPayload closes with 1009, terminate() with 1006', run: async () => {
    const { wss, url } = await listen({ maxPayload: 64 })
    const serverErrors = []
    wss.on('connection', (socket) => {
      socket.on('error', (error) => serverErrors.push(error.code))
      socket.on('message', (data) => {
        if (data.toString() === 'drop me') socket.terminate()
      })
    })

    const greedy = new WebSocket(url)
    await once(greedy, 'open')
    const greedyClosed = once(greedy, 'close')
    greedy.send(Buffer.alloc(65))
    const [tooBig] = await greedyClosed
    check(tooBig === 1009, `maxPayload close code: ${tooBig}`)
    check(serverErrors[0] === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH', `server error: ${serverErrors}`)

    const dropped = new WebSocket(url)
    await once(dropped, 'open')
    const droppedClosed = once(dropped, 'close')
    dropped.send('drop me')
    const [abnormal, reason] = await droppedClosed
    check(abnormal === 1006 && reason.length === 0, `terminate close code: ${abnormal}`)

    // Sending on a closed socket does not throw; the callback gets the error.
    const late = await new Promise((resolve) => dropped.send('too late', resolve))
    check(/WebSocket is not open: readyState 3 \(CLOSED\)/.test(late?.message), `late send: ${late?.message}`)
    await shutdown(wss)
    return `oversized message: ${tooBig}, terminated: ${abnormal}`
  } },
]
