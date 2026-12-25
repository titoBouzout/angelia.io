import {
	NO_RECONNECT,
	PROTOCOL_KEY,
	assertCloseReason,
} from '../shared/protocol.js'

import { MEGABYTE } from './constants.js'
import {
	frame,
	inspect,
	isArray,
	parse,
	stringify,
} from './utils.js'

import { WebSocket } from 'ws'

/** @import { ClientEvents, ClientReplies, EventKey, EventValue } from './index.js' */
/** @import { Message } from './Message.js' */
/** @import { Room } from './Room.js' */
/** @import { Server } from './Server.js' */

const DISCONNECT = frame(stringify([[PROTOCOL_KEY, NO_RECONNECT]]))
// The answer to a client's heartbeat, an empty message: frame once, reuse forever.
const PONG = frame('')

// Rejection message for replies the client can no longer send.
const DISCONNECTED = 'disconnected: the socket closed before the client replied'

// Marks a reply promise as handled, and is the `reply` of a message that asked
// for none; shared so no closure is made per call.
const ignore = () => {}

// Close code for a connection that ended without a close frame, which is
// what `terminate()` does.
const ABNORMAL_CLOSURE = 1006

/** Reason the `disconnect` hook gets for a client that reads too slowly. */
const SLOW_READER = 'slow reader'

/**
 * End a connection without a closing handshake, cleaning up now rather
 * than on the close event.
 *
 * @param {Socket} socket
 * @param {string} [reason] For the `disconnect` hook; the client gets none
 */
export function drop(socket, reason = '') {
	socket.io.terminate()
	socket.onclose(ABNORMAL_CLOSURE, reason)
}

/** `request()`'s callback: resolve with the reply as it is. */
const settle = reply => reply

/** One client connection, handed to every event handler and hook. */
export class Socket {
	/** Last callback id handed out; ids start at 1, as 0 means "none". */
	#lastCallbackId = 0

	/**
	 * @internal Messages waiting for the next batch.
	 * @type {any[]}
	 */
	messages = []
	/**
	 * @internal Replies this socket's client still owes, by callback id.
	 * @type {Map<
	 * 	number,
	 * 	{ fire: (args: any[]) => void; cancel: (err: Error) => void }
	 * >}
	 */
	callbacks = new Map()

	/**
	 * @internal Created by the server for each connection.
	 * @param {WebSocket} io
	 * @param {import('node:http').IncomingMessage} request Upgrade request
	 * @param {Server} server
	 * @param {Record<string, string>} params The connect URL's query params
	 */
	constructor(io, request, server, params) {
		this.server = server
		/** The underlying `ws` WebSocket. */
		this.io = io

		const headers = request.headers
		/** Client IP; from `X-Forwarded-For` when `trustProxy` is set. */
		this.ip = clientIp(request, server.trustProxy)
		this.userAgent = headers['user-agent'] || ''
		/** The connect URL's query params, including `connid`. */
		this.params = params

		this.bytesSent = 0
		this.bytesReceived = 0
		this.messagesSent = 0
		this.messagesReceived = 0

		this.since = server.now
		this.seen = server.now

		this.timedout = false
		this.closed = false

		/** @type {Set<Room>} The rooms this socket is in. */
		this.rooms = new Set()
	}

	/**
	 * Queue a message for the next batch. With a callback, returns a
	 * promise for the callback's result, rejected if the socket closes
	 * before the client replies.
	 *
	 * @template {EventKey<ClientEvents>} K
	 * @overload
	 * @param {K} k
	 * @param {EventValue<ClientEvents, K>} v
	 * @returns {void}
	 */
	/**
	 * @template {EventKey<ClientEvents>} K
	 * @template R
	 * @overload
	 * @param {K} k
	 * @param {EventValue<ClientEvents, K>} v
	 * @param {(reply: EventValue<ClientReplies, K>) => R} callback
	 * @returns {Promise<R>}
	 */
	/**
	 * @param {any} k
	 * @param {any} [v]
	 * @param {Function} [cb]
	 * @returns {Promise<any> | void}
	 */
	emit(k, v, cb) {
		if (cb) {
			const [id, promise] = this.callback(cb)
			this.queue([k, v, id])
			return promise
		}
		this.queue([k, v])
	}

	/**
	 * Queue an encoded message for the next batch.
	 *
	 * @param {Message<any>} message
	 */
	send(message) {
		this.queue(message.tuple)
	}

	/**
	 * @internal Queue a wire tuple; fan-outs pass one tuple to every
	 * recipient so `Server.cacheMessages` encodes it once.
	 * @param {any[]} message
	 */
	queue(message) {
		if (!this.messages.length) {
			this.server.nextQueue(this)
		}
		this.messages.push(message)
	}

