import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'

import { chromium } from 'playwright'

import { bootServer } from './helpers.js'
import { bootPageServer, clientTests, sleep } from './client.suite.js'
import { TIMEOUT_MS } from '../shared/protocol.js'

// Firefox reloads a page holding a socket instead of caching it, and
// only full Chromium caches pages, with Playwright's switch against it off.
const caching = {
	channel: 'chromium',
	ignoreDefaultArgs: ['--disable-back-forward-cache'],
}

describe('client in a page kept in the back/forward cache', { skip: !existsSync(chromium.executablePath()) && 'browser not installed' }, () => {
	/** @type {Awaited<ReturnType<typeof bootPageServer>>} */
	let pageServer
	/** @type {import('playwright').Browser} */
	let browser
	before(async () => {
		pageServer = await bootPageServer()
		browser = await chromium.launch(caching)
	})
	after(async () => {
		await browser?.close()
		pageServer?.close()
	})

	/** A page with a connected client, navigated away from. */
	const leave = async url => {
		const page = await browser.newPage()
		page.on('pageerror', err => console.error('[cached page]', err))
		await page.goto(pageServer.url)
		await page.waitForFunction(() => window.Client)
		await page.evaluate(url => {
			addEventListener('pageshow', e => (window.restored = e.persisted))
			window.make(url)
		}, url)
		await page.waitForFunction(() => window.client.connected)
		await page.goto(pageServer.url + 'elsewhere')
		return page
	}
	/** Goes back to a page that must come from the cache, and checks it works. */
	const restored = async (page, s) => {
		await page.evaluate(() => history.back())
		await page.waitForFunction(() => window.restored === true)
		await page.waitForFunction(() => window.client.connected)
		s.server.events.shout = (_sock, data, reply) => reply(data.toUpperCase())
		assert.equal(await page.evaluate(() => window.client.request('shout', 'hi')), 'HI')
		assert.deepEqual(await page.evaluate(() => window.log), ['connect', 'disconnect', 'reconnect'])
		assert.equal(s.server.sockets.size, 1)
	}

	it('holds its connection while cached, and reconnects as it is restored', async () => {
		const s = await bootServer()
		const page = await leave(s.baseUrl)
		try {
			await sleep(500)
			assert.equal(s.server.sockets.size, 1, 'held while cached')
			await restored(page, s)
		} finally {
			await page.close()
			await s.stop()
		}
	})

	it('is timed out by the server while cached, and reconnects as it is restored', async () => {
		const s = await bootServer()
		const page = await leave(s.baseUrl)
		try {
			for (const socket of s.server.sockets) socket.seen = s.server.now - (TIMEOUT_MS + 1)
			s.server.sweep()
			assert.equal(s.server.sockets.size, 0, 'timed out')
			await restored(page, s)
		} finally {
			await page.close()
			await s.stop()
		}
	})
})

clientTests(chromium)
