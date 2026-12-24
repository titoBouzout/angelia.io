/**
 * The Client's socket lives in a Web Worker, so the browser's own
 * send/receive work (expensive in Chromium) and the heartbeat stay
 * off the main thread (see `bench/browser`). Only strings cross
 * `postMessage`; everything else stays in Client.
 *
 * @typedef {{
 * 	onopen: () => void
 * 	onmessage: (text: string) => void
 * 	onclose: (code: number) => void
 * 	onerror: (err: unknown) => void
 * }} SocketHandlers
 *
 * @typedef {{
 * 	send: (text: string) => void
 * 	close: (code: number, reason: string) => void
 * 	check: () => void
 * }} Connection
 *
 * @typedef {{
 * 	open: (url: URL, handlers: SocketHandlers) => Connection
 * 	terminate: () => void
 * }} Transport
 */

import { TIMEOUT_MS } from '../shared/protocol.js'

/** How long a server asked whether it's there has to answer. */
const CHECK_MS = 5000

/** Close code of a connection that ended without a close frame. */
const ABNORMAL_CLOSURE = 1006

/**
 * The Client only opens a connection after the previous one closed, so
 * the worker holds at most one socket and no ids are needed. Data frames
 * cross `postMessage` as bare strings; control messages are small
 * `[type, value, reason]` arrays.
 *
 * @returns {Transport}
 */
export function workerTransport() {
	/** @type {Worker | null} */
	let worker = null
	/** @type {SocketHandlers | null} The open connection's handlers. */
	let current = null

	const spawn = () => {
		// Built from source so the package ships one file and works with
		// any bundler; a Content Security Policy must allow `worker-src blob:`.
		const url = URL.createObjectURL(
			new Blob(['(' + workerMain + ')(self)'], {
				type: 'text/javascript',
			}),
		)
		const spawned = new Worker(url)
		URL.revokeObjectURL(url)
		// E.g. blocked by a Content Security Policy. A worker that failed
		// never says its connection closed, so this does.
		spawned.onerror = event => {
			if (worker !== spawned) return
			const handlers = current
			spawned.terminate()
			worker = null
			current = null
			handlers?.onerror(event.message || event)
			handlers?.onclose(ABNORMAL_CLOSURE)
		}
		spawned.onmessage = ({ data }) => {
			const handlers = current
			if (!handlers) return
			if (typeof data === 'string') {
				handlers.onmessage(data)
				return
			}
			const [type, value] = data
			if (type === 'open') handlers.onopen()
			else if (type === 'error') handlers.onerror(value)
			else if (type === 'close') {
				current = null
				handlers.onclose(value)
			}
		}
		return spawned
	}

	return {
		open(url, handlers) {
			const live = (worker ??= spawn())
			current = handlers
			live.postMessage(['connect', url.toString(), TIMEOUT_MS])
			return {
				send: text => live.postMessage(text),
				close: (code, reason) => live.postMessage(['close', code, reason]),
				check: () => live.postMessage(['check', CHECK_MS]),
			}
		},
		terminate() {
			worker?.terminate()
			worker = null
			current = null
		},
	}
}

/**
 * Worker entry point, stringified into the worker's source: it must
 * not reference anything outside its own body.
 *
 * @param {{
 * 	postMessage: (message: any[] | string) => void
 * 	onmessage: ((e: MessageEvent) => void) | null
 * }} scope
 */
function workerMain(scope) {
	/** @type {WebSocket | null} */
	let ws = null
	/** @type {ReturnType<typeof setInterval> | undefined} */
	let heartbeat
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let checking
	let received = 0
	let sent = 0

	/** @param {number} code */
	const closed = code => {
		ws = null
		clearInterval(heartbeat)
		clearTimeout(checking)
		checking = undefined
		scope.postMessage(['close', code])
	}

	// A dead connection never finishes the closing handshake: don't wait for it.
	const abandon = () => {
		const socket = /** @type {WebSocket} */ (ws)
		socket.onmessage = socket.onclose = null
		closed(1006)
		socket.close()
	}

	/** @param {number} timeout */
	const watch = timeout => {
		heartbeat = setInterval(() => {
			const socket = /** @type {WebSocket} */ (ws)
			const now = Date.now()
			if (now - received > timeout) {
				abandon()
			} else if (now - Math.min(received, sent) > timeout / 2 - 5000) {
				// Either way: the server times out a client that only listens.
				sent = now
				socket.send('')
			}
		}, timeout / 2)
	}

	scope.onmessage = ({ data }) => {
		if (typeof data === 'string') {
			if (ws?.readyState === WebSocket.OPEN) {
				sent = Date.now()
				ws.send(data)
			}
			return
		}
		const [type] = data
		if (type === 'connect') {
			const [, url, timeout] = data
			const socket = new WebSocket(url)
			ws = socket
			socket.onopen = () => {
				received = sent = Date.now()
				watch(timeout)
				scope.postMessage(['open'])
			}
			socket.onclose = e => closed(e.code)
			socket.onmessage = e => {
				received = Date.now()
				clearTimeout(checking)
				checking = undefined
				if (e.data !== '') scope.postMessage(e.data)
			}
		} else if (type === 'check') {
			if (ws?.readyState !== WebSocket.OPEN || checking !== undefined) return
			sent = Date.now()
			ws.send('')
			checking = setTimeout(abandon, data[1])
		} else if (type === 'close') {
			const [, code, reason] = data
			try {
				ws?.close(code, reason)
			} catch (err) {
				scope.postMessage(['error', String(err)])
			}
		}
	}
}
