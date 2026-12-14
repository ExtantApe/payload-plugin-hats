// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultText, type MenuHat } from '../src/client/api.js'
import * as clientEntry from '../src/client/index.js'
import { LinkedAccounts } from '../src/client/LinkedAccounts.js'
import { HatSwitcher, SwitcherView } from '../src/client/HatSwitcher.js'
import { backHat, currentHatOf, groupsOf, saveNote, session, type SignedInMenu } from '../src/client/model.js'
import { HatsSwitchedNote } from '../src/client/SwitchedNote.js'
import { css, linkedCss } from '../src/client/styles.js'

const hat = (id: string, label: string, needsCode = false): MenuHat => ({ id, label, needsCode, sensitive: needsCode })
const menu: SignedInMenu = {
  signedIn: true,
  account: { id: 'a1', label: 'keeper@example.invalid' },
  signedInAs: 'a1',
  hat: 'member',
  hats: [hat('member', 'Member'), hat('curator', 'Curator', true)],
  linked: [{ id: 'b2', label: 'staff@example.invalid', hats: [hat('member', 'Member')] }],
  link: null,
  set: [],
  canLink: true,
  showSwitch: true,
  maxLinked: 4,
}

const view = (over: Record<string, unknown> = {}, t = defaultText) =>
  render(
    <SwitcherView
      t={t}
      base="hx"
      menu={menu}
      groups={groupsOf(menu, {}, t)}
      current={currentHatOf(menu)}
      back={backHat(menu)}
      busy={null}
      error=""
      asking={null}
      code=""
      codeError=""
      otherWay={false}
      {...over}
    />,
  )

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
  document.documentElement.style.scrollPaddingBottom = ''
  document.body.innerHTML = ''
})

describe('error live region (WCAG 4.1.3)', () => {
  it('is in the DOM while empty, so the first error is announced', () => {
    const { container, rerender } = view()
    const region = container.querySelector('.hats-sw-error')
    expect(region).not.toBeNull()
    expect(region!.getAttribute('role')).toBe('alert')
    expect(region!.textContent).toBe('')
    rerender(<SwitcherView t={defaultText} base="hx" menu={menu} groups={groupsOf(menu)} current={currentHatOf(menu)} back={null} busy={null} error="Nope." asking={null} code="" codeError="" otherWay={false} />)
    expect(container.querySelector('.hats-sw-error')).toBe(region)
    expect(region!.textContent).toBe('Nope.')
  })
  it('stays on the code screen too', () => {
    const { container } = view({ asking: { group: groupsOf(menu)[0], hat: menu.hats[1] } })
    expect(container.querySelector('.hats-sw-error[role="alert"]')).not.toBeNull()
  })
  it('hides when empty with a clip pattern, never display:none', () => {
    const rule = css.match(/\.hats-sw-error:empty\{[^}]*\}/)?.[0] ?? ''
    expect(rule).toMatch(/clip:rect\(0 0 0 0\)/)
    expect(rule).toMatch(/position:absolute/)
    expect(rule).not.toMatch(/display:\s*none/)
    expect(css).not.toMatch(/\.hats-sw-error[^{]*\{[^}]*display:\s*none/)
  })
})

describe('switching status (WCAG 4.1.3)', () => {
  it('keeps aria-busy on the rows, off the body that holds the status', () => {
    const { container } = view({ busy: 'hx-a' })
    expect(container.querySelector('.hats-sw-body')!.hasAttribute('aria-busy')).toBe(false)
    expect(container.querySelector('.hats-sw-rows')!.getAttribute('aria-busy')).toBe('true')
    const status = container.querySelector('[role="status"]')!
    expect(status.textContent).toBe('Switching…')
    expect(status.closest('[aria-busy]')).toBeNull()
  })
})

