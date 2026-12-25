/**
 * What one client, or one failing handler, can do to everyone else:
 * nothing. Real servers, driven over a raw `ws` WebSocket.
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'

import { WebSocket } from 'ws'

import { Room, Rooms } from '../server/index.js'
import { Server, bootServer, freePort, waitFor } from './helpers.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** @type {Awaited<ReturnType<typeof bootServer>>} */
let s
/** @type {any[]} What the `error` hook got. */
let failures

/** A connection, its server socket, and the messages it got. */
async function join(options) {
	const known = new Set(s.server.sockets)
	const ws = new WebSocket(s.url, options)
	/** @type {any[]} */
	const got = []
	ws.on('message', raw => {
		const text = raw.toString()
		if (text) got.push(...JSON.parse(text))
	})
	await once(ws, 'open')
	await waitFor(() => s.server.sockets.size > known.size)
	const [socket] = [...s.server.sockets].filter(each => !known.has(each))
	return { ws, got, socket, send: messages => ws.send(JSON.stringify(messages)) }
}

const boot = async options => {
	s = await bootServer(options)
	failures = []
	s.server.hooks.error = (error, socket) => failures.push({ error, socket })
}

describe('a failing handler', () => {
	beforeEach(() => boot())
	afterEach(() => s.stop())

	it('goes to the error hook with its socket, and the messages after it still run', async () => {
		const seen = []
		s.server.events.bad = () => {
			throw new Error('app bug')
		}
		s.server.events.good = (_sock, v) => seen.push(v)
		const a = await join()
		a.send([['bad'], ['good', 1]])
		await waitFor(() => seen.length === 1)
		assert.equal(failures[0].error.message, 'app bug')
		assert.equal(failures[0].socket, a.socket)
	})

	it('is logged without an error hook, or when that one fails', async () => {
		s.server.events.bad = () => {
			throw new Error('app bug')
		}
		const original = console.error
		const logged = []
		console.error = (...args) => logged.push(String(args[0]))
		try {
			const a = await join()
			s.server.hooks.error = undefined
			a.send([['bad']])
			await waitFor(() => logged.length === 1)
			s.server.hooks.error = () => {
				throw new Error('hook bug')
			}
			a.send([['bad']])
			await waitFor(() => logged.length === 2)
		} finally {
			console.error = original
		}
		assert.match(logged[0], /a handler failed/)
		assert.match(logged[1], /`error` listener failed/)
	})

	it('that is async is reported too, as is an async reply callback', async () => {
		s.server.events.later = async () => {
			throw new Error('later')
		}
		const a = await join()
		const asked = a.socket.emit('ask', 1, async () => {
			throw new Error('answered')
		})
		a.send([['later'], ['', [1, [1]]]])
		await assert.rejects(asked, /answered/)
		await waitFor(() => failures.length === 2)
		assert.deepEqual(failures.map(({ error, socket }) => [error.message, socket]), [['later', a.socket], ['answered', a.socket]])
	})

	it('does not keep the other classes listening to the event from running', async () => {
		const ran = []
		s.server.on(class {
			both() {
				throw new Error('first')
			}
			disconnect() {
				throw new Error('first')
			}
		})
		s.server.on(class {
			both() {
				ran.push('both')
			}
			disconnect() {
				ran.push('disconnect')
			}
		})
		const a = await join()
		a.send([['both']])
		await waitFor(() => ran.length === 1)
		a.ws.close()
		await waitFor(() => ran.length === 2)
		assert.deepEqual(ran, ['both', 'disconnect'])
		assert.equal(failures.length, 2)
	})

	it('of connect keeps the packed messages from running', async () => {
		const seen = []
		s.server.events.m = () => seen.push(1)
		s.server.hooks.connect = () => {
			throw new Error('not allowed')
		}
		const ws = new WebSocket(`${s.url}?m=${encodeURIComponent('[["m"]]')}`)
		await once(ws, 'open')
		await sleep(50)
		assert.deepEqual(seen, [])
		assert.equal(failures.length, 1)
	})

	it('of a room does not keep a closed socket in the others', async () => {
		let left = 0
		class Bad extends Room {
			onLeave() {
				throw new Error('app bug')
			}
		}
		const list = new Rooms(Bad)
		const room = new Room()
		s.server.hooks.disconnect = () => left++
		const a = await join()
		list.join(a.socket, 'x')
		room.join(a.socket)
		a.ws.close()
		await waitFor(() => left === 1)
		assert.equal(left, 1)
		assert.equal(room.sockets.size, 0)
		assert.equal(list.rooms.size, 0)
		assert.equal(failures.length, 1)
	})
})