	/**
	 * Emit and resolve with the client's reply; rejected with
	 * a `disconnected:` Error if the socket closes first.
	 *
	 * @template {EventKey<ClientEvents>} K
	 * @overload
	 * @param {K} k
	 * @returns {Promise<EventValue<ClientReplies, K>>}
	 */
	/**
	 * @template {EventKey<ClientEvents>} K
	 * @overload
	 * @param {K} k
	 * @param {EventValue<ClientEvents, K>} v
	 * @returns {Promise<EventValue<ClientReplies, K>>}
	 */
	/**
	 * @param {any} k
	 * @param {any} [v]
	 * @returns {Promise<any>}
	 */
	request(k, v) {
		return this.emit(k, v, settle)
	}

	/**
	 * Close the connection, after sending what was emitted before.
	 *
	 * @param {boolean} [noReconnect] Pass `true` to also tell the client
	 *   not to reconnect.
	 * @param {string} [reason] Close reason sent to the client, up to
	 *   123 bytes; longer throws a `RangeError` before anything closes.
	 */
	disconnect(noReconnect, reason = 'server disconnect') {
		assertCloseReason(reason)
		if (this.messages.length) this.processQueue()
		if (noReconnect) {
			this.write(DISCONNECT)
		}
		this.io.close(1000, reason)
		// The closing handshake completes later; we already know the
		// socket is gone, so clean up now. `onclose` is idempotent.
		this.onclose(1000, reason)
	}

	// private

	/** @internal */
	listen() {
		this.io.on('message', this.onmessage)
		this.io.on('close', this.onclose)
		this.io.on('error', this.onerror)
	}

	/** @internal @param {Buffer} raw */
	onmessage = raw => {
		// ws still delivers what arrives before the closing handshake ends.
		if (this.closed) return
		this.seen = this.server.now
		if (raw.length === 0) {
			// Bytes still on their way already show the client we're here.
			if (!this.io.bufferedAmount) this.write(PONG)
			return
		}

		this.server.bytesReceived += raw.length
		this.bytesReceived += raw.length

		const message = raw.toString()
		const messages = this.parse(message)
		if (isArray(messages)) {
			this.dispatch(messages)
		} else {
			this.garbage(messages ?? message)
		}
	}

	/**
	 * @internal
	 * @param {number} code Close code
	 * @param {Buffer | string} reason Close reason
	 */
	onclose = (code, reason) => {
		if (this.closed) return
		this.closed = true
		this.server.sockets.delete(this)

		// An Error captures a stack trace: only build one when it's needed.
		if (this.callbacks.size) {
			const error = new Error(DISCONNECTED)
			for (const pending of this.callbacks.values()) pending.cancel(error)
			this.callbacks.clear()
		}

		// Leaving deletes the room from this.rooms; Set iteration allows that.
		for (const room of this.rooms) {
			try {
				room.leave(this)
			} catch (error) {
				this.server.report(error, this)
			}
		}

		this.server.fire('disconnect', this, code, reason.toString())
	}

	/** @internal @param {Error} err */
	onerror = err => {
		this.server.socketErrors++
		console.error(
			'[angelia.io] socket error, counted in socketErrors. ws closes that connection.',
			err,
		)
	}

	// callbacks

	/**
	 * @internal
	 * @param {Function} c
	 * @returns {[number, Promise<any>]}
	 */
	callback(c) {
		const { promise, resolve, reject } = Promise.withResolvers()
		// Callers using only the callback never read the promise; its
		// rejection on close must not crash the process as unhandled.
		// Callers that await it still get the rejection.
		promise.catch(ignore)
		const id = ++this.#lastCallbackId
		// Already closed: `onclose` won't run again to settle it.
		if (this.closed) {
			reject(new Error(DISCONNECTED))
			return [id, promise]
		}
		this.callbacks.set(id, {
			fire: args => {
				// The client picks `args`, so what they make the callback throw stays here.
				try {
					const result = c(...args)
					resolve(result)
					this.server.watch(result, this)
				} catch (error) {
					reject(error)
					this.server.report(error, this)
				}
			},
			cancel: reject,
		})
		return [id, promise]
	}

	/**
	 * @internal Settle the callback a reply is for.
	 *
	 * @param {unknown} d Reply payload, `[id, args]`
	 * @returns {boolean} Whether `d` answered a pending callback
	 */
	oncallback(d) {
		const pending =
			isArray(d) && isArray(d[1]) && this.callbacks.get(d[0])
		if (!pending) return false
		this.callbacks.delete(d[0])
		pending.fire(d[1])
		return true
	}

	// messages

	/**
	 * @internal
	 * @param {string} o
	 * @returns {unknown} The parsed value, or undefined if not JSON.
	 */
	parse(o) {
		try {
			return parse(o)
		} catch {
			return undefined
		}
	}

