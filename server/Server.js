import {
	empty,
	frame,
	inspect,
	isArray,
	createFanOut,
	now,
	params,
	stringify,
} from './utils.js'

import {
	DEFAULT_MAX_BUFFERED_AMOUNT_MB,
	DEFAULT_MAX_MESSAGE_SIZE_MB,
	DEFAULT_PORT,
	LIFECYCLE_EVENTS,
	MAX_PORT,
	MEGABYTE,
	encoded,
	framed,
} from './constants.js'
import {
	DEFAULT_PATH,
	PACKED_PARAM,
	TIMEOUT_MS,
} from '../shared/protocol.js'

import { Socket, drop } from './Socket.js'
import { Emitter } from './Emitter.js'

import { nextTick } from 'node:process'
import { readFile } from 'node:fs/promises'
import { watch as fsWatch } from 'node:fs'
import { dirname, basename } from 'node:path'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'

import { WebSocketServer } from 'ws'

// HTTP status of a connection `verify` refuses.
const FORBIDDEN = 403

// Let's Encrypt writes the cert and key in quick succession; coalescing
// avoids two reloads back-to-back.
const DEFAULT_WATCH_DEBOUNCE_MS = 1000

/** @import { EventValue, ServerEvents, ServerReplies } from './index.js' */

/**
 * @typedef {object} ServerListenOptions
 * @property {string} [hostname] Interface to bind to.
 * @property {number} [port] TCP port; `0` lets the OS pick one, readable
 *   from `port` after `listen()`. An invalid one throws a `RangeError`.
 * @property {string} [path] WebSocket path clients connect to.
 * @property {number} [maxMessageSize] Max size of a single incoming
 *   message, in megabytes.
 * @property {number} [maxBufferedAmount] Megabytes a client may leave
 *   unread before the server drops it.
 * @property {(request: ConnectRequest) => boolean | Promise<boolean>} [verify]
 *   Whether to accept a connection, asked before it opens; e.g. check
 *   `headers.origin` when cookies sign people in. Refused with a 403.
 * @property {boolean} [skipUTF8Validation] Skip `ws`'s UTF-8 validation
 *   of incoming text frames; `false` closes connections that send
 *   invalid UTF-8.
 * @property {string} [cert] Path to the PEM-encoded TLS certificate.
 *   With `privKey` the server speaks `wss://`, otherwise `ws://`.
 * @property {string} [privKey] Path to the PEM-encoded private key.
 * @property {boolean | number} [trustProxy] How many trusted proxies are
 *   in front, each appending to `X-Forwarded-For`, to read the client IP
 *   from it; `true` is one. More than there are makes it spoofable.
 * @property {boolean} [watch] Watch `cert` / `privKey` and call
 *   `reloadCerts()` when they change (Let's Encrypt renewals).
 * @property {number} [watchDebounceMs] Wait after a watcher event before
 *   reloading, so cert and key written together reload once.
 */

/**
 * Info about the upgrade request, passed to `connect` and `verify`.
 *
 * @typedef {object} ConnectRequest
 * @property {import('node:http').IncomingHttpHeaders} headers
 * @property {string} url
 */

/**
 * Events the server fires itself.
 *
 * @typedef {object} PredefinedServerHandlers
 * @property {() => void} [listen]
 * @property {(socket: Socket, request: ConnectRequest) => void} [connect]
 * @property {(socket: Socket, code: number, reason: string) => void} [disconnect]
 * @property {(socket: Socket, delay: number) => void} [timeout]
 * @property {(socket: Socket, data: any) => void} [garbage]
 * @property {(socket: Socket, messages: any[]) => void} [incoming]
 * @property {(socket: Socket, messages: any[]) => void} [outgoing]
 * @property {(error: unknown, socket?: Socket) => void} [error]
 */

/**
 * Handlers for the events clients send.
 *
 * @typedef {{
 * 	[K in keyof ServerEvents]?: (
 * 		socket: Socket,
 * 		data: ServerEvents[K],
 * 		reply: (v?: EventValue<ServerReplies, K>) => void,
 * 	) => void
 * }} UserHandlers
 */

/**
 * Shape a listener class instance must satisfy for `Server.on(Class)`.
 *
 * @typedef {UserHandlers & PredefinedServerHandlers} ServerListener
 */