describe('what a client can send', () => {
	beforeEach(() => boot())
	afterEach(() => s.stop())

	it('a key that is no name is garbage', async () => {
		const garbage = []
		s.server.hooks.garbage = (_sock, m) => garbage.push(m)
		const a = await join()
		const messages = [[{ toString: 1 }, 1], [['typing'], 1], [null]]
		a.send(messages)
		await waitFor(() => garbage.length === messages.length)
		assert.deepEqual(garbage, messages)
		assert.deepEqual(failures, [])
	})

	it('data too deep to encode, relayed, is reported once and holds up no one', async () => {
		s.server.events.typing = (_sock, v) => s.server.emit('typing', v)
		const a = await join()
		const b = await join()
		const depth = 200_000
		a.ws.send(`[["typing",${'['.repeat(depth)}${']'.repeat(depth)}],["typing",1]]`)
		await waitFor(() => a.got.length === 1 && b.got.length === 1)
		assert.deepEqual([a.got, b.got], [[['typing', 1]], [['typing', 1]]])
		assert.equal(failures.length, 1)
	})

	it('a reply the callback throws on rejects its promise and is reported', async () => {
		const a = await join()
		const named = a.socket.emit('ask', 1, reply => reply.name.length)
		const spread = a.socket.emit('ask', 1, () => 1)
		a.send([['', [1, [null]]], ['', [2, Array(1_000_000).fill(0)]]])
		await assert.rejects(named, TypeError)
		await assert.rejects(spread, RangeError)
		assert.equal(failures.length, 2)
	})

	it('a handler may reply to a message that asked for none', async () => {
		s.server.events.ask = (_sock, v, reply) => reply(v)
		const a = await join()
		a.send([['ask', 1], ['ask', 2, 5]])
		await waitFor(() => a.got.length === 1)
		assert.deepEqual(a.got, [['', [5, [2]]]])
		assert.deepEqual(failures, [])
	})

	it('nothing runs once it was disconnected, in the same batch or after', async () => {
		const seen = []
		s.server.events.kick = sock => sock.disconnect()
		s.server.events.after = () => seen.push('after')
		// A peer that never answers the close frame.
		const peer = connect(s.port, '127.0.0.1')
		peer.write(
			'GET /angelia HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
		)
		await once(peer, 'data')
		const frame = text => Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)])
		peer.write(frame('[["kick"],["after"]]'))
		await waitFor(() => s.server.served === 1 && s.server.sockets.size === 0)
		peer.write(frame('[["after"]]'))
		await sleep(100)
		assert.deepEqual(seen, [])
		peer.destroy()
	})
})

describe('sending', () => {
	beforeEach(() => boot({ maxBufferedAmount: 1 }))
	afterEach(() => s.stop())

	it('a message that has no JSON rejects its reply, and the rest go out', async () => {
		const a = await join()
		const asked = a.socket.request('bad', 1n)
		a.socket.emit('good', 1)
		await assert.rejects(asked, TypeError)
		await waitFor(() => a.got.length === 1)
		a.socket.emit('good', 2)
		await waitFor(() => a.got.length === 2)
		assert.deepEqual(a.got, [['good', 1], ['good', 2]])
	})

	it('disconnect sends what was emitted before it', async () => {
		const a = await join()
		a.socket.emit('why', 'banned')
		a.socket.disconnect(true)
		await once(a.ws, 'close')
		assert.deepEqual(a.got, [['why', 'banned'], ['', 'disconnect']])
	})

	it('drops a client that stops reading', async () => {
		const closes = []
		s.server.hooks.disconnect = (_sock, code, reason) => closes.push([code, reason])
		const a = await join()
		a.ws.pause()
		const payload = 'x'.repeat(500_000)
		for (let i = 0; i < 100 && !a.socket.closed; i++) {
			a.socket.emit('p', payload)
			await sleep(1)
		}
		assert.equal(a.socket.closed, true)
		assert.deepEqual(closes, [[1006, 'slow reader']])
		a.ws.terminate()
	})
})

