/**
 * Node's `inspector/promises`: `inspector` (./inspector.js) with a Session
 * whose `post()` returns a promise. No session can connect here, so the
 * promise rejects with Node's ERR_INSPECTOR_NOT_CONNECTED.
 */
import { open, close, url, waitForDebugger, console, Session as CallbackSession, Network, NetworkResources } from './inspector.js'

export { open, close, url, waitForDebugger, console, Network, NetworkResources }

export class Session extends CallbackSession {
  async post(method, params) {
    return super.post(method, params)
  }
}

export default { open, close, url, waitForDebugger, console, Session, Network, NetworkResources }
