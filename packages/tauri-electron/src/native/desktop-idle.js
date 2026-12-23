/**
 * `node-desktop-idle-v2` and `desktop-idle` (seconds since the last input, from a
 * native addon) on Electron's own `powerMonitor.getSystemIdleTime()`. The
 * bundler plugins alias the packages here.
 */
import { powerMonitor } from '../main/power.js'

export const getIdleTime = () => powerMonitor.getSystemIdleTime()
/** The idle time is read when asked for: there is nothing to start or stop. */
export const startMonitoring = () => {}
export const stopMonitoring = () => {}
export const desktopIdle = { startMonitoring, getIdleTime, stopMonitoring }

export default { desktopIdle, startMonitoring, getIdleTime, stopMonitoring }
