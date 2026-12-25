# angelia.io

WebSockets Server and Client API for Node.js and the browser, with
rooms support.

The goal of this project is to provide a developer friendly API that
just works™.

## Installation

`npm install angelia.io`

The server needs Node.js 22 or newer. The client runs in browsers: it
keeps its socket in a Web Worker, so it needs `Worker` (and, under a
Content Security Policy, `worker-src blob:`).

## Example

```js
// server.js (node.js)

import Server from 'angelia.io/server'

class FancyChat {
	typing(socket, data) {
		console.log('Im', data ? ' typing' : ' not typing')
	}
	theMessage(socket, data, reply) {
		console.log('the message is', data, socket)
		socket.emit('gotIt', 'thanks')
		reply('yes Im sure')
	}
}

Server.on(FancyChat)

class myConnection {
	connect(socket, request) {
		console.log('socket connected', socket.ip, request.headers)
	}
	disconnect(socket, code, reason) {
		console.log('socket disconnected', socket, code, reason)
	}
}
Server.on(myConnection)

await Server.listen({ port: 3001 })

// index.js (browser)

import Client from 'angelia.io/client'

const socket = new Client({ url: 'ws://localhost:3001' })

socket.emit('typing', true)

setTimeout(async () => {
	socket.emit('typing', false)
	const answer = await socket.request('theMessage', 'hi there!')
	console.log('yep', answer)
}, 5000)

socket.on('gotIt', message => {
	console.log('Server got it', message)
})
```

## Server Documentation (Node.js)

### `Server.listen` Options