/**
 * Add `handler` under `name`. A lone handler is stored as is, so a
 * dispatch calls it directly; a second one switches to a fan-out. Also
 * merges with a handler assigned straight to `events` / `hooks`.
 *
 * @param {Record<string, any>} registry
 * @param {string} name
 * @param {Function} handler
 */
function register(registry, name, handler) {
	const existing = registry[name]
	if (!existing) {
		registry[name] = handler
	} else if (existing.fns) {
		existing.fns.push(handler)
	} else {
		const fanOut = createFanOut()
		fanOut.fns.push(existing, handler)
		registry[name] = fanOut
	}
}

/**
 * Each listener `register` put under a name.
 *
 * @param {any} handler
 * @returns {Function[]}
 */
const listenersOf = handler => handler.fns ?? [handler]

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {ConnectRequest}
 */
const connectRequest = ({ headers, url = '' }) => ({ headers, url })

/** @param {{ cert: string; privKey: string }} paths */
const readCerts = ({ cert, privKey }) =>
	Promise.all([readFile(cert, 'utf8'), readFile(privKey, 'utf8')])

/**
 * A WebSocket server. Most apps use the shared instance (the default
 * export); create more with `new Server()` to listen on several ports.
 */
export class Server extends Emitter {
	/** @type {ServerListenOptions | null} */
	#listenOptions = null
	/** @type {Promise<void> | null} The `listen()` under way, if any. */
	#starting = null
	/** @type {import('node:fs').FSWatcher[]} */
	#certWatchers = []
	/** @type {NodeJS.Timeout | null} */
	#certReloadTimer = null
	/** @type {NodeJS.Timeout | undefined} */
	#pingTimer
	/** @type {NodeJS.Timeout | undefined} */
	#nowTimer

	/**
	 * @internal Sockets with messages to send.
	 * @type {Socket[]}
	 */
	queue = []
	/**
	 * @internal `queue`'s other buffer.
	 * @type {Socket[]}
	 */
	drained = []
	/**
	 * Class of the sockets it creates; set it before `listen` to have each
	 * connection be a subclass of `Socket`.
	 *
	 * @type {typeof Socket}
	 */
	SocketClass = Socket
	/** @internal */
	cacheSymbol = Symbol('cache')
	/** @internal */
	cached = 1
	/**
	 * @internal This tick's frames, see `cacheMessages`.
	 * @type {Map<unknown, Buffer[]>}
	 */
	cache = new Map()

	constructor() {
		super()

		/** @type {Set<Socket>} Every connected socket. */
		this.sockets = new Set()

		this.hostname = '127.0.0.1'
		this.port = DEFAULT_PORT
		this.path = DEFAULT_PATH


		this.maxMessageSize = DEFAULT_MAX_MESSAGE_SIZE_MB
		this.maxBufferedAmount = DEFAULT_MAX_BUFFERED_AMOUNT_MB

		/**
		 * How many trusted proxies in front append to `x-forwarded-for`.
		 *
		 * @type {boolean | number}
		 */
		this.trustProxy = false

		this.since = 0
		this.now = 0

		this.served = 0
		this.bytesReceived = 0
		this.bytesSent = 0
		this.messagesGarbage = 0
		this.messagesReceived = 0
		this.messagesSent = 0
		this.messagesSentCacheHit = 0
		this.serverErrors = 0
		this.socketErrors = 0

		/**
		 * Handlers for messages clients send, by event name. Call one to
		 * dispatch it yourself: `Server.events.typing(socket, true)`.
		 *
		 * @type {Record<string, any>}
		 */
		this.events = empty()
		/**
		 * Handlers for the events the server fires itself (`connect`, …).
		 *
		 * @type {PredefinedServerHandlers}
		 */
		this.hooks = empty()

		/** @type {WebSocketServer | null} */
		this.io = null
		/** @type {import('node:http').Server | null} */
		this.httpServer = null
	}

	/**
	 * Start listening for WebSocket connections. Serves `wss://` when
	 * `cert` and `privKey` are given, plain `ws://` otherwise.
	 *
	 * @param {ServerListenOptions} [options]
	 */
	async listen(options = {}) {
		// Double-listen would leak the old server and intervals.
		if (this.io || this.#starting) {
			throw new Error(
				'Server.listen() already called: this server is already listening. Call stop() first, or create another Server for a second port.',
			)
		}
		this.#starting = this.#start(options)
		try {
			await this.#starting
		} finally {
			this.#starting = null
		}
	}

