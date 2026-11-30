/**
 * Node's `cluster`, for a process that cannot fork copies of itself: the
 * webview is always the primary and has no workers. Code that asks
 * (`cluster.isPrimary`, `cluster.isWorker`, `cluster.workers`) gets Node's
 * answers for a primary; `setupPrimary()` records its settings and emits
 * 'setup'; `fork()` throws NotImplementedError.
 *
 * Like Node's, the module is an EventEmitter ('setup' is its only event
 * here: no worker ever forks, comes online or exits).
 */
import { EventEmitter } from '../internal/emitter.js'
import { NotImplementedError } from '../internal/runtime.js'
import processShim from '../process.js'

export const isWorker = false
export const isMaster = true
export const isPrimary = true
export const workers = {}
/** What `setupPrimary()` last set (`cluster.settings` on the module object is the same). */
export let settings = {}
export const SCHED_NONE = 1
export const SCHED_RR = 2
/** Node's default: round-robin, except on Windows. */
export const schedulingPolicy = processShim.platform === 'win32' ? SCHED_NONE : SCHED_RR

/** cluster.Worker: the class exists for `instanceof`; no worker is ever created by `fork()`. */
export class Worker extends EventEmitter {
  constructor(options = {}) {
    super()
    this.exitedAfterDisconnect = undefined
    this.state = options?.state ?? 'none'
    this.id = options?.id | 0
    this.process = options?.process
  }

  isDead() {
    return true
  }

  isConnected() {
    return false
  }

  send() {
    return false
  }

  kill() {}

  destroy() {}

  disconnect() {
    return this
  }
}

/** cluster.setupPrimary([settings]): merged into `cluster.settings`, as in Node; 'setup' follows. */
export function setupPrimary(options) {
  settings = {
    args: (processShim.argv ?? []).slice(2),
    exec: processShim.argv?.[1],
    execArgv: processShim.execArgv ?? [],
    silent: false,
    ...cluster.settings,
    ...options,
  }
  const current = (cluster.settings = settings)
  queueMicrotask(() => cluster.emit('setup', current))
}

export const setupMaster = setupPrimary

export function fork() {
  throw new NotImplementedError('cluster.fork', {
    reason: 'unsupported',
    hint: 'A webview cannot fork copies of itself. Start Node.js children with child_process.fork (they can listen on their own ports), or use worker_threads for parallel work.',
  })
}

/** cluster.disconnect([callback]): there are no workers, so the callback is all there is. */
export function disconnect(callback) {
  if (typeof callback === 'function') queueMicrotask(() => callback())
}

const cluster = Object.assign(new EventEmitter(), {
  isWorker, isMaster, isPrimary, Worker, workers, settings, SCHED_NONE, SCHED_RR, schedulingPolicy, setupPrimary, setupMaster, fork, disconnect,
})

export default cluster