describe('rooms', () => {
	const fakeSocket = () => /** @type {any} */ ({ rooms: new Set() })

	it('onDelete runs once when onLeave takes everyone else out', () => {
		let deletes = 0
		class Hosted extends Room {
			onLeave() {
				for (const other of this.sockets) this.leave(other)
			}
			onDelete() {
				deletes++
			}
		}
		const list = new Rooms(Hosted)
		const sockets = [fakeSocket(), fakeSocket(), fakeSocket()]
		for (const socket of sockets) list.join(socket, 'x')
		list.leave(sockets[0], 'x')
		assert.equal(deletes, 1)
		assert.equal(list.rooms.size, 0)
		assert.equal(list.sockets.size, 0)
	})

	it('a room whose onCreate closed its socket is deleted', () => {
		let deletes = 0
		class Refusing extends Room {
			onCreate(socket) {
				socket.closed = true
			}
			onDelete() {
				deletes++
			}
		}
		const list = new Rooms(Refusing)
		list.join(fakeSocket(), 'x')
		assert.equal(list.rooms.size, 0)
		assert.equal(deletes, 1)
	})
})

describe('verify', () => {
	before(() =>
		boot({
			verify: async ({ headers }) => {
				if (headers.origin === 'https://broken.example') throw new Error('verify bug')
				return headers.origin === 'https://ours.example'
			},
		}),
	)
	after(() => s.stop())

	const status = async origin => {
		const ws = new WebSocket(s.url, { origin })
		const [, response] = await once(ws, 'unexpected-response')
		ws.on('error', () => {})
		ws.terminate()
		return response.statusCode
	}

	it('lets in what it accepts, and refuses the rest, its own failure included', async () => {
		const a = await join({ origin: 'https://ours.example' })
		a.ws.close()
		assert.equal(await status('https://evil.example'), 403)
		assert.equal(await status('https://broken.example'), 403)
		assert.equal(failures.length, 1)
		assert.equal(s.server.served, 1)
	})
})

describe('trustProxy', () => {
	afterEach(() => s.stop())
	const headers = { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.0.0.1' }

	for (const [trustProxy, ip] of /** @type {const} */ ([
		[false, '127.0.0.1'],
		[true, '10.0.0.1'],
		[2, '203.0.113.9'],
		[9, '127.0.0.1'],
	])) {
		it(`${trustProxy} reads ${ip}`, async () => {
			await boot({ trustProxy })
			const { socket } = await join({ headers })
			assert.equal(socket.ip, ip)
		})
	}
})

describe('listen', () => {
	it('refuses a second call while the first is under way', async () => {
		const server = new Server()
		const first = server.listen({ port: 0 })
		await assert.rejects(server.listen({ port: 0 }), /already called/)
		await first
		await server.stop()
	})

	it('stop() during it stops the server it started', async () => {
		const server = new Server()
		const listening = server.listen({ port: 0 })
		await server.stop()
		await listening
		assert.equal(server.io, null)
	})

	it('rejects an invalid port', async () => {
		for (const port of [70_000, -1, NaN]) {
			await assert.rejects(new Server().listen({ port }), RangeError)
		}
	})

	it('rejects a trustProxy that is no count', async () => {
		for (const trustProxy of /** @type {any[]} */ (['yes', '1', -1, NaN, 0.5])) {
			await assert.rejects(new Server().listen({ port: 0, trustProxy }), RangeError)
		}
	})

	it('a taken port rejects, counts no server error, and can be tried again', async () => {
		const taken = await bootServer()
		const server = new Server()
		await assert.rejects(server.listen({ port: taken.port }), { code: 'EADDRINUSE' })
		assert.equal(server.serverErrors, 0)
		await server.listen({ port: await freePort() })
		await server.stop()
		await taken.stop()
	})

	it('counts an HTTP server error once', async () => {
		const { server, stop } = await bootServer()
		const original = console.error
		console.error = () => {}
		server.httpServer?.emit('error', new Error('x'))
		console.error = original
		assert.equal(server.serverErrors, 1)
		await stop()
	})
})
