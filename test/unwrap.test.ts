import { describe, expect, it } from 'vitest'

import { ownHook, unmarkForeignHooks, withMark, INTERNAL, isInternal } from '../src/state.js'

const ORIGINAL = Symbol.for('extantape.hook.original')

/** A made-up payload with one collection, one field and the config's own hook lists. */
const fake = (hooks: Record<string, unknown[]>) => ({ config: { hooks: {}, collections: [{ hooks, fields: [] }], globals: [] } }) as never

describe('foreign hook wrappers', () => {
  it('carry the original under the shared symbol and still run with the marks off', async () => {
    const req = {} as never
    const seen: boolean[] = []
    const foreign = () => { seen.push(isInternal(req)) }
    const mine = ownHook(() => {})
    const lists = { beforeRead: [foreign, mine] }
    unmarkForeignHooks(fake(lists))
    const [wrapped, kept] = lists.beforeRead as [Record<symbol, unknown> & (() => void), unknown]
    expect(wrapped).not.toBe(foreign)
    expect(wrapped[ORIGINAL]).toBe(foreign)
    expect(kept).toBe(mine)
    await withMark(req, INTERNAL, async () => {
      expect(isInternal(req)).toBe(true)
      wrapped()
    })
    expect(seen).toEqual([false])
  })

  it('points a wrapper that gets wrapped again at the root original, and wraps only once', () => {
    const foreign = () => {}
    const lists = { afterOperation: [foreign] }
    const p = fake(lists)
    unmarkForeignHooks(p)
    const once = lists.afterOperation[0] as unknown as Record<symbol, unknown>
    unmarkForeignHooks(p)
    expect(lists.afterOperation[0]).toBe(once)
    const outer = (() => {}) as unknown as Record<symbol, unknown>
    outer[ORIGINAL] = once
    const l2 = { afterOperation: [outer] }
    unmarkForeignHooks(fake(l2))
    expect((l2.afterOperation[0] as unknown as Record<symbol, unknown>)[ORIGINAL]).toBe(foreign)
  })

  it('stops at a marker that loops back, so startup does not hang', () => {
    const self = (() => {}) as unknown as Record<symbol, unknown> & (() => void)
    self[ORIGINAL] = self
    const a = (() => {}) as unknown as Record<symbol, unknown> & (() => void)
    const b = (() => {}) as unknown as Record<symbol, unknown> & (() => void)
    a[ORIGINAL] = b
    b[ORIGINAL] = a
    const lists = { beforeRead: [self, a] }
    unmarkForeignHooks(fake(lists))
    const [w1, w2] = lists.beforeRead as unknown as Array<Record<symbol, unknown> & (() => void)>
    expect(w1).not.toBe(self)
    expect(w2).not.toBe(a)
    expect(typeof w1![ORIGINAL]).toBe('function')
    expect(typeof w2![ORIGINAL]).toBe('function')
  })
})