	/** @param {ServerListenOptions} options */
	async #start(options) {
		if (!options.cert !== !options.privKey) {
			throw new Error(
				'listen() requires both `cert` and `privKey`, or neither: only one was given. Pass both to serve wss://, neither for ws://.',
			)
		}

		// 0 lets the OS pick; the bound port is read back below.
		const port = +(options.port ?? this.port)
		if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) {
			throw new RangeError(
				`listen() got port ${options.port}; it must be an integer from 0 to ${MAX_PORT}.`,
			)
		}

		// A count that is no count would read the entry a client made up.
		const trustProxy = options.trustProxy ?? false
		if (typeof trustProxy !== 'boolean' && !(Number.isInteger(trustProxy) && trustProxy >= 0)) {
			throw new RangeError(
				`listen() got trustProxy ${trustProxy}; it must be a boolean or how many proxies are in front.`,
			)
		}

		// Read PEMs before mutating any state, so a failed read leaves
		// the server untouched.
		const pems =
			options.cert && options.privKey
				? await readCerts({
						cert: options.cert,
						privKey: options.privKey,
					})
				: null

		this.hostname = options.hostname || this.hostname
		this.port = port

		this.path = options.path || this.path

		const maxMessageSize = +(options.maxMessageSize ?? 0)
		this.maxMessageSize =
			maxMessageSize > 0 ? maxMessageSize : DEFAULT_MAX_MESSAGE_SIZE_MB

		const maxBufferedAmount = +(options.maxBufferedAmount ?? 0)
		this.maxBufferedAmount =
			maxBufferedAmount > 0 ? maxBufferedAmount : DEFAULT_MAX_BUFFERED_AMOUNT_MB

		this.trustProxy = trustProxy

		// No plain-HTTP endpoints: everything but the upgrade is a 404.
		/** @type {import('node:http').RequestListener} */
		const notFound = (_request, response) => {
			response.writeHead(404).end()
		}
		const httpServer = pems
			? createHttpsServer({ cert: pems[0], key: pems[1] }, notFound)
			: createHttpServer(notFound)

		const io = new WebSocketServer({
			server: httpServer,
			path: this.path,
			perMessageDeflate: false,
			clientTracking: false,
			maxPayload: this.maxMessageSize * MEGABYTE,
			// Invalid UTF-8 only decodes to U+FFFD, and browsers never send
			// it, so validating every frame is wasted work by default.
			skipUTF8Validation: options.skipUTF8Validation ?? true,
			verifyClient: options.verify && this.#verifier(options.verify),
		})
		io.on('connection', this.#onconnection)

		try {
			await new Promise((resolve, reject) => {
				// `io` passes on the HTTP server's errors.
				io.once('error', reject)
				// A deeper accept queue than Node's default absorbs reconnect storms.
				const listening = { port: this.port, host: this.hostname, backlog: 1024 }
				httpServer.listen(listening, () => {
					io.off('error', reject)
					resolve(undefined)
				})
			})
		} catch (err) {
			io.close()
			throw err
		}
		io.on('error', this.#onerror)

		const address = httpServer.address()
		if (address && typeof address === 'object') this.port = address.port

		this.io = io
		this.httpServer = httpServer
		this.#listenOptions = options

		this.now = now()
		this.since = this.now

		// `unref` so a stopped server doesn't hold the process alive.
		this.#pingTimer = setInterval(this.sweep, TIMEOUT_MS / 2)
		this.#pingTimer.unref()

		this.#nowTimer = setInterval(this.#updateNow, 500)
		this.#nowTimer.unref()

		console.log(
			`[angelia.io] server listening on ${pems ? 'wss' : 'ws'}://${this.hostname}:${this.port}`,
		)

		if (pems && options.watch) {
			this.#startCertWatcher(
				/** @type {string} */ (options.cert),
				/** @type {string} */ (options.privKey),
				options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS,
			)
		}

		this.hooks.listen?.()
	}

	/**
	 * Re-read cert/privKey from disk and swap them into the running
	 * server. Open connections are untouched; new handshakes use the
	 * new cert. If the files can't be read or don't parse, the current
	 * cert stays in place.
	 */
	async reloadCerts() {
		const options = this.#listenOptions
		const httpServer = this.httpServer
		if (!options?.cert || !options.privKey || !httpServer) return

		let pems
		try {
			pems = await readCerts({
				cert: options.cert,
				privKey: options.privKey,
			})
		} catch (err) {
			console.error(
				'[angelia.io] cert reload skipped: the new cert/key files could not be read. The current cert stays in use.',
				/** @type {Error} */ (err).message,
			)
			return
		}

		try {
			/** @type {import('node:https').Server} */ (
				httpServer
			).setSecureContext({ cert: pems[0], key: pems[1] })
			console.log('[angelia.io] cert reload complete')
		} catch (err) {
			console.error(
				'[angelia.io] cert reload skipped: invalid cert/key in the new files. The current cert stays in use.',
				/** @type {Error} */ (err).message,
			)
		}
	}

	/**
	 * @param {string} certPath
	 * @param {string} privKeyPath
	 * @param {number} debounceMs
	 */
	#startCertWatcher(certPath, privKeyPath, debounceMs) {
		this.#stopCertWatcher()

		const trigger = filename => {
			console.log(
				`[angelia.io] cert file changed: ${filename} (reload in ${debounceMs}ms)`,
			)
			if (this.#certReloadTimer) clearTimeout(this.#certReloadTimer)
			this.#certReloadTimer = setTimeout(
				() => this.reloadCerts(),
				debounceMs,
			)
			this.#certReloadTimer.unref()
		}

		// Watching the parent directory (not the file) catches Let's
		// Encrypt's atomic-rename renewal, which swaps the symlink target.
		/** @type {Map<string, Set<string>>} */
		const names = new Map()
		for (const path of [certPath, privKeyPath]) {
			const dir = dirname(path)
			if (!names.has(dir)) names.set(dir, new Set())
			names.get(dir)?.add(basename(path))
		}
		for (const [dir, files] of names) {
			const watcher = fsWatch(
				dir,
				{ persistent: false },
				(_, filename) => {
					if (filename && files.has(filename)) trigger(filename)
				},
			)
			// e.g. the directory went away; without a listener this would crash.
			watcher.on('error', this.#onerror)
			this.#certWatchers.push(watcher)
		}

		console.log(
			`[angelia.io] watching cert files: ${certPath}, ${privKeyPath}`,
		)
	}

	#stopCertWatcher() {
		for (const watcher of this.#certWatchers) {
			watcher.close()
		}
		this.#certWatchers = []
		if (this.#certReloadTimer) {
			clearTimeout(this.#certReloadTimer)
			this.#certReloadTimer = null
		}
	}

	/**
	 * Register a listener class. Each method becomes an event handler.
	 * If the class declares a `static listeners` array of method names,
	 * only those are registered — useful for keeping helpers off the
	 * event surface. See the "Restricting which methods become
	 * listeners" section in the readme.
	 *
	 * @template {ServerListener} I
	 * @param {(new () => I) & { listeners?: string[] }} listener
	 * @returns {I}
	 */
	on(listener) {
		const instance = new listener()

		// Single-level prototype lookup is intentional: methods on a
		// base class stay hidden from registration.
		const methods = listener.listeners || [
			...Object.getOwnPropertyNames(Object.getPrototypeOf(instance)),
			...Object.getOwnPropertyNames(instance),
		]

		for (const m of methods) {
			// '' listener is reserved
			if (m !== 'constructor' && m !== '') {
				if (typeof instance[m] === 'function') {
					const method = instance[m].bind(instance)
					// Lifecycle names live apart, out of reach of client messages.
					const registry = LIFECYCLE_EVENTS.has(m)
						? this.hooks
						: this.events

					register(registry, m, method)
				}
			}
		}

		return instance
	}

	// private

	/**
	 * @param {import('ws').WebSocket} io
	 * @param {import('node:http').IncomingMessage} request
	 */
	#onconnection = (io, request) => {
		// URL-packed messages come off the params before `connect` sees them.
		const [query, m] = params(request.url, PACKED_PARAM)
		let socket
		try {
			socket = new this.SocketClass(io, request, this, query)
		} catch (error) {
			io.terminate()
			this.report(error)
			return
		}

		socket.listen()

		this.served++

		this.sockets.add(socket)

		const welcomed = this.fire('connect', socket, connectRequest(request))

		// A `connect` listener may have disconnected the socket, or failed
		// before it could.
		if (m !== null && welcomed && !socket.closed) {
			const bytes = Buffer.byteLength(m)
			this.bytesReceived += bytes
			socket.bytesReceived += bytes
			const packed = socket.parse(m)
			if (isArray(packed)) socket.dispatch(packed)
			else socket.garbage(m)
		}

	}

	/**
	 * `verify` as ws takes it. One that fails refuses the connection.
	 *
	 * @param {NonNullable<ServerListenOptions['verify']>} verify
	 * @returns {import('ws').VerifyClientCallbackAsync}
	 */
	#verifier(verify) {
		return async ({ req }, done) => {
			let accepted = false
			try {
				accepted = await verify(connectRequest(req))
			} catch (error) {
				this.report(error)
			}
			done(accepted === true, FORBIDDEN)
		}
	}

	/**
	 * @internal Hand what a handler or hook threw, or rejected with, to the `error` hook, so one
	 * client's message can't take the others down; logged without one.
	 * @param {unknown} error
	 * @param {Socket} [socket]
	 */
	report(error, socket) {
		if (!this.hooks.error) {
			console.error(
				'[angelia.io] a handler failed. The server keeps running; add an `error` listener to handle this.',
				error,
			)
			return
		}
		for (const listener of listenersOf(this.hooks.error)) {
			try {
				listener(error, socket)
			} catch (failure) {
				console.error('[angelia.io] the `error` listener failed:', failure, 'as it was given:', error)
			}
		}
	}

	/**
	 * @internal Report what `result` rejects with, if it's a promise.
	 * @param {unknown} result What a handler or a reply's callback returned
	 * @param {Socket} socket
	 */
	watch(result, socket) {
		if (result instanceof Promise) result.catch(error => this.report(error, socket))
	}

	/**
	 * @internal Call every listener registered as `handler`, reporting what
	 * each throws or rejects with; one failing doesn't keep the rest from
	 * running. Returns whether none threw.
	 * @param {any} handler
	 * @param {Socket} socket
	 * @param {any} a
	 * @param {any} b
	 */
	run(handler, socket, a, b) {
		let fine = true
		for (const listener of listenersOf(handler)) {
			try {
				this.watch(listener(socket, a, b), socket)
			} catch (error) {
				fine = false
				this.report(error, socket)
			}
		}
		return fine
	}

	/**
	 * @internal Call a hook, reporting what it throws. Returns whether it
	 * didn't; true without a listener.
	 * @param {'connect' | 'disconnect' | 'timeout' | 'garbage' | 'incoming' | 'outgoing'} name
	 * @param {Socket} socket
	 * @param {any} [a]
	 * @param {any} [b]
	 */
	fire(name, socket, a, b) {
		const hook = this.hooks[name]
		return !hook || this.run(hook, socket, a, b)
	}

	#onerror = err => {
		this.serverErrors++
		console.error(
			'[angelia.io] server error, counted in serverErrors. The server keeps running.',
			err,
		)
	}

	// queue

	/**
	 * @internal Called from Socket.emit.
	 * @param {Socket} socket
	 */
	nextQueue(socket) {
		if (!this.queue.length) {
			nextTick(this.#processQueue)
		}
		this.queue.push(socket)
	}

	#processQueue = () => {
		// Swap buffers instead of allocating: sockets emitting mid-drain
		// queue into the other one.
		const queue = this.queue
		this.queue = this.drained
		for (const socket of queue) {
			// One socket failing must not leave those after it waiting for good.
			try {
				socket.processQueue()
			} catch (error) {
				this.report(error, socket)
			}
		}
		queue.length = 0
		this.drained = queue
		this.cache.clear()
	}

	/**
	 * The frame of `messages`. Each message stringifies once however many
	 * batches it lands in, and a batch frames once per tick. Byte counters
	 * are bumped in `Socket.write`.
	 *
	 * @internal Called from Socket.processQueue.
	 * @param {any[]} messages
	 * @param {Socket} [socket] Who they go to
	 * @returns {Buffer[] | null} null when none could be encoded
	 */
	cacheMessages(messages, socket) {
		// A fan-out is usually one message: its frame lives on it, for as long as it does.
		if (messages.length === 1) {
			const m = messages[0]
			if (m[framed]) {
				this.messagesSentCacheHit++
			} else {
				const text = this.#encode(m, socket)
				if (!text) return null
				m[framed] = frame(`[${text}]`)
			}
			return m[framed]
		}
		let key = ''
		for (const m of messages) {
			if (!m[this.cacheSymbol]) {
				m[this.cacheSymbol] = this.cached++
			}
			key += m[this.cacheSymbol] + ','
		}
		let batch = this.cache.get(key)
		if (batch) {
			this.messagesSentCacheHit++
		} else {
			const texts = messages.map(m => this.#encode(m, socket)).filter(Boolean)
			if (!texts.length) return null
			batch = frame(`[${texts.join()}]`)
			this.cache.set(key, batch)
		}
		return batch
	}

	/**
	 * The JSON of `message`, or '' for one that has none (circular, too
	 * deep, …): reported once however many sockets it goes to, and left out.
	 *
	 * @param {any} message
	 * @param {Socket} [socket]
	 * @returns {string}
	 */
	#encode(message, socket) {
		if (message[encoded] === undefined) {
			try {
				message[encoded] = stringify(message)
			} catch (error) {
				message[encoded] = ''
				this.report(error, socket)
				// Never sent, so its reply can't come.
				const pending = socket?.callbacks.get(message[2])
				socket?.callbacks.delete(message[2])
				pending?.cancel(/** @type {Error} */ (error))
			}
		}
		return message[encoded]
	}

	#updateNow = () => {
		this.now = now()
	}

	/** @internal Drops sockets gone silent; public so tests can run it. */
	sweep = () => {
		this.#updateNow()
		for (const socket of this.sockets) {
			const delay = this.now - socket.seen

			if (delay > TIMEOUT_MS) {
				socket.timedout = true
				this.fire('timeout', socket, delay)
				drop(socket)
			}
		}
	}

	/** `await using server = …` stops the server when the scope ends. */
	[Symbol.asyncDispose]() {
		return this.stop()
	}

	/** Stop listening. Drops existing connections and frees the port. */
	async stop() {
		// `listen()`'s caller hears of its failure.
		if (this.#starting) await this.#starting.catch(() => {})
		const httpServer = this.httpServer
		const io = this.io

		this.#stopCertWatcher()
		clearInterval(this.#pingTimer)
		clearInterval(this.#nowTimer)
		this.io = null
		this.httpServer = null
		this.#listenOptions = null

		if (!httpServer || !io) return

		for (const socket of this.sockets) {
			drop(socket)
		}
		io.close()
		await new Promise((resolve, reject) => {
			httpServer.close(err => (err ? reject(err) : resolve(undefined)))
			httpServer.closeAllConnections()
		})

		console.log(
			`[angelia.io] server stopped (was on port ${this.port})`,
		)
	}

	toJSON() {
		return '[content of server object omitted for toJSON]'
	}

	/**
	 * `console.log(Server)` shows its state and counters, not every socket.
	 *
	 * @param {number} _depth
	 * @param {import('node:util').InspectOptionsStylized} options
	 * @param {typeof import('node:util').inspect} inspectValue
	 */
	[inspect](_depth, options, inspectValue) {
		const scheme = this.#listenOptions?.cert ? 'wss' : 'ws'
		const summary = {
			listening: this.io !== null,
			url: `${scheme}://${this.hostname}:${this.port}${this.path}`,
			sockets: this.sockets.size,
			served: this.served,
			since: this.since,
			bytesSent: this.bytesSent,
			bytesReceived: this.bytesReceived,
			messagesSent: this.messagesSent,
			messagesReceived: this.messagesReceived,
			messagesSentCacheHit: this.messagesSentCacheHit,
			messagesGarbage: this.messagesGarbage,
			serverErrors: this.serverErrors,
			socketErrors: this.socketErrors,
			events: Object.keys(this.events),
			hooks: Object.keys(this.hooks),
		}
		return `Server ${inspectValue(summary, options)}`
	}
}

/** The shared server instance. */
export default new Server()
