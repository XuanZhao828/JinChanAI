import { createServer, get, type Server } from 'node:http'
import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import { readFileSync } from 'node:fs'
import { expect, it, onTestFinished } from 'vitest'
// @ts-ignore The deployment plugin intentionally ships plain JavaScript.
import { createAdminGateway, frontendBootstrap } from '../plugins/jinchan-brand/gateway.js'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

async function fixture() {
  const upstream = createServer((req, res) => {
    if (req.headers.cookie !== 'owner=valid') { res.writeHead(401); res.end('Authentication required'); return }
    if (req.url === '/login') { res.writeHead(302, { location: '/' }); res.end(); return }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ path: req.url, host: req.headers.host, origin: req.headers.origin, forwarded: req.headers['x-forwarded-host'] }))
  })
  const origin = await listen(upstream)
  const gateway = createAdminGateway({ port: 0, upstream: () => origin })
  const admin = await listen(gateway)
  onTestFinished(async () => { await gateway.shutdown(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())) })
  return { origin, admin }
}

it('retains owner authentication and forwards only to the one configured backend', async () => {
  const { origin, admin } = await fixture()
  expect((await fetch(admin)).status).toBe(401)
  const response = await fetch(admin + '/api/check', { headers: { cookie: 'owner=valid', origin: admin, 'x-forwarded-host': 'evil.test' } })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ path: '/api/check', host: new URL(origin).host, origin })
})

it('rejects hostile Host and cross-origin requests even when a cookie exists', async () => {
  const { admin } = await fixture()
  const cases: Record<string, string>[] = [{ host: 'evil.test' }, { origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site' }]
  for (const headers of cases) {
    const status = await new Promise(resolve => {
      get(admin, { headers: { cookie: 'owner=valid', ...headers } }, response => {
        response.resume(); resolve(response.statusCode)
      })
    })
    expect(status).toBe(403)
  }
})

it('keeps login redirects on the admin entrance', async () => {
  const { admin } = await fixture()
  const response = await fetch(admin + '/login', { headers: { cookie: 'owner=valid' } })
  expect(response.url).toBe(admin + '/')
  expect(response.status).toBe(200)
})

it.each(['3082', '3083'])('selects the entrance and preserves the official title on port %s', port => {
  const window: Record<string, unknown> = {}
  const document = { title: 'DeepSeek Harness', querySelectorAll: () => [], createElement: () => ({}), head: { appendChild() {} } }
  runInNewContext(frontendBootstrap(3083), { window, document, location: { port } })
  expect(window.__JINCHAN_FRONTEND__).toBe(port === '3083' ? 'admin' : 'user')
  expect(document.title).toBe(port === '3083' ? 'DeepSeek Harness' : '金蝉AI平台')
})

it.each(['jinchan-brand', 'jinchan-workbench'])('%s registers no UI overrides on the native admin entrance', name => {
  let plugin: { apply: (ctx: object) => unknown } | undefined
  const window = { __JINCHAN_FRONTEND__: 'admin', __ModuleLoader__: { load: (row: { factory: (require: () => object) => typeof plugin }) => { plugin = row.factory(() => ({})) } } }
  runInNewContext(readFileSync(new URL(`../plugins/${name}/client.js`, import.meta.url), 'utf8'), { window })
  expect(plugin).toBeDefined()
  const context = new Proxy({}, { get() { throw new Error('Admin page must not register Jinchan overrides') } })
  expect(() => plugin!.apply(context)).not.toThrow()
})
