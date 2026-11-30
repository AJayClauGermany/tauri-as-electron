/**
 * Channel names tauri-electron itself uses between a page and the main
 * process (never app channels), shared by both sides.
 */

/** The renderer bootstrap's synchronous question behind `before-input-event`. */
export const BEFORE_INPUT_CHANNEL = 'tauri-electron:before-input-event'