describe('the note: dismiss and the banner (WCAG 2.4.3, 2.4.11)', () => {
  // The page after the switch: signed in as the account that switched, wearing the hat it put on.
  const serve = (m: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(m), { status: 200 })))
  const curator = { user: 'a1', hatId: 'curator', hat: 'Curator', back: { id: 'member', label: 'Member' } }
  const show = async () => {
    serve({ ...menu, hat: 'curator' })
    saveNote(session(), curator)
    render(
      <>
        <button className="hats-sw-trigger">Acting as Curator</button>
        <HatsSwitchedNote />
      </>,
    )
    await screen.findByText(/Now acting as Curator/)
  }
  it('moves focus to the trigger after Dismiss', async () => {
    await show()
    const dismiss = screen.getByRole('button', { name: 'Dismiss' })
    dismiss.focus()
    fireEvent.click(dismiss)
    expect(document.activeElement).toBe(document.querySelector('.hats-sw-trigger'))
  })
  it('without a trigger, moves focus to the h1 with tabindex -1, and takes the tabindex off after', async () => {
    serve({ ...menu, hat: 'curator' })
    saveNote(session(), curator)
    render(
      <>
        <h1>Dashboard</h1>
        <HatsSwitchedNote />
      </>,
    )
    await screen.findByText(/Now acting as Curator/)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    const h1 = screen.getByRole('heading', { level: 1 })
    expect(document.activeElement).toBe(h1)
    expect(h1.getAttribute('tabindex')).toBe('-1')
    ;(document.querySelector('body') as HTMLElement).focus()
    h1.blur()
    expect(h1.hasAttribute('tabindex')).toBe(false)
  })
  it('keeps scroll padding as tall as the banner covers while it shows, and puts it back after', async () => {
    document.documentElement.style.scrollPaddingBottom = '5px'
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: window.innerHeight - 72 } as DOMRect)
    await show()
    expect(document.documentElement.style.scrollPaddingBottom).toBe('72px')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(document.documentElement.style.scrollPaddingBottom).toBe('5px')
    vi.restoreAllMocks()
  })
})

describe('the note belongs to the account that switched', () => {
  const serve = (m: unknown, status = 200) => {
    const f = vi.fn(async () => new Response(JSON.stringify(m), { status }))
    vi.stubGlobal('fetch', f)
    return f
  }
  const curator = { user: 'a1', hatId: 'curator', hat: 'Curator', back: { id: 'member', label: 'Member' } }
  const settled = async (f: ReturnType<typeof serve>) => {
    await waitFor(() => expect(f).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 250))
  }
  it('shows nothing to a different account signed in on the same tab, and removes the note', async () => {
    const f = serve({ ...menu, account: { id: 'c3', label: 'other@example.invalid' }, signedInAs: 'c3', hat: 'curator' })
    saveNote(session(), curator)
    render(<HatsSwitchedNote />)
    await settled(f)
    expect(screen.queryByText(/Now acting as/)).toBeNull()
    expect(screen.queryByText(/Member/)).toBeNull()
    expect(window.sessionStorage.length).toBe(0)
  })
  it('shows nothing when signed out, when the hat worn differs, or when the site can’t say who is signed in, and removes the note', async () => {
    for (const [answer, status] of [[{ signedIn: false }, 200], [{ ...menu, hat: 'member' }, 200], [{ message: 'No.' }, 500]] as const) {
      const f = serve(answer, status)
      saveNote(session(), curator)
      render(<HatsSwitchedNote />)
      await settled(f)
      expect(screen.queryByText(/Now acting as/)).toBeNull()
      expect(window.sessionStorage.length).toBe(0)
      cleanup()
    }
  })
  it('doesn’t ask who is signed in when there is no note', async () => {
    const f = serve(menu)
    render(<HatsSwitchedNote />)
    await new Promise((r) => setTimeout(r, 50))
    expect(f).not.toHaveBeenCalled()
  })
})

