import { describe, expect, it } from 'vitest'

import { hats, switchEntry } from '../src/index.js'
import { groupsOf, helpLine } from '../src/client/model.js'

const PATH = '@extantape/payload-plugin-hats/client#HatSwitcher'
const base = { hatsOf: () => [], wear: () => ({}), sendEmail: async () => {} }
const actionsFor = (adminSwitch?: unknown) => {
  const out = hats({ ...base, ...(adminSwitch === undefined ? {} : { adminSwitch }) } as never)({ collections: [{ slug: 'users', auth: true, fields: [] }] } as never) as unknown as { admin?: { components?: { actions?: unknown[] } } }
  return out.admin?.components?.actions
}

describe('admin header switch: text for the switch', () => {
  it('registers the plain path by default and when given true', () => {
    expect(actionsFor()).toEqual([PATH])
    expect(actionsFor(true)).toEqual([PATH])
  })

  it('registers nothing when switched off', () => {
    expect(actionsFor(false)).toBeUndefined()
  })

  it('passes hatHelp and accountTitles as client props, text only', () => {
    expect(actionsFor({ hatHelp: { admin: 'Full access' }, accountTitles: { current: 'Maintainer account', linked: 'Other account' } })).toEqual([
      { path: PATH, clientProps: { hatHelp: { admin: 'Full access' }, accountTitles: { current: 'Maintainer account', linked: 'Other account' } } },
    ])
  })

  it('drops anything that is not text, so a function never reaches the config', () => {
    const entry = switchEntry({ hatHelp: { a: 'ok', b: (() => 'x') as never, c: 5 as never }, accountTitles: { current: (() => 'x') as never } })
    expect(entry).toEqual({ path: PATH, clientProps: { hatHelp: { a: 'ok' } } })
    expect(switchEntry({ hatHelp: (() => 'x') as never })).toBe(PATH)
    expect(switchEntry({})).toBe(PATH)
  })

  it('drops empty or blank text, so a heading can never come out blank', () => {
    expect(switchEntry({ accountTitles: { current: '', linked: '  ' }, hatHelp: { a: '' } })).toBe(PATH)
    expect(switchEntry({ accountTitles: { current: '', linked: 'Other' } })).toEqual({ path: PATH, clientProps: { accountTitles: { linked: 'Other' } } })
  })

  it('reads a hat’s help line only from the site’s own keys, never from Object.prototype', () => {
    const hat = { id: 'toString' } as never
    const group = { id: 1, email: 'a@example.com', hats: [], current: true } as never
    expect(helpLine({ admin: 'Full access' }, hat, group)).toBeUndefined()
    expect(helpLine({ toString: 'Own line' }, hat, group)).toBe('Own line')
  })
})

describe('switcher headings from plain text', () => {
  const menu = { signedIn: true, account: { id: 1, label: 'a@example.com' }, hats: [], linked: [{ id: 2, label: 'b@example.com', hats: [] }] } as never
  const titles = (opts: Record<string, unknown>) => groupsOf(menu, opts as never).map((g) => g.title)

  it('uses the words as given, and the defaults for any left out', () => {
    expect(titles({ accountTitles: { current: 'Maintainer account' } })).toEqual(['Maintainer account', 'Linked account'])
    expect(titles({ accountTitles: { linked: 'Other account' } })).toEqual(['This account', 'Other account'])
    expect(titles({})).toEqual(['This account', 'Linked account'])
  })

  it('lets accountTitle win when both are set', () => {
    expect(titles({ accountTitle: () => 'Fn', accountTitles: { current: 'Text' } })).toEqual(['Fn', 'Fn'])
  })
})
