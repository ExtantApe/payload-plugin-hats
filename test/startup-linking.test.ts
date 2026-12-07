import { describe, expect, it } from 'vitest'

import { hats } from '../src/index.js'

/** A mistyped canBeLinked or disable must stop the plugin starting, never leave the check off. */
const base = { hatsOf: () => [], wear: () => ({}), sendEmail: async () => {} }
const start = (extra: Record<string, unknown>) => () => hats({ ...base, ...extra } as never)({ collections: [] } as never)

describe('startup: linking hooks', () => {
  it('refuses a canBeLinked that is present and not a function', () => {
    for (const bad of [true, false, null, 0, 1, 'yes', '', {}, []]) expect(start({ canBeLinked: bad }), JSON.stringify(bad)).toThrow(/canBeLinked must be a function/)
  })

  it('refuses a disable that is present and has no isDisabled function', () => {
    for (const bad of [true, false, null, 0, 'yes', [], {}, { isDisabled: true }, { isDisabled: 'x' }, { isdisabled: () => false }])
      expect(start({ disable: bad }), JSON.stringify(bad)).toThrow(/disable must be an object with an isDisabled function/)
  })

  it('refuses an audit, disable.protect, disable.apply or stepUp.challenge that is present and not a function', () => {
    const bads = [true, false, null, 0, 'yes', {}, []]
    const ok = { isDisabled: () => false }
    for (const bad of bads) {
      expect(start({ audit: bad }), `audit ${JSON.stringify(bad)}`).toThrow(/audit must be a function/)
      expect(start({ disable: { ...ok, protect: bad } }), `protect ${JSON.stringify(bad)}`).toThrow(/disable.protect must be a function/)
      expect(start({ disable: { ...ok, apply: bad } }), `apply ${JSON.stringify(bad)}`).toThrow(/disable.apply must be a function/)
      expect(start({ stepUp: { challenge: bad } }), `challenge ${JSON.stringify(bad)}`).toThrow(/stepUp.challenge must be a function/)
    }
  })

  it('refuses a blocked or limit that is present and not a function, falsy values included', () => {
    for (const bad of [true, false, null, 0, 1, 'yes', '', {}, []]) {
      expect(start({ blocked: bad }), `blocked ${JSON.stringify(bad)}`).toThrow(/blocked must be a function/)
      expect(start({ limit: bad }), `limit ${JSON.stringify(bad)}`).toThrow(/limit must be a function/)
    }
  })

  it('passes the check with real functions and with neither option', () => {
    const noUsers = /no auth collection/
    expect(start({}), 'neither').toThrow(noUsers)
    expect(start({ canBeLinked: () => true }), 'canBeLinked').toThrow(noUsers)
    expect(start({ disable: { isDisabled: () => false } }), 'disable').toThrow(noUsers)
    expect(start({ blocked: () => null, limit: () => true }), 'blocked and limit').toThrow(noUsers)
    expect(start({ blocked: undefined, limit: undefined }), 'undefined').toThrow(noUsers)
  })
})