describe('the way home in the note', () => {
  const homeMenu = { ...menu, account: { id: 'b2', label: 'staff@example.invalid' }, signedInAs: 'a1', hat: 'member', hats: [], linked: [], showSwitch: false, canLink: false, home: { account: 'a1', label: 'keeper@example.invalid', hat: 'member' } }
  const switched = { user: 'b2', hatId: 'member', hat: 'Member', back: { id: 'curator', label: 'Curator' } }
  const answer = (switchStatus: number, switchBody: unknown) => {
    const calls: { url: string; body: unknown }[] = []
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
      return url.endsWith('/hats/switch') ? new Response(JSON.stringify(switchBody), { status: switchStatus }) : new Response(JSON.stringify(homeMenu))
    })
    vi.stubGlobal('fetch', f)
    return calls
  }
  it('shows one button back to the first account, leaves out the hat’s own way back, and switches home with that account and hat', async () => {
    const calls = answer(200, { ok: true })
    const onSwitched = vi.fn()
    saveNote(session(), switched)
    render(<HatsSwitchedNote onSwitched={onSwitched} />)
    const button = await screen.findByRole('button', { name: 'Switch back to your own account, keeper@example.invalid.' })
    expect(screen.queryByText(/Switch back to Curator/)).toBeNull()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toHaveLength(2)
    fireEvent.click(button)
    await waitFor(() => expect(onSwitched).toHaveBeenCalled())
    expect(calls.at(-1)).toEqual({ url: '/api/hats/switch', body: { account: 'a1', hat: 'member' } })
  })
  it('shows the server’s refusal in the note and keeps the button', async () => {
    answer(403, { errors: [{ message: 'Switching isn’t available for that account.', data: { reason: 'notAvailable' } }] })
    const onSwitched = vi.fn()
    saveNote(session(), switched)
    render(<HatsSwitchedNote onSwitched={onSwitched} />)
    fireEvent.click(await screen.findByRole('button', { name: /Switch back to your own account/ }))
    expect(await screen.findByText(/Switching isn’t available for that account\./)).toBeTruthy()
    expect(onSwitched).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Switch back to your own account/ })).toBeTruthy()
  })
  it('stays past noteMs until dismissed, and keeps focus where it was', async () => {
    answer(200, { ok: true })
    saveNote(session(), switched)
    const before = document.activeElement
    render(<HatsSwitchedNote noteMs={50} />)
    await screen.findByRole('button', { name: /Switch back to your own account/ })
    await new Promise((r) => setTimeout(r, 400))
    expect(screen.getByText(/Now acting as Member\./)).toBeTruthy()
    expect(document.activeElement).toBe(before)
    fireEvent.click(screen.getByRole('button', { name: defaultText.dismiss }))
    expect(screen.queryByText(/Now acting as/)).toBeNull()
  })
})