| name              | kind    | default     | description                                                                                                   |
| ----------------- | ------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `hostname`        | String  | `127.0.0.1` | the hostname (interface) to bind to                                                                           |
| `port`            | Number  | 3001        | the TCP port to listen on; `0` lets the OS pick one, read it from `Server.port` after `listen()`; an invalid one rejects |
| `path`            | String  | `/angelia`  | the WebSocket path; clients connect to it by putting it in their `url`                                        |
| `maxMessageSize`  | Number  | 5           | max size of a single incoming message, in megabytes                                                           |
| `maxBufferedAmount` | Number | 64          | megabytes a client may leave unread before the server drops it, with code 1006 and reason `slow reader`           |
| `verify`          | Function | undefined  | `({ headers, url }) => boolean`, or a promise of it: whether to accept a connection, asked before it opens; refused with a 403 |
| `skipUTF8Validation` | Boolean | true     | skip UTF-8 validation of incoming frames; pass `false` to close connections that send invalid UTF-8           |
| `cert`            | String  | undefined   | path to a PEM-encoded TLS certificate file. With `privKey`, the server speaks `wss://`; otherwise `ws://`      |
| `privKey`         | String  | undefined   | path to the PEM-encoded private key file                                                                      |
| `trustProxy`      | Boolean \| Number | false | how many trusted proxies are in front, each appending to `X-Forwarded-For`, to read the client IP from it; `true` is one. More than there are makes it spoofable; anything else rejects |
| `watch`           | Boolean | false       | watch the parent directories of `cert` / `privKey` and call `reloadCerts()` on change (Let's Encrypt renewal) |
| `watchDebounceMs` | Number  | 1000        | how long to wait after a watcher event before reloading, so cert + key written together reload once          |

### TLS

Pass `cert` and `privKey` to serve `wss://` directly, or terminate TLS
at a proxy in front and listen on plain `ws://` (with `trustProxy` so
`socket.ip` comes from `X-Forwarded-For`).

```js
await Server.listen({
	port: 3001,
	cert: '/etc/letsencrypt/live/example.com/fullchain.pem',
	privKey: '/etc/letsencrypt/live/example.com/privkey.pem',
	// Auto-reload on Let's Encrypt renewal (off by default)
	watch: true,
})
```

### Who may connect

A browser sends a site's cookies whichever page opens the WebSocket, so
if yours sign people in, accept only your own pages:

```js
await Server.listen({
	verify: ({ headers }) => headers.origin === 'https://example.com',
})
```

### `Server` Object

The default export is a shared server instance that can be imported
from everywhere. To run more than one (another port, tests), create
them with the exported class: `import { Server } from
'angelia.io/server'; const other = new Server()`.

#### List of `Server` Object Properties

| signature                             | kind     | description                                                                            |
| ------------------------------------- | -------- | -------------------------------------------------------------------------------------- |
| `since`                               | Number   | timestamp of when the server started listening                                         |
| `now`                                 | Number   | timestamp that updates every half a second                                             |
| `port`                                | Number   | port used by this server                                                               |
| `hostname`                            | String   | the interface the server listens on                                                    |
| `path`                                | String   | the WebSocket path clients connect to                                                  |
| `served`                              | Number   | count of sockets ever connected                                                        |
| `bytesReceived`                       | Number   | sum of bytes the server has ever received                                              |
| `bytesSent`                           | Number   | sum of bytes sent by the server                                                        |
| `messagesGarbage`                     | Number   | count of messages without a listener, or malformed                                     |
| `messagesReceived`                    | Number   | count of messages ever received                                                        |
| `messagesSent`                        | Number   | count of messages ever sent                                                            |
| `messagesSentCacheHit`                | Number   | count of messages ever sent that were cached                                           |
| `serverErrors`                        | Number   | count of server errors                                                                 |
| `socketErrors`                        | Number   | count of socket errors                                                                 |
| `events`                              | Object   | handlers for client messages, ex: server.events.typing() to dispatch typing to anyone listening to it |
| `hooks`                               | Object   | handlers for the predefined server events below (`connect`, `disconnect`, …)            |
| `listen([options])`                   | Function | starts listening (see the options above); returns a promise                           |
| `on(Class)`                           | Function | attaches all methods of a `Class` as listeners                                         |
| `emit(key, [value])`                  | Function | emits to all connected sockets                                                         |
| `broadcast(sender, key, [value])`     | Function | emits to all connected sockets except sender                                           |
| `send(message)`                       | Function | sends a `Message` to all connected sockets                                             |
| `sendExcept(sender, message)`         | Function | sends a `Message` to all connected sockets except sender                               |
| `sockets`                             | Set      | every currently connected socket                                                       |
| `SocketClass`                         | Class    | class of the sockets it creates, `Socket` unless set before `listen`                   |
| `reloadCerts()`                       | Function | re-read `cert`/`privKey` from disk and swap them in. Open connections are untouched. Safe to call manually (e.g. on `SIGHUP`); the watcher uses it internally |
| `stop()`                              | Function | stops listening and drops every connection; `await using server = new Server()` calls it when the scope ends |

### `Socket` Object

The `socket` object is given to you by a listener

#### List of `Socket` Object Properties

| signature                      | kind     | description                                                                                                                                                                                                                       |
| ------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server`                       | Object   | reference to the server                                                                                                                                                                                                           |
| `ip`                           | String   | ip of the socket                                                                                                                                                                                                                  |
| `userAgent`                    | String   | user agent of the socket                                                                                                                                                                                                          |
| `params`                       | Object   | the params sent via the client constructor (parsed from the WebSocket URL query); includes `connid`, a per-client id stable across reconnects. The reserved `m` param (URL-packed messages) is parsed off and not exposed here |
| `since`                        | Number   | timestamp of first seen                                                                                                                                                                                                           |
| `seen`                         | Number   | timestamp of last received message                                                                                                                                                                                                |
| `closed`                       | Boolean  | whether the socket has disconnected                                                                                                                                                                                               |
| `timedout`                     | Boolean  | whether we lost connection with this socket                                                                                                                                                                                       |
| `bytesSent`                    | Number   | sum of bytes sent to this socket                                                                                                                                                                                                  |
| `bytesReceived`                | Number   | sum of bytes received from this socket                                                                                                                                                                                            |
| `messagesSent`                 | Number   | count of messages sent to this socket                                                                                                                                                                                             |
| `messagesReceived`             | Number   | count of messages received from this socket                                                                                                                                                                                       |
| `rooms`                        | Set      | the rooms this socket is in                                                                                                                                                                                                       |
| `request(key, [value])`        | Function | emits and returns a promise for the client's reply, rejected with an Error whose message starts with `disconnected:` if the socket closes first; without a value the listener gets `null` |
| `emit(key, [value, callback])` | Function | emits to client; with a callback, returns a promise for its result, rejected with an Error whose message starts with `disconnected:` if the socket closes first                                                                                                                                                                                                              |
| `send(message)` | Function | sends a `Message` to the client |
| `disconnect([noReconnect, reason])` | Function | sends what was emitted before and closes the WebSocket; nothing the client sends runs after. Pass `true` to prevent re-connections; `reason` (up to 123 bytes) is sent to the client                                                                                                              |

### `Message`

`emit` encodes once per fan-out, in the tick it sends. A `Message` is
encoded once as it is made, and keeps its encoding for as long as you keep
it, for a payload sent to sockets one at a time or again later, as a list
sent to whoever arrives.

```js
import { Message } from 'angelia.io/server'

const rooms = new Message('rooms', list)

socket.send(rooms)
room.send(rooms)
room.sendExcept(socket, rooms)

// equal text means an equal message
if (rooms.json !== last.json) Server.send(rooms)
```

Later changes to the value never reach the wire, and `toJSON` runs as it
is made rather than as it sends. A message carries no reply callback, as
one belongs to a single socket: use `socket.emit` or `socket.request`.

### Your own `Socket`

Set `Server.SocketClass` before `listen` and each connection is your subclass, so what belongs to a user lives on the socket itself. `toJSON` says what sending a socket sends; by default it sends nothing of it.

```js
import Server, { Socket } from 'angelia.io/server'

class User extends Socket {
	username = ''
	toJSON() {
		return { username: this.username }
	}
}

Server.SocketClass = User
await Server.listen()
```

Listeners, hooks and every `sockets` then give you `User`s. Its constructor gets what `Socket`'s does, so pass them on with `super(...args)` if it has one.

### Server Listeners

Listen to an event by creating a class with any name, and give to
methods the name of the things you want to listen to. Then add the
class to the listeners as `Server.on(MyClass)` and you are done.

On user defined listeners, the listener receives three things as sent
by the client: `socket`, `data` and a `reply` function; Example:
`class FancyChat { typing(socket, data, reply) { console.log(socket, data) }}`.
`reply` is always there to call, and does nothing when the client didn't
ask for one.

What a listener or a room's hook throws goes to the `error` event below,
so one client's message can't take down the server, and the messages after
it still run, as do the other classes listening to the same event. What an
`async` listener rejects with goes there too.

#### Restricting which methods become listeners

By default, **every** method on the class becomes an event handler —
including helpers you might have meant to keep internal. To opt in to
a specific subset, declare a `static listeners` array of method names:

```js
class Chat {
	static listeners = ['typing', 'theMessage']

	typing(socket, data) {
		/* … */
	}
	theMessage(socket, data, reply) {
		/* … */
	}

	formatMessage(text) {
		// not registered — not in the array
		return text.trim()
	}
}
Server.on(Chat)
```

When `static listeners` is omitted, both prototype methods and own
methods of the instance are registered. Private methods (`#name()`)
are never enumerated and are always safe to use for helpers.

A second way to keep helpers off the event surface is to put them on a
base class and extend it. `Server.on(Class)` only enumerates the
immediate prototype, so inherited methods are skipped:

```js
class Helpers {
	formatMessage(text) {
		// not registered — on the parent
		return text.trim()
	}
}
class Chat extends Helpers {
	typing(socket, data) {
		/* … */
	}
	theMessage(socket, data, reply) {
		/* … */
	}
}
Server.on(Chat)
```

#### List of Predefined `Server` Events

There's a bunch of handy predefined events dispatched. They are fired
by the server only and live in `Server.hooks`, apart from the handlers
in `Server.events` that clients call: a client message using one of
these names goes to `garbage`, as does any message that isn't a
`[key, value?]` array. `Server.on(Class)` sorts a class's methods into
the right one by name.

| signature                    | description                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listen()`                   | when the server has started listening                                                                                                             |
| `connect(socket, request)`   | when a socket connects; `request` is `{ headers, url }` from the upgrade — read cookies / auth / custom headers here, it's not kept on the socket |
| `disconnect(socket, code, reason)` | when a socket gets disconnected, with the WebSocket close code and reason (1006 and `''` when the connection just dropped)                                                                                                                |
| `timeout(socket, delay)`     | when we are about to disconnect a timedout socket, gives the delay in milliseconds                                                                |
| `garbage(socket, data)`      | when the client sends a message with no listener, a malformed one, or one named after a predefined event                                         |
| `error(error, socket)`       | when a listener or a reply's callback throws or rejects, or a room's hook or encoding a message throws, with the socket it was for, if any; logged when nothing listens |
| `incoming(socket, messages)` | for debugging: ref to array of incoming messages received before dispatching to listeners                                                         |
| `outgoing(socket, messages)` | for debugging: ref to array of outgoing messages before sending to socket; changing a `Message`'s tuple here never changes what is sent           |

## Client API (Browser)

### `Client` Options

Arguments for the constructor

```js
const socket = new Client({
	url: 'ws://localhost:3001',
	params: function () {
		return { fast: 'data', test: 'a space' }
	},
	noConnect: true,
})
socket.connect()
```

`url` must be `ws://` or `wss://`. Without a path the client connects
to `/angelia`, the server's default; include the path
(`wss://example.com/chat`) when the server sets another `path`.

#### Web Worker

The WebSocket runs in a Web Worker: messages are still stringified and
parsed on the main thread, but the browser's own send and receive work
and the heartbeat happen off it. In Chromium that work is the
expensive part of moving large payloads; Firefox still routes a
worker's socket events through the main thread, so it gains less.
`npm run bench:worker` measures it.

The worker is built from a `blob:` URL so the package needs no extra
file; a Content Security Policy has to allow `worker-src blob:`, or the
client logs that its worker was blocked each time it tries to connect.
Constructing a `Client` where there is no `Worker` throws.

### `Client` API

The client API is similar to regular event handling

| signature                      | kind     | description                                                                                                                                                |
| ------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connected`                    | Boolean  | `true` when the socket is connected else `false`; read-only                                                                                                |
| `connect()`                    | Function | connects to the server, it auto-connects on disconnection                                                                                                  |
| `disconnect([noReconnect, reason])` | Function | sends what was emitted before and disconnects from the server, pass `true` to prevent re-connections; `reason` (up to 123 bytes) is sent to the server                                  |
| `on(key, callback, [{ signal }])` | Function | listens for an event, returns an `off` function to stop listening; aborting `signal` does the same                                                   |
| `emit(key, [value, callback])` | Function | emits data to the server; with a callback, returns a promise for its result, rejected with an Error whose message starts with `reconnecting:` if the connection drops first, or an Error whose message starts with `disconnected:` after `disconnect(true)` |
| `request(key, [value])`        | Function | emits and returns a promise for the server's reply, rejected like `emit`'s; without a value the handler gets `null`                                       |
| `[Symbol.dispose]()`           | Function | `using client = new Client(…)` calls `disconnect(true)` when the scope ends                                                                                |

#### List of Predefined `Client` Events

As in `socket.on('connect', () => console.log('connect happened!'))`.
Don't give server events these names: a server `emit` named `connect`,
`reconnect` or `disconnect` reaches the same listeners.

| signature    | description                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------- |
| `connect`    | **this happens only once** when we connect to the server, any future connection is a `reconnect`         |
| `reconnect`  | if we were connected at least once, then any re-connection will dispatch this event instead of `connect` |
| `disconnect` | when we disconnect from the server                                                                       |

#### Messages sent before connecting

Messages emitted before the first connection opens wait for it. With the
`pack: true` option they ride on the connect URL instead (as many as fit,
in order), a round trip sooner, and are dispatched as soon as the server
accepts the socket; the rest follow over the socket. Packing keeps the handshake's request line within nginx's default 8 KB header
buffer. If that connection fails, they are queued again and later
attempts send everything over the socket, in case the URL itself was
rejected; the server may have taken them already, so pack only what may be
handled twice. Packed messages show up in proxy and server access logs.

The params `m` and `connid` are the client's own; yours by those names are
left out, with an error logged.

#### Reconnect behavior

When a connection that was up for a while drops, the client reconnects
right away. Failed attempts, connections dropped as soon as they
opened, and closes with code 1001 ("going away": a server shutting
down, or the page itself unloading) are retried after a random 2–4s
delay, so clients don't all come back at once and a page being
reloaded doesn't open a second connection on its way out.

The client keeps the heartbeat: every 30s it sends an empty
message to a server it hasn't heard from or written to for
25s, which the server answers, and it takes a
connection silent for over 60s for dead and reconnects. The server drops
a socket it hasn't heard from for as long. These times are fixed.

Going `online` reconnects at once if the client isn't connected. If it is,
it asks the server for an answer, and reconnects when none comes within
seconds, as a network switch leaves connections dead without a word. A
message still arriving by then is no answer yet, however big.

A page Chromium keeps in its back/forward cache holds its connection
open, unanswering, until the server times it out or the page is
restored; either way the client reconnects as it is restored.

A `reply` held across a reconnect is dropped: the server's request it was
for was rejected as its connection closed.

On reconnect, any messages still queued for send are dropped, and
pending reply promises (from `request`, or `emit` with a callback)
reject with an Error whose message starts with `reconnecting:` as soon as the connection drops,
and those of requests made while disconnected as the next attempt starts;
after `disconnect(true)` they reject with an Error whose message starts with `disconnected:`.
A caller that ignores the promise hears nothing of a lost reply, while a
callback that throws still surfaces as an unhandled rejection.
Messages queued before the first connection opened wait for it.
The library can't tell which queued messages are safe to replay (a
typing indicator: yes; a "transfer $100": maybe not), so recovery is
the application's responsibility — listen for the `reconnect` event
and re-send whatever your protocol needs.

## Rooms

### Via a `Rooms` list

1. Create a room class that extends `Room`
2. Create a room list that will allow joining sockets
3. Join a socket in a room, a socket may join multiple rooms. Rooms
   are created when the `id` of the room doesn't exists, and deleted
   when there are no sockets in the room and the room doesn't have the
   flag `persistent`
4. A socket will leave automatically all rooms on disconnection
5. `socket.rooms` is a Set with all the rooms the socket joined
6. `id` is assigned to the room on creation

```js
import { Room, Rooms } from 'angelia.io/server'

class GameRoom extends Room {
	persistent = false

	onCreate(socket) {
		console.log('creating room', this.id, socket)
	}
	onDelete(socket) {
		console.log('deleting room', this.id, socket)
	}

	onJoin(socket) {
		console.log('socket joined room', this.id, socket)
		socket.game = this
		this.emit('user joined', 'data here')
	}
	onLeave(socket) {
		console.log('socket left room', this.id, socket)
		socket.game = undefined
		this.emit('user left', 'data here')
	}
}

// games is a room list
const games = new Rooms(GameRoom)

class Connection {
	connect(socket) {
		games.join(socket, 'room id here')
		socket.game.id === 'room id here'
		console.log(socket.rooms)
		games.leave(socket, 'room id here')

		games.join(socket, 'a different room')
		socket.game.id === 'a different room'
		games.leave(socket, 'a different room')
	}
}

Server.on(Connection)
await Server.listen()
```

#### `Rooms` Class

| signature                             | kind   | description                                    |
| ------------------------------------- | ------ | ---------------------------------------------- |
| `get(id)`                             | method | gets room with such an `id`                    |
| `join(socket, [id])`                  | method | adds socket to room `id`                       |
| `leave(socket, [id])`                 | method | removes socket from room `id`                  |
| `of(socket)`                          | method | iterates the rooms of this list `socket` is in, walking the socket's rooms, not the list's |
| `sockets`                             | Set    | sockets across every room in this list, each once |
| `rooms`                               | Map    | every room in this list, by id                 |
| `emit(key, [value])`                  | method | emits to all sockets in this room list         |
| `broadcast(socket, key, [value])`     | method | emits to other sockets in this room list       |
| `send(message)`                       | method | sends a `Message` to all sockets in this room list |
| `sendExcept(socket, message)`         | method | sends a `Message` to other sockets in this room list |

### Via a `Room`

1. Create a room instance that extends `Room`
2. Join a socket in a room, a socket may join multiple rooms.
3. A socket will leave automatically all rooms on disconnection
4. `socket.rooms` is a Set with all the rooms the socket joined
5. Keep in mind that `onCreate` and `onDelete` are not dispatched when
   you manage the room yourself. The constructor can stand in for
   `onCreate`; only you know when the room is done with.

```js
import { Room } from 'angelia.io/server'

class Lobby extends Room {
	persistent = true
	id = 'lobby'
	onJoin(socket) {
		console.log('socket joined room', this.id, socket)
	}
}

// lobby is just 1 room
const lobby = new Lobby()

class Connection {
	connect(socket) {
		lobby.join(socket)

		lobby.leave(socket)
	}
}

Server.on(Connection)
await Server.listen()
```

#### `Room` Class

| signature                             | kind    | description                                      |
| ------------------------------------- | ------- | ------------------------------------------------ |
| `onCreate(socket)`                    | method  | dispatched when the room is created              |
| `onDelete(socket)`                    | method  | dispatched when the room is deleted              |
| `onJoin(socket)`                      | method  | dispatched when a socket joins the room          |
| `onLeave(socket)`                     | method  | dispatched when a socket leaves the room         |
| `persistent`                          | boolean | to not delete rooms when there are no sockets in |
| `sockets`                             | Set     | sockets in the room                              |
| `emit(key, [value])`                  | method  | emits to all sockets in the room                 |
| `broadcast(socket, key, [value])`     | method  | emits to other sockets in the room               |
| `send(message)`                       | method  | sends a `Message` to all sockets in the room     |
| `sendExcept(socket, message)`         | method  | sends a `Message` to other sockets in the room   |
| `id`                                  | any     | the room id                                      |
| `join(socket)`                        | method  | adds a socket to the room                        |
| `leave(socket)`                       | method  | removes a socket from the room; in a `Rooms` list, an emptied room is deleted unless `persistent` |

### Your own `Emitter`

`Server`, `Room` and `Rooms` send through `Emitter`, which only reads a
`sockets` field. Extend it for something that sends to sockets it doesn't
own, as what a room is doing right now:

```js
import { Emitter } from 'angelia.io/server'

class Match extends Emitter {
	constructor(room) {
		super()
		this.room = room
	}
	get sockets() {
		return this.room.sockets
	}
}
```

### `sockets` in `Server`, `Room` and `Rooms`

A `Set` of sockets, so joins, leaves and disconnects stay O(1) at any
size. Use `size` for the count, `for…of` to walk it, and
`sockets.values().map(…)` / `.filter(…)` or `[...sockets]` for array
methods.

## Typed events

Declare your events in one `declare module` block and every `emit`,
`request`, `on`, `reply`, and `Server.on(Class)` on both sides becomes
type-checked. Without a declaration everything stays loose (`any`), so
this is opt-in — but the DX win is big.

```ts
// types/events.d.ts — or anywhere in your project
declare module 'angelia.io/server' {
	// data the client sends to the server
	interface ServerEvents {
		typing: boolean
		theMessage: string
	}
	// data the server sends to the client
	interface ClientEvents {
		gotIt: string
		bigState: { rows: string[] }
	}
	// reply shapes when the OTHER side handles a callback-bearing emit
	interface ServerReplies {
		theMessage: string // server's reply when client emits `theMessage`
	}
	interface ClientReplies {} // usually empty
}
```

Four interfaces cover the four directions:

| interface       | meaning                                          |
| --------------- | ------------------------------------------------ |
| `ServerEvents`  | payloads the **client emits** (server handles)   |
| `ClientEvents`  | payloads the **server emits** (client handles)   |
| `ServerReplies` | what the **server replies** to a client callback |
| `ClientReplies` | what the **client replies** to a server callback |

With the map in place:

```ts
// server
class Chat {
	typing(socket, data) {
		// data: boolean (inferred from ServerEvents)
	}
	theMessage(socket, data, reply) {
		// data: string
		reply(data.toUpperCase()) // reply arg: string (from ServerReplies)
	}
}
Server.on(Chat)

socket.emit('gotIt', 'yes') // ✓
socket.emit('gotIt', 42) // ✗ type error
socket.emit('unknown', 'x') // ✗ type error

// client
client.emit('typing', true) // ✓
const reply = await client.request('theMessage', 'hi') // reply: string
const length = await client.emit('theMessage', 'hi', r => r.length)
// length: number (promise resolves with cb's return value)

client.on('gotIt', msg => msg.toUpperCase()) // msg: string
```

An interface left empty accepts any key; once it declares one, only the
keys it declares.
Extra methods on listener classes (helpers, predefined events like
`connect` / `disconnect`) are allowed alongside event handlers.

## Authors

- Tito Bouzout https://github.com/titoBouzout
- Anthony K. https://github.com/boredofnames

## URLs

- https://github.com/titoBouzout/angelia.io
- https://www.npmjs.com/package/angelia.io
