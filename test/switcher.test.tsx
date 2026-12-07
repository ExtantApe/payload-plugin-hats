import { readFileSync } from 'node:fs'

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { defaultText, type MenuHat } from '../src/client/api.js'
import { SwitcherView, type SwitcherViewProps } from '../src/client/HatSwitcher.js'
import { HatsSwitchedNote, SwitchedNoteBanner } from '../src/client/SwitchedNote.js'
import { actionFor, backHat, cleanCode, clip, currentHatOf, defaultOrder, dropNote, focusAfter, groupsOf, helpLine, NOTE_KEY, NOTE_SHOWN, noteWaiting, radioId, saveNote, shownGroups, takeNote, type SignedInMenu } from '../src/client/model.js'
import { css } from '../src/client/styles.js'

const hat = (id: string, label: string, needsCode = false, sensitive = needsCode): MenuHat => ({ id, label, needsCode, sensitive })

const menu = (over: Partial<SignedInMenu> = {}): SignedInMenu => ({
  signedIn: true,
  account: { id: 'a1', label: 'keeper@example.invalid' },
  signedInAs: 'a1',
  hat: 'author',
  hats: [hat('member', 'Member'), hat('curator', 'Curator', true), hat('author', 'Author'), hat('all', 'All my roles', true)],
  linked: [{ id: 'b2', label: 'staff@example.invalid', hats: [hat('member', 'Member'), hat('tenant-admin', 'Administrator', true)] }],
  link: 'l1',
  set: [],
  canLink: true,
  showSwitch: true,
  maxLinked: 4,
  ...over,
})

const store = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }
}

const view = (over: Partial<SwitcherViewProps> = {}) => {
  const m = over.menu ?? menu()
  const groups = groupsOf(m, { accountTitle: (a) => (a.current ? 'Keeper account' : 'Staff account') })
  const html = renderToStaticMarkup(
    <SwitcherView
      t={defaultText}
      base="hx"
      menu={m}
      groups={groups}
      current={currentHatOf(m)}
      back={backHat(m)}
      busy={null}
      error=""
      asking={null}
      code=""
      codeError=""
      otherWay={false}
      hatHelp={{ member: 'Browse and keep animals.', curator: 'Review contributions.' }}
      {...over}
    />,
  )
  return { html, groups, doc: new DOMParserLite(html) }
}

/** Just enough parsing for these checks, without a DOM library. */
class DOMParserLite {
  constructor(readonly html: string) {}
  count(re: RegExp) {
    return (this.html.match(re) ?? []).length
  }
}

describe('order', () => {
  it('puts the current account first and keeps the server’s order for linked accounts', () => {
    const g = groupsOf(menu({ linked: [{ id: 'b2', label: 'b', hats: [] }, { id: 'c3', label: 'c', hats: [] }] }))
    expect(g.map((x) => x.id)).toEqual(['a1', 'b2', 'c3'])
    expect(g[0]).toMatchObject({ current: true, account: undefined, title: 'This account' })
    expect(g[1]).toMatchObject({ current: false, account: 'b2', title: 'Linked account' })
  })

  it('lists safe hats in the site’s order, then sensitive ones', () => {
    expect(defaultOrder(menu().hats).map((h) => h.id)).toEqual(['member', 'author', 'curator', 'all'])
    // A hat with a code remembered is still sensitive, so it stays with the others that need care.
    expect(defaultOrder([hat('curator', 'Curator', false, true), hat('member', 'Member')]).map((h) => h.id)).toEqual(['member', 'curator'])
  })

  it('takes the site’s titles and order', () => {
    const g = groupsOf(menu(), { accountTitle: (a) => `${a.hats.at(-1)!.label} account`, orderHats: (h) => [...h].reverse() })
    expect(g[0]!.title).toBe('All my roles account')
    expect(g[0]!.hats[0]!.id).toBe('all')
    expect(g[0]!.first!.id).toBe('member')
  })
})

