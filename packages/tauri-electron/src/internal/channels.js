/**
 * Channel names tauri-electron itself uses between a page and the main
 * process (never app channels), shared by both sides.
 */

/** The renderer bootstrap's synchronous question behind `before-input-event`. */
export const BEFORE_INPUT_CHANNEL = 'tauri-electron:before-input-event'
/** A page's `new Notification()` (web API), shown by the main process (renderer/web-notification.js). */
export const WEB_NOTIFICATION_CHANNEL = 'tauri-electron:web-notification'
/** What became of it (show, click, close, error), sent back to the page. */
export const WEB_NOTIFICATION_EVENT = 'tauri-electron:web-notification-event'