	/**
	 * @internal Route an array of parsed messages through the registered event
	 * handlers. `events` only holds client-callable handlers, so past its
	 * type a key needs no validation but the lookup. Stops once the socket
	 * is closed; a handler that throws doesn't stop the messages after it.
	 *
	 * @param {unknown[]} messages
	 */
	dispatch(messages) {
		this.server.messagesReceived += messages.length
		this.messagesReceived += messages.length

		if (!this.server.fire('incoming', this, messages)) return
		let handler
		for (const m of messages) {
			if (this.closed) return
			if (!isArray(m)) {
				this.garbage(m)
			} else if (m[0] === PROTOCOL_KEY) {
				if (!this.oncallback(m[1])) this.garbage(m)
			} else if (isKey(m[0]) && (handler = this.server.events[m[0]])) {
				let replied = false
				const reply = m[2]

						? (...v) => {
								if (replied) {
									console.error(
										`[angelia.io] reply() already called for "${m[0]}": a message gets one reply, so this one was dropped.`,
									)
									return
								}
								replied = true
								this.emit(PROTOCOL_KEY, [m[2], v])
							}
						: ignore
				this.server.run(handler, this, m[1], reply)
			} else {
				this.garbage(m)
			}
		}
	}

	/** @internal @param {unknown} m */
	garbage(m) {
		this.server.messagesGarbage++
		this.server.fire('garbage', this, m)
	}

	/** @internal */
	processQueue() {
		// Reset before running any user hook: `outgoing` may emit mid-drain,
		// and `emit` only re-schedules on an empty queue.
		const messages = this.messages
		this.messages = []
		if (this.io.readyState !== WebSocket.OPEN) return

		this.server.fire('outgoing', this, messages)
		const frames = this.server.cacheMessages(messages, this)
		if (!frames) return
		this.server.messagesSent += messages.length
		this.messagesSent += messages.length
		this.write(frames)
	}

	/**
	 * @internal Write a pre-built frame (see `utils.frame`); dropped once the socket
	 * is closing. A client too far behind in reading is dropped, or what it
	 * doesn't read would pile up in memory. Goes through ws's frame writer instead of `send()`, which
	 * would re-frame per socket. Safe because the server never enables
	 * permessage-deflate nor sends Blobs, the only states that make ws queue.
	 *
	 * @param {Buffer[]} chunks
	 */
	write(chunks) {
		if (this.io.readyState !== WebSocket.OPEN) return
		if (this.io.bufferedAmount > this.server.maxBufferedAmount * MEGABYTE) {
			drop(this, SLOW_READER)
			return
		}
		let bytes = 0
		for (const chunk of chunks) bytes += chunk.length
		this.server.bytesSent += bytes
		this.bytesSent += bytes
		this.io._sender.sendFrame(chunks)
	}

	/** @returns {any} What sending a socket sends; a subclass says what. */
	toJSON() {
		return '[content of socket object omitted for toJSON]'
	}

	/**
	 * `console.log(socket)` shows who it is and how it's doing, not internals.
	 *
	 * @param {number} _depth
	 * @param {import('node:util').InspectOptionsStylized} options
	 * @param {typeof import('node:util').inspect} inspectValue
	 */
	[inspect](_depth, options, inspectValue) {
		const summary = {
			ip: this.ip,
			userAgent: this.userAgent,
			params: this.params,
			closed: this.closed,
			timedout: this.timedout,
			since: this.since,
			seen: this.seen,
			rooms: [...this.rooms].map(room => room.id),
			queued: this.messages.length,
			pendingReplies: this.callbacks.size,
			bytesSent: this.bytesSent,
			bytesReceived: this.bytesReceived,
			messagesSent: this.messagesSent,
			messagesReceived: this.messagesReceived,
		}
		return `Socket ${inspectValue(summary, options)}`
	}
}

/**
 * Whether a parsed key can name an event. Anything else could throw as it
 * is turned into a property name.
 *
 * @param {unknown} key
 * @returns {key is string | number}
 */
const isKey = key => typeof key === 'string' || typeof key === 'number'

/**
 * Client IP, without any `::ffff:` prefix. Each trusted proxy appends the
 * address it was reached from to `X-Forwarded-For`, so the client's is that
 * many entries from the end; those before it are the client's own claims.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {boolean | number} trustProxy
 */
function clientIp(request, trustProxy) {
	const forwarded = request.headers['x-forwarded-for']
	const ip =
		(trustProxy && typeof forwarded === 'string'
			? forwarded.split(',').at(-Number(trustProxy))?.trim()
			: '') ||
		request.socket.remoteAddress ||
		''
	return ip.replace(/^::ffff:/, '')
}