describe('what a tap does', () => {
  const m = menu()
  const [mine, theirs] = groupsOf(m)
  const current = currentHatOf(m)

  it('does nothing on the hat worn now, opens the code screen for a hat that asks, and switches a safe one', () => {
    expect(actionFor(mine!, hat('author', 'Author'), current)).toBe('none')
    expect(actionFor(mine!, hat('curator', 'Curator', true), current)).toBe('code')
    expect(actionFor(mine!, hat('member', 'Member'), current)).toBe('switch')
  })

  it('treats the same hat on another account as a switch', () => {
    expect(actionFor(theirs!, hat('author', 'Author'), current)).toBe('switch')
    expect(actionFor(theirs!, hat('tenant-admin', 'Administrator', true), current)).toBe('code')
  })

  it('gates on needsCode alone, so a remembered code switches at once', () => {
    expect(actionFor(mine!, hat('curator', 'Curator', false, true), current)).toBe('switch')
  })

  it('reads a plain sign-in as wearing the last hat', () => {
    expect(currentHatOf(menu({ hat: null }))!.id).toBe('all')
  })
})

describe('helper lines', () => {
  it('take a map by hat id or a function of the hat and its account', () => {
    const [mine, theirs] = groupsOf(menu())
    expect(helpLine({ member: 'Browse.' }, hat('member', 'Member'), mine!)).toBe('Browse.')
    expect(helpLine({}, hat('member', 'Member'), mine!)).toBeUndefined()
    const fn = (h: MenuHat, a: { current: boolean }) => `${h.label} on ${a.current ? 'mine' : 'theirs'}`
    expect(helpLine(fn, hat('member', 'Member'), theirs!)).toBe('Member on theirs')
    expect(helpLine(() => '', hat('member', 'Member'), mine!)).toBeUndefined()
  })
})

describe('back to Member', () => {
  it('is offered above Member only', () => {
    expect(backHat(menu())!.id).toBe('member')
    expect(backHat(menu({ hat: 'member' }))).toBeNull()
    expect(backHat(menu({ hat: null }))!.id).toBe('member')
  })
  it('is not offered when the narrowest hat would itself ask for a code', () => {
    expect(backHat(menu({ hats: [hat('curator', 'Curator', true), hat('all', 'All', true)], hat: 'all' }))).toBeNull()
  })
})

describe('a hidden hat worn now', () => {
  // The server leaves hidden hats out of `hats`, and names the worn one in `wearing` only when it's hidden.
  const worn = (over: Partial<SignedInMenu> = {}) =>
    menu({ hat: 'author', hats: [hat('member', 'Member'), hat('curator', 'Curator', true)], wearing: { id: 'author', label: 'Author' }, ...over })

  it('is the current hat, from wearing, and never a row', () => {
    const m = worn()
    expect(currentHatOf(m)).toEqual({ id: 'author', label: 'Author', needsCode: false })
    expect(groupsOf(m)[0]!.hats.map((h) => h.id)).toEqual(['member', 'curator'])
  })

  it('takes wearing only when it names the hat worn, else falls back as before', () => {
    expect(currentHatOf(worn({ wearing: { id: 'other', label: 'Other' } }))!.id).toBe('curator')
    expect(currentHatOf(worn({ hat: null }))!.id).toBe('curator')
  })

  it('offers no Back to, since back could be a step up', () => {
    expect(backHat(worn())).toBeNull()
    expect(view({ menu: worn() }).html).not.toContain('Back to')
  })

  it('leaves out the current group only when it has no rows and the worn hat is hidden', () => {
    const empty = worn({ hats: [] })
    expect(shownGroups(empty, groupsOf(empty)).map((g) => g.id)).toEqual(['b2'])
    expect(shownGroups(worn(), groupsOf(worn())).map((g) => g.id)).toEqual(['a1', 'b2'])
    // Without wearing (no hidden hat anywhere), every group is drawn as before, even an empty one.
    const plain = menu({ hats: [] })
    expect(shownGroups(plain, groupsOf(plain)).map((g) => g.id)).toEqual(['a1', 'b2'])
  })

  it('names the hidden hat as the one acting now, with no row marked current and no empty fieldset', () => {
    const { html, doc } = view({ menu: worn() })
    expect(html).toMatch(/You are acting as<\/p><p class="hats-sw-now-hat"><span>Author<\/span>/)
    expect(html).not.toContain('aria-current')
    expect(doc.count(/<fieldset/g)).toBe(2)
    const none = view({ menu: worn({ hats: [] }) })
    expect(none.doc.count(/<fieldset/g)).toBe(1)
    expect(none.html).toContain('staff@example.invalid')
    expect(none.html).not.toContain('<span class="hats-sw-email">keeper@example.invalid</span>')
    expect(view({ menu: worn() }).html).toContain('<span class="hats-sw-email">keeper@example.invalid</span>')
  })

  it('draws the same as before when nothing is hidden', () => {
    const before = view({ menu: menu() }).html
    expect(view({ menu: menu({ wearing: undefined }) }).html).toBe(before)
  })
})