describe('linked accounts focus (WCAG 2.4.3)', () => {
  const linked = {
    ...menu,
    maxLinked: 4,
    set: [
      { id: 'a1', label: 'keeper@example.invalid', status: 'approved', you: true },
      { id: 'b2', label: 'staff@example.invalid', status: 'approved', you: false },
    ],
  }
  const stub = (unlinkOk = true) => {
    let current = linked
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/hats/unlink')) {
          if (!unlinkOk) return new Response(JSON.stringify({ message: 'No.' }), { status: 409 })
          current = { ...linked, set: [linked.set[0]!] }
          return new Response('{}', { status: 200 })
        }
        return new Response(JSON.stringify(current), { status: 200 })
      }),
    )
  }
  it('Unlink focuses the first button of the confirm group; Keep returns to that row’s Unlink', async () => {
    stub()
    render(<LinkedAccounts />)
    const unlink = await screen.findByRole('button', { name: 'Unlink staff@example.invalid' })
    fireEvent.click(unlink)
    const group = screen.getByRole('group')
    await waitFor(() => expect(document.activeElement).toBe(group.querySelector('button')))
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }))
    const again = screen.getByRole('button', { name: 'Unlink staff@example.invalid' })
    await waitFor(() => expect(document.activeElement).toBe(again))
  })
  it('after an unlink, focus goes to the list heading', async () => {
    stub()
    render(<LinkedAccounts />)
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink staff@example.invalid' }))
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Unlink' }))
    const heading = screen.getByRole('heading', { name: 'Linked accounts' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    expect(heading.getAttribute('tabindex')).toBe('-1')
  })
  it('renders one level 2 heading by default', async () => {
    stub()
    render(<LinkedAccounts />)
    await screen.findByRole('heading', { name: 'Linked accounts', level: 2 })
    expect(screen.getAllByRole('heading')).toHaveLength(1)
  })
  it('renders one level 3 heading and focuses it after an unlink', async () => {
    stub()
    render(<LinkedAccounts headingLevel="h3" />)
    const heading = await screen.findByRole('heading', { name: 'Linked accounts', level: 3 })
    expect(screen.getAllByRole('heading')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Unlink staff@example.invalid' }))
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Unlink' }))
    await waitFor(() => expect(document.activeElement).toBe(heading))
  })
  it('omits the heading and section name and focuses the intro after an unlink', async () => {
    stub()
    const { container } = render(<LinkedAccounts headingLevel="none" />)
    const unlink = await screen.findByRole('button', { name: 'Unlink staff@example.invalid' })
    const intro = screen.getByText(defaultText.linkedIntro(linked.maxLinked))
    const section = container.querySelector('section')!
    expect(screen.queryAllByRole('heading')).toHaveLength(0)
    expect(section.hasAttribute('aria-labelledby')).toBe(false)
    expect(section.hasAttribute('aria-label')).toBe(false)
    expect(intro.tagName).toBe('P')
    expect(intro.getAttribute('tabindex')).toBe('-1')
    fireEvent.click(unlink)
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Unlink' }))
    await waitFor(() => expect(document.activeElement).toBe(intro))
  })
  it('falls back to a level 2 heading for an unknown value', async () => {
    stub()
    render(<LinkedAccounts headingLevel={'h5' as never} />)
    await screen.findByRole('heading', { name: 'Linked accounts', level: 2 })
  })
  it('after a refusal, focus returns to that row’s Unlink button', async () => {
    stub(false)
    render(<LinkedAccounts />)
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink staff@example.invalid' }))
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: 'Unlink' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Unlink staff@example.invalid' })))
  })
  it('gives its buttons a focus ring from the plugin’s token', () => {
    expect(linkedCss).toMatch(/\.hats-la-btn:focus-visible[^{]*\{outline:var\(--hats-focus,/)
  })
})

describe('a hidden hat worn now (WCAG 2.4.3, 1.3.1)', () => {
  const worn: SignedInMenu = { ...menu, hat: 'author', hats: [hat('member', 'Member')], wearing: { id: 'author', label: 'Author' } }
  const serve = (m: SignedInMenu) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(m), { status: 200 })))

  it('names the hidden hat on the trigger', async () => {
    serve(worn)
    render(<HatSwitcher />)
    expect(await screen.findByRole('button', { name: /Author/ })).toHaveProperty('ariaExpanded', 'false')
  })

  it('lands focus on the first row drawn when the worn hat has no row', async () => {
    serve(worn)
    render(<HatSwitcher />)
    fireEvent.click(await screen.findByRole('button', { name: /Author/ }))
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Member'))
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
  })

  it('skips the empty current group, landing on the linked account’s first row', async () => {
    serve({ ...worn, hats: [] })
    render(<HatSwitcher />)
    fireEvent.click(await screen.findByRole('button', { name: /Author/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getAllByRole('group')).toHaveLength(1)
    await waitFor(() => expect(document.activeElement?.closest('fieldset')?.textContent).toContain('staff@example.invalid'))
  })

  it('draws no empty group and marks no row current', () => {
    const m = { ...worn, hats: [] }
    view({ menu: m, groups: groupsOf(m), current: currentHatOf(m), back: backHat(m) })
    for (const g of screen.getAllByRole('group')) expect(within(g).queryAllByRole('button').length).toBeGreaterThan(0)
    expect(document.querySelector('[aria-current]')).toBeNull()
  })
})

describe('borders and targets', () => {
  it('draws the trigger and tag borders with the field token (1.4.11)', () => {
    expect(css).toMatch(/\.hats-sw-trigger\{[^}]*border:1px solid var\(--hats-field,/)
    expect(css).toMatch(/\.hats-sw-tag\{[^}]*border:1px solid var\(--hats-field,/)
  })
  it('gives Use another way a 32px minimum height (2.5.8)', () => {
    expect(css).toMatch(/\.hats-sw-more \.hats-sw-link\{[^}]*min-height:32px/)
  })
})

describe('text props (WCAG 3.1.2 and translation)', () => {
  const marked = Object.fromEntries(
    Object.entries(defaultText).map(([k, v]) => [k, typeof v === 'string' ? `«${k}»` : typeof v === 'function' ? () => `«${k}»` : v]),
  ) as unknown as typeof defaultText
  it('draws no English default in the list view when every text is replaced', () => {
    const { container } = view({ busy: 'hx-x', error: '' }, marked)
    const out = container.textContent! + [...container.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join(' ')
    for (const word of ['Switch role', 'Close', 'Current', 'Needs a code', 'This account', 'Linked account', 'Switching', 'Back to', 'You are acting']) expect(out).not.toContain(word)
    expect(out).toContain('«accountThis»')
    expect(out).toContain('«accountLinked»')
  })
  it('has an English default for every key the account page and the note read', () => {
    for (const k of ['linkedIntro', 'status', 'unlinkAsk', 'unlinkNamed', 'title', 'close', 'current', 'needsCode', 'backTo', 'confirmTitle', 'confirmBody', 'confirmButton', 'nowActing', 'switchBack', 'dismiss', 'accountThis', 'accountLinked'])
      expect(defaultText).toHaveProperty(k)
  })
})

describe('client entry', () => {
  it('exports HatsSwitchedNote, HatSwitcher and LinkedAccounts', () => {
    expect(typeof clientEntry.HatsSwitchedNote).toBe('function')
    expect(typeof clientEntry.HatSwitcher).toBe('function')
    expect(typeof clientEntry.LinkedAccounts).toBe('function')
  })
})
