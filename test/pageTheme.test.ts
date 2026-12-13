import type { Config, Endpoint, PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import { hats, type HatsOptions, type PageColors } from '../src/index.js'

async function confirmPage(
  options: Partial<HatsOptions> = {},
  request: { method?: 'get' | 'post'; token?: string; member?: boolean } = {},
) {
  const { method = 'get', token = 'example-token', member = false } = request
  const config = await hats({
    hatsOf: () => [],
    wear: (user) => user,
    ...options,
  })({ collections: [{ slug: 'users', auth: true, fields: [] }] } as unknown as Config)

  const endpoint = (config.endpoints as Endpoint[]).find((e) => e.path === '/hats/confirm' && e.method === method)!
  const url = new URL('https://site.example/api/hats/confirm')
  url.searchParams.set('token', token)
  const row = { id: 'member', link: 'set', user: 'account', status: 'requested', tokenExpires: '9999-12-31' }
  const req = {
    method: method.toUpperCase(),
    url: url.href,
    headers: new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
    text: async () => url.searchParams.toString(),
    payload: {
      config,
      find: async () => ({ docs: member ? [row] : [] }),
      findByID: async () => ({ id: 'account' }),
      update: async () => row,
    },
  } as unknown as PayloadRequest
  return endpoint.handler(req)
}

describe('confirmation page theme', () => {
  it('preserves the original confirmation page when no theme is given', async () => {
    const response = await confirmPage()
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Link your accounts</title><style>body{font:1rem/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#222;background:#fff}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:1px solid #333;background:#222;color:#fff;cursor:pointer}button:focus-visible{outline:3px solid #c60;outline-offset:2px}@media (prefers-color-scheme:dark){body{color:#eee;background:#111}button{background:#eee;color:#111;border-color:#eee}}</style></head><body><main><h1>Link your accounts</h1><p>Confirm that this account belongs to the person who asked to link it. An administrator reviews the link before it works.</p><form method="post"><input type="hidden" name="token" value="example-token"><button type="submit">Confirm</button></form></main></body></html>`,
    )
  })

  const pageTheme = {
    light: { background: '#FAFAFA', text: '#262626', accent: '#06c', muted: '#555555' },
    dark: { background: '#121212', text: '#F0F0F0', accent: '#99ccff', muted: '#aaaaaa' },
  }
  const light = ':root{color-scheme:light dark;--bg:#FAFAFA;--ink:#262626;--accent:#06c}'
  const dark = '@media (prefers-color-scheme: dark){:root{--bg:#121212;--ink:#F0F0F0;--accent:#99ccff}}'

  it('uses both palettes for the page, button and focus outline', async () => {
    const response = await confirmPage({ pageTheme })
    const html = await response.text()
    expect(html).toContain(light)
    expect(html).toContain(dark)
    expect(html).toContain('color:var(--ink);background:var(--bg)')
    expect(html).toContain('background:var(--accent);border-color:var(--accent);color:var(--bg)')
    expect(html).toContain('outline:3px solid var(--ink)')
    expect(html).not.toMatch(/#555555|#aaaaaa|--muted/)
    expect(Object.fromEntries(response.headers)).toEqual({
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'referrer-policy': 'no-referrer',
    })
  })

  it.each([
    ['style breakout', '</style><script>'],
    ['named color', 'red'],
    ['RGB function', 'rgb(1,2,3)'],
    ['CSS breakout', '#abc;}body{display:none'],
    ['non-string', 123],
    ['oversized string', 'a'.repeat(10_000)],
  ] as const)('falls back for a %s', async (_name, invalid) => {
    const colors = { background: invalid, text: invalid, accent: invalid } as PageColors
    const response = await confirmPage({ pageTheme: { light: colors, dark: colors } })
    const html = await response.text()
    expect(html).toContain(':root{--bg:#fff;--ink:#222;--accent:#222}')
    expect(html).not.toContain('color-scheme:light dark')
    expect(html).toContain('@media (prefers-color-scheme: dark){:root{--bg:#fff;--ink:#222;--accent:#222}}')
    expect(html).not.toContain(String(invalid))
  })

  it('inherits valid light values for missing keys, and sends a palette with an invalid color to its fallback whole', async () => {
    const response = await confirmPage({ pageTheme: {
      light: { background: '#def', accent: '#456789' },
      dark: { text: '#eeeedd', accent: '#fedcba' },
    } })
    const html = await response.text()
    expect(html).toContain(':root{color-scheme:light dark;--bg:#def;--ink:#222;--accent:#456789}')
    expect(html).toContain('@media (prefers-color-scheme: dark){:root{--bg:#def;--ink:#eeeedd;--accent:#fedcba}}')
  })

  it.each([
    { title: 'That link didn’t work', status: 400, token: '' },
    { title: 'Not right now', status: 409, blocked: () => 'Try later' },
    { title: 'Confirmed', status: 200, member: true },
  ])('themes the $status result page', async ({ title, status, token, blocked, member }) => {
    const response = await confirmPage({ pageTheme, blocked }, { method: 'post', token, member })
    expect(response.status).toBe(status)
    const html = await response.text()
    expect(html).toContain(`<h1>${title}</h1>`)
    expect(html).toContain(light)
    expect(html).toContain(dark)
  })

  it('falls a bad dark palette back to the light palette, not to a mix', async () => {
    const html = await (await confirmPage({ pageTheme: { light: { background: '#def', text: '#123', accent: '#456' }, dark: { background: 'red', text: '#fff' } } })).text()
    expect(html).toContain('@media (prefers-color-scheme: dark){:root{--bg:#def;--ink:#123;--accent:#456}}')
  })

  it('ignores a theme that is not an object, and claims dark support only with a dark palette', async () => {
    const plain = await (await confirmPage({})).text()
    for (const odd of [true, 1, 'x', ['#fff'], () => 1]) expect(await (await confirmPage({ pageTheme: odd as never })).text()).toBe(plain)
    expect(await (await confirmPage({ pageTheme: { light: { accent: '#456' } } })).text()).not.toContain('color-scheme:light dark')
    for (const dark of [{}, [], { background: 'red' }]) expect(await (await confirmPage({ pageTheme: { dark: dark as never } })).text()).not.toContain('color-scheme:light dark')
  })
})