describe('the trigger', () => {
  it('keeps to 24 characters', () => {
    expect(clip(defaultText.trigger('Author'))).toBe('Acting as Author')
    const long = clip(defaultText.trigger('Maintainer (all my roles)'))
    expect(long.length).toBeLessThanOrEqual(24)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('radio semantics', () => {
  it('draws a fieldset and legend per account, with the job label and the email under it', () => {
    const { html, doc } = view()
    expect(doc.count(/<fieldset/g)).toBe(2)
    expect(doc.count(/<legend>/g)).toBe(2)
    expect(html).toMatch(/<legend><span class="hats-sw-acct">Keeper account<\/span><span class="hats-sw-email">keeper@example.invalid<\/span><\/legend>/)
    expect(html.indexOf('Keeper account')).toBeLessThan(html.indexOf('Staff account'))
  })

  it('gives each hat a button, one fieldset per account, and no radios', () => {
    const { html, doc } = view()
    expect(doc.count(/type="radio"/g)).toBe(0)
    expect(doc.count(/<button type="button" id="hx-r-/g)).toBe(6)
    expect(html).not.toContain('role="radio"')
    expect(html).not.toContain('checked')
  })

  it('marks only the hat worn with aria-current', () => {
    const { html } = view()
    expect(html.match(/aria-current="true"/g)).toHaveLength(1)
    expect(html).toMatch(/id="hx-r-self-author" class="hats-sw-row" data-current="true" aria-current="true"/)
    expect(view({ menu: menu({ hat: 'curator' }) }).html).toMatch(/id="hx-r-self-curator"[^>]*aria-current="true"/)
  })

  it('reads the helper line once: inside its button, never again through aria-describedby', () => {
    const { html } = view()
    // Once per button (Member is on both accounts), and never in a second place.
    expect(html.match(/Browse and keep animals\./g)).toHaveLength(2)
    expect(html).not.toMatch(/id="[^"]*-help"/)
    expect(html).not.toMatch(/hats-sw-row[^>]*aria-describedby/)
  })

  it('has a status line that says Switching… only while busy', () => {
    expect(view().html).toContain('<p class="hats-sw-vh" role="status"></p>')
    expect(view({ busy: radioId('hx', 'b2', 'member') }).html).toContain('role="status">Switching…</p>')
  })

  it('tags each hat that asks for a code with a lock and the words, never on the current hat', () => {
    const { html } = view()
    expect(html.match(/Needs a code/g)).toHaveLength(3)
    expect(html.match(/<svg aria-hidden="true"/g)).toHaveLength(3)
  })

  it('orders inside a group: Member, Author, then sensitive hats', () => {
    const { html } = view()
    const at = (id: string) => html.indexOf(`id="hx-r-self-${id}"`)
    expect(at('member')).toBeLessThan(at('author'))
    expect(at('author')).toBeLessThan(at('curator'))
    expect(at('curator')).toBeLessThan(at('all'))
  })

  it('shows the hat worn now with its account and helper line, and Back to Member above Member', () => {
    const { html } = view({ menu: menu({ hat: 'curator' }) })
    expect(html).toMatch(/You are acting as<\/p><p class="hats-sw-now-hat"><span>Curator<\/span>/)
    expect(html).toContain('Review contributions.')
    expect(html).toContain('Back to Member')
    expect(view({ menu: menu({ hat: 'member' }) }).html).not.toContain('Back to')
  })

  it('names the dialog by its title', () => {
    expect(view().html).toContain('<h2 class="hats-sw-title" id="hx-title">Switch role</h2>')
  })

  it('shows Switching… on the row being switched', () => {
    const rid = radioId('hx', 'b2', 'member')
    const { html } = view({ busy: rid })
    expect(html).toContain('Switching…')
    expect(html).toContain('aria-busy="true"')
  })
})

describe('the code screen', () => {
  const m = menu()
  const groups = groupsOf(m, { accountTitle: (a) => (a.current ? 'Keeper account' : 'Maintainer account') })
  const asking = { group: groups[1]!, hat: hat('tenant-admin', 'Administrator', true) }

  it('asks plainly, names the hat and the account, and offers Switch and Cancel', () => {
    const { html } = view({ groups, asking })
    expect(html).toContain('Confirm it’s you')
    expect(html).toContain('Enter the 6-digit code from your authenticator app to act as Administrator on the Maintainer account.')
    expect(html).toContain('>Switch to Administrator<')
    expect(html).toContain('>Cancel<')
    expect(html).toContain('autoComplete="one-time-code"')
    // No length cap, so a pasted "123 456" isn't cut short.
    expect(html).not.toContain('maxLength')
    expect(html).not.toContain('Use another way')
  })

  it('marks a wrong code with aria-invalid and points to the message', () => {
    const { html } = view({ groups, asking, codeError: 'That code didn’t work. Try a new one.' })
    expect(html).toContain('aria-invalid="true"')
    expect(html).toContain('aria-describedby="hx-code-help hx-code-err"')
    expect(html).toMatch(/id="hx-code-err" class="hats-sw-error" role="alert">That code didn’t work/)
    expect(view({ groups, asking }).html).not.toContain('aria-invalid')
  })

  it('offers another way only when the site describes one, and then takes a longer code', () => {
    expect(view({ groups, asking, anotherWay: 'Use a recovery code.' }).html).toContain('Use another way')
    const { html } = view({ groups, asking, anotherWay: 'Use a recovery code.', otherWay: true })
    expect(html).toContain('Use a recovery code.')
    expect(html).toContain('inputMode="text"')
    expect(html).toContain('aria-describedby="hx-code-help hx-other"')
  })

  it('says this account in its own words when the site gives no title', () => {
    expect(defaultText.confirmBody('Curator', 'This account')).toMatch(/as Curator on this account\.$/)
  })
})

describe('pasted codes', () => {
  it('drops spaces and dashes and keeps every digit', () => {
    expect(cleanCode('123 456')).toBe('123456')
    expect(cleanCode(' 123-456 ')).toBe('123456')
    expect(cleanCode('123\u00a0456')).toBe('123456')
  })
  it('keeps dashes in a recovery code', () => {
    expect(cleanCode('AB12 CD34-EF56', true)).toBe('AB12CD34-EF56')
  })
})

describe('focus', () => {
  const ids = { trigger: 't', radio: 'r', code: 'c' }
  it('goes back to the hat’s radio on Cancel, to the trigger on close, and to the code box when it opens', () => {
    expect(focusAfter('cancel-code', ids)).toBe('r')
    expect(focusAfter('close', ids)).toBe('t')
    expect(focusAfter('open-code', ids)).toBe('c')
  })
  it('makes radio ids that stay valid for any account id', () => {
    expect(radioId('hx', 'a b/c', 'tenant-admin')).toBe('hx-r-a_b_c-tenant-admin')
    expect(radioId('hx', undefined, 'member')).toBe('hx-r-self-member')
  })
})

describe('the note after a switch', () => {
  // The account that switched and the hat it put on, as the next page reads them from the menu.
  const me = { user: 'a1', hat: 'curator' }
  const curator = { user: 'a1', hatId: 'curator', hat: 'Curator' }
  const stored = { ...curator, back: null, at: 1000 }
  // Storage that refuses to remove, and storage that refuses to remove or write.
  const stuck = (s: ReturnType<typeof store>) => ({ getItem: s.getItem, setItem: s.setItem, removeItem: () => { throw new Error('blocked') } })
  const frozen = (s: ReturnType<typeof store>) => ({ getItem: s.getItem, setItem: () => { throw new Error('full') }, removeItem: () => { throw new Error('blocked') } })

  it('survives one reload and shows once', () => {
    const s = store()
    saveNote(s, { ...curator, back: { id: 'member', label: 'Member' } }, 1000)
    expect(noteWaiting(s)).toBe(true)
    expect(takeNote(s, me, 2000)).toEqual({ ...curator, back: { id: 'member', label: 'Member' }, at: 1000 })
    expect(s.m.size).toBe(0)
    expect(noteWaiting(s)).toBe(false)
    expect(takeNote(s, me, 2000)).toBeNull()
  })
  it('can be read without removing it, until it is shown', () => {
    const s = store()
    saveNote(s, { ...curator, back: { id: 'member', label: 'Member' } }, 1000)
    expect(takeNote(s, me, 2000, true)?.hat).toBe('Curator')
    expect(takeNote(s, me, 2000, true)?.hat).toBe('Curator')
    dropNote(s)
    expect(takeNote(s, me, 2000, true)).toBeNull()
    saveNote(s, { ...curator, back: null }, 0)
    expect(takeNote(s, me, 61_000, true)).toBeNull()
    expect(s.m.size).toBe(0)
  })

  it('drops a stale, future or malformed note', () => {
    const s = store()
    saveNote(s, { ...curator, back: null }, 0)
    expect(takeNote(s, me, 61_000)).toBeNull()
    saveNote(s, { ...curator, back: null }, 100_000)
    expect(takeNote(s, me, 0)).toBeNull()
    s.setItem(NOTE_KEY, '{nope')
    expect(takeNote(s, me)).toBeNull()
    s.setItem(NOTE_KEY, JSON.stringify({ hat: 3, at: Date.now(), user: 'a1', hatId: 'curator' }))
    expect(takeNote(s, me)).toBeNull()
    expect(s.m.size).toBe(0)
  })
  it('removes JSON that isn’t a note, whatever it parses to', () => {
    for (const raw of ['null', '7', '"x"', '[]', 'true', '{}', JSON.stringify({ hat: 'A', at: 'soon', user: 'a1', hatId: 'curator' })]) {
      const s = store()
      s.setItem(NOTE_KEY, raw)
      expect({ raw, note: takeNote(s, me, 1000, true) }).toEqual({ raw, note: null })
      expect({ raw, left: s.m.size }).toEqual({ raw, left: 0 })
    }
  })
  it('never shows a note to another account, or to the same account in another hat, and removes it', () => {
    for (const reader of [{ user: 'b2', hat: 'curator' }, { user: 'a1', hat: 'member' }, { user: 'a1', hat: null }, { user: 'A1', hat: 'curator' }]) {
      for (const keep of [false, true]) {
        const s = store()
        saveNote(s, { ...curator, back: { id: 'member', label: 'Member' } }, 1000)
        expect({ reader, keep, note: takeNote(s, reader, 2000, keep) }).toEqual({ reader, keep, note: null })
        expect({ reader, keep, left: s.m.size }).toEqual({ reader, keep, left: 0 })
      }
    }
  })
  it('drops a note when nobody is signed in or the reader isn’t known', () => {
    for (const reader of [null, undefined]) {
      const s = store()
      saveNote(s, { ...curator, back: null }, 1000)
      expect(takeNote(s, reader, 2000, true)).toBeNull()
      expect(s.m.size).toBe(0)
    }
  })
  it('drops a note that names no account or no hat, such as one saved before an upgrade', () => {
    const old = { hat: 'Curator', back: { id: 'member', label: 'Member' }, at: 1000 }
    for (const note of [old, { ...old, user: 'a1' }, { ...old, hatId: 'curator' }, { ...old, user: '', hatId: 'curator' }, { ...old, user: 7, hatId: 'curator' }, { ...old, user: null, hatId: 'curator' }, { ...old, user: 'a1', hatId: null }]) {
      const s = store()
      s.setItem(NOTE_KEY, JSON.stringify(note))
      expect({ note, got: takeNote(s, me, 2000, true) }).toEqual({ note, got: null })
      expect({ note, left: s.m.size }).toEqual({ note, left: 0 })
    }
    // A reader without a hat never matches a note without one.
    const s = store()
    s.setItem(NOTE_KEY, JSON.stringify({ ...old, user: 'a1', hatId: null }))
    expect(takeNote(s, { user: 'a1', hat: null }, 2000)).toBeNull()
    expect(s.m.size).toBe(0)
  })
  it('matches a numeric account id with the id saved as text', () => {
    const s = store()
    saveNote(s, { user: 12, hatId: 'curator', hat: 'Curator', back: null }, 1000)
    expect(JSON.parse(s.m.get(NOTE_KEY)!).user).toBe('12')
    expect(takeNote(s, { user: 12, hat: 'curator' }, 2000)).toEqual({ user: '12', hatId: 'curator', hat: 'Curator', back: null, at: 1000 })
    expect(s.m.size).toBe(0)
  })
  it('still returns a good note when removing it fails, and returns nothing for a bad one', () => {
    const s = store()
    saveNote(s, { ...curator, back: null }, 1000)
    expect(takeNote(stuck(s), me, 2000)).toEqual(stored)
    s.setItem(NOTE_KEY, 'null')
    expect(takeNote(stuck(s), me, 2000)).toBeNull()
  })
  it('shows a note once when storage refuses to remove it: the next read finds the shown marker', () => {
    const s = store()
    saveNote(s, { ...curator, back: null }, 1000)
    const page = stuck(s)
    expect(takeNote(page, me, 2000)).toEqual(stored)
    expect(s.m.get(NOTE_KEY)).toBe(NOTE_SHOWN)
    expect(noteWaiting(page)).toBe(false)
    expect(takeNote(page, me, 2000)).toBeNull()
    // A later page load has no memory of this one; the marker alone stops the note.
    const next = stuck(s)
    expect(noteWaiting(next)).toBe(false)
    expect(takeNote(next, me, 3000)).toBeNull()
    expect(s.m.get(NOTE_KEY)).toBe(NOTE_SHOWN)
  })
  it('shows a note once when it is read with keep and then dropped while removal fails', () => {
    const s = store()
    saveNote(s, { ...curator, back: null }, 1000)
    const page = stuck(s)
    expect(takeNote(page, me, 2000, true)).toEqual(stored)
    expect(takeNote(page, me, 2000, true)).toEqual(stored)
    dropNote(page)
    expect(s.m.get(NOTE_KEY)).toBe(NOTE_SHOWN)
    expect(takeNote(page, me, 2000, true)).toBeNull()
  })
  it('treats a removal that does nothing as a failed one', () => {
    const s = store()
    saveNote(s, { ...curator, back: null }, 1000)
    const page = { getItem: s.getItem, setItem: s.setItem, removeItem: () => undefined }
    expect(takeNote(page, me, 2000)).toEqual(stored)
    expect(s.m.get(NOTE_KEY)).toBe(NOTE_SHOWN)
    expect(takeNote(page, me, 2000)).toBeNull()
  })
  it('when storage refuses to remove and to write, shows a note once per page load until it is 60 seconds old', () => {
    const s = store()
    saveNote(s, { ...curator, back: null }, 1000)
    const raw = s.m.get(NOTE_KEY)
    const page = frozen(s)
    expect(takeNote(page, me, 2000)).toEqual(stored)
    // The note is still stored, and this page remembers it showed it.
    expect(s.m.get(NOTE_KEY)).toBe(raw)
    expect(noteWaiting(page)).toBe(false)
    expect(takeNote(page, me, 2000)).toBeNull()
    expect(takeNote(page, me, 2000, true)).toBeNull()
    // A new page load (a new storage object here) has no memory: the note shows once more there.
    const next = frozen(s)
    expect(takeNote(next, me, 3000)).toEqual(stored)
    expect(takeNote(next, me, 3000)).toBeNull()
    // Past 60 seconds it never shows, on any page. Another account never sees it at all.
    expect(takeNote(frozen(s), me, 61_001)).toBeNull()
    expect(takeNote(frozen(s), { user: 'b2', hat: 'curator' }, 3000)).toBeNull()
    expect(s.m.get(NOTE_KEY)).toBe(raw)
  })
  it('keeps going when storage refuses', () => {
    const broken = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('full') }, removeItem: () => undefined }
    expect(() => saveNote(broken, { user: 'a1', hatId: 'x', hat: 'x', back: null })).not.toThrow()
    expect(noteWaiting(broken)).toBe(false)
    expect(takeNote(broken, me)).toBeNull()
    expect(() => dropNote(broken)).not.toThrow()
  })
})

describe('the note and the scrim', () => {
  const src = (f: string) => readFileSync(new URL(`../src/client/${f}`, import.meta.url), 'utf8')
  it('keeps a note with a way back until it is dismissed, and leaves focus alone', () => {
    const note = src('SwitchedNote.tsx')
    expect(note).toContain('if (!note || note.back || home || held || noteError) return')
    expect(note).toContain('if (!found.back && !wayHome) heading = setTimeout(toHeading, 300)')
  })
  it('closes the scrim on click, not pointerdown', () => {
    const sw = src('HatSwitcher.tsx')
    expect(sw).toMatch(/hats-sw-scrim"[\s\S]{0,80}onClick=/)
    expect(sw).not.toContain("classList.contains('hats-sw-scrim')")
  })
  it('lands focus inside the panel when no hat is current, and Escape on the code screen steps back', () => {
    const sw = src('HatSwitcher.tsx')
    expect(sw).toContain('currentRadio || firstRow || `${base}-close`')
    expect(sw).toMatch(/if \(asking\) \{[^}]*draft\.current = \{ key: rid, code \}/)
  })
  it('gives the code field a border token of its own, not the faint line', () => {
    expect(css).toMatch(/\.hats-sw-input\{[^}]*border:1px solid var\(--hats-field, var\(--theme-elevation-600/)
  })
})

describe('the note on the page', () => {
  it('draws an empty status region first, so the note is announced when it arrives', () => {
    const html = renderToStaticMarkup(<HatsSwitchedNote />)
    expect(html).toContain('<div role="status"></div>')
  })
  it('words the note and the way back', () => {
    expect(defaultText.nowActing('Curator')).toBe('Now acting as Curator.')
    expect(defaultText.switchBack('Member')).toBe('Switch back to Member.')
  })
})

describe('SwitchedNoteBanner', () => {
  const note = { user: 'b2', hatId: 'member', hat: 'Member', back: { id: 'curator', label: 'Curator' }, at: 0 }
  const home = { account: 'a1', label: 'keeper@example.invalid', hat: 'member' }
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1])
  it('with a way home, shows only that button and the dismiss, never the hat’s own way back', () => {
    const html = renderToStaticMarkup(<SwitchedNoteBanner t={defaultText} note={note} home={home} error="" />)
    expect(html).toContain('Now acting as Member.')
    expect(buttons(html)).toEqual(['Switch back to your own account, keeper@example.invalid.', '<span aria-hidden="true">×</span>'])
    expect(html).not.toContain('Switch back to Curator.')
  })
  it('without one, shows the hat’s way back, or no button at all when there is none', () => {
    expect(renderToStaticMarkup(<SwitchedNoteBanner t={defaultText} note={note} home={null} error="" />)).toContain('Switch back to Curator.')
    const none = renderToStaticMarkup(<SwitchedNoteBanner t={defaultText} note={{ ...note, back: null }} home={null} error="" />)
    expect(buttons(none)).toHaveLength(1)
    expect(none).not.toContain('Switch back')
  })
  it('uses the site’s words for the way home, and shows an error beside it', () => {
    const t = { ...defaultText, switchHome: (a: string) => `Zurück zu ${a}.` }
    const html = renderToStaticMarkup(<SwitchedNoteBanner t={t} note={note} home={home} error="Nope." />)
    expect(html).toContain('Zurück zu keeper@example.invalid.')
    expect(html).toContain('<span class="hats-sw-help"> Nope.</span>')
  })
})

describe('theme', () => {
  it('uses no fixed colors', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(css).not.toMatch(/rgb\(/)
  })
  it('is a bottom sheet under 640px, 85dvh at most, with room for the safe area, and a 360px popover above', () => {
    expect(css).toMatch(/@media \(max-width:639\.98px\)\{[^@]*max-height:85dvh[^@]*env\(safe-area-inset-bottom\)/)
    expect(css).toMatch(/\.hats-sw-panel\{position:absolute[^}]*width:360px;max-width:90vw/)
  })
})
