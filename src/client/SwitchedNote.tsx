'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { defaultText, hatsApi, type HatsMenu, type HatsText } from './api.js'
import { dropNote, noteWaiting, saveNote, session, takeNote, type SwitchedNote } from './model.js'
import { css } from './styles.js'

export type HatsSwitchedNoteProps = {
  apiRoute?: string
  text?: Partial<HatsText>
  /** Called after "Switch back" works, instead of reloading the page. */
  onSwitched?: () => void
  /** How long a note with no way back stays, in milliseconds. Default 5000; it waits while hovered or focused. */
  noteMs?: number
}

/** The page heading; on a page without an h1, the main region or the first content heading (Payload's dashboard). */
function findHeading(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>('main h1, h1') ??
    document.querySelector<HTMLElement>('main, [role="main"]') ??
    [...document.querySelectorAll<HTMLElement>('h2')].find((x) => !x.closest('header, nav, dialog, [role="dialog"], .hats-sw')) ??
    null
  )
}

/** Focus a non-control for this move only, with no ring: it isn't a control, and the ring goes once focus moves on. */
function focusQuietly(h: HTMLElement) {
  if (!h.hasAttribute('tabindex')) {
    h.setAttribute('tabindex', '-1')
    const before = h.style.outline
    h.style.outline = 'none'
    h.addEventListener('blur', () => (h.removeAttribute('tabindex'), (h.style.outline = before)), { once: true })
  }
  h.focus({ preventScroll: true })
}

/**
 * The note after a switch: "Now acting as Curator. Switch back to Member." in a status region, with a dismiss button. A note with
 * a way back stays until dismissed; one without goes after `noteMs` (5 seconds), longer while hovered or focused. The switch saves it in this tab's sessionStorage before the
 * page reloads or moves on; whichever page loads next shows it once, and moves focus to that page's heading when the note has no way back.
 * `HatSwitcher` includes it. Put it on pages that have no switch (a site's own pages, say), so the note follows a
 * switch that lands there.
 */
export function HatsSwitchedNote({ apiRoute = '/api', text, onSwitched, noteMs = 5000 }: HatsSwitchedNoteProps) {
  const t = { ...defaultText, ...text }
  const [note, setNote] = useState<SwitchedNote | null>(null)
  const [home, setHome] = useState<Home | null>(null)
  const [noteError, setNoteError] = useState('')
  const [held, setHeld] = useState(false)
  const banner = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Nothing stored, or a note already shown: no need to ask who is signed in.
    if (!noteWaiting(session())) return
    let gone = false
    let shown: ReturnType<typeof setTimeout> | undefined
    let tries = 0
    let heading: ReturnType<typeof setTimeout> | undefined
    // The note belongs to one account wearing one hat. The site says who is signed in now; a note for anyone else,
    // or read while signed out or while the site can't be reached, is removed and never shown.
    void hatsApi(apiRoute)
      .menu()
      .then((menu) => {
        if (gone) return
        const reader = menu && menu.signedIn === true ? { user: menu.account.id, hat: menu.hat } : null
        // Read without removing: it's removed only once shown, so a page that mounts twice (Strict Mode) or is replaced
        // before the note appears still shows it.
        const found = takeNote(session(), reader, Date.now(), true)
        if (!found) return
        const wayHome = menu && menu.signedIn === true ? (menu.home ?? null) : null
        // Shown a moment after the empty status region exists, so screen readers announce it.
        shown = setTimeout(() => {
          dropNote(session())
          setNote(found)
          setHome(wayHome)
        }, 150)
        // The page heading; on a page without an h1, the main region or the first content heading (Payload's dashboard).
        // Tried a few times, since the admin draws its heading after hydrating.
        const toHeading = () => {
          const h = findHeading()
          if (!h) {
            if (++tries < 6) heading = setTimeout(toHeading, 300)
            return
          }
          focusQuietly(h)
        }
        // A note with a way back keeps focus where it is: it stays until dismissed, and moving focus would cut off
        // the announcement and take a keyboard user away from the quickest undo.
        if (!found.back && !wayHome) heading = setTimeout(toHeading, 300)
      })
    return () => ((gone = true), clearTimeout(shown), clearTimeout(heading))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    // A note with a way back stays until it's dismissed (WCAG 2.2.1). One without goes after `noteMs`.
    if (!note || note.back || home || held || noteError) return
    const id = setTimeout(() => setNote(null), noteMs)
    return () => clearTimeout(id)
  }, [note, home, held, noteError, noteMs])

  // The banner is fixed to the bottom of the screen and can sit over the control a keyboard user tabs to
  // (WCAG 2.4.11). While it shows, the page keeps scroll padding as tall as the space it covers, so the browser scrolls
  // a focused control clear of it. Simpler and sturdier than moving it into the page flow: no layout shift, and it works
  // wherever a site mounts the note.
  useLayoutEffect(() => {
    if (!note || !banner.current) return
    const root = document.documentElement
    const before = root.style.scrollPaddingBottom
    const covered = Math.max(0, window.innerHeight - banner.current.getBoundingClientRect().top)
    root.style.scrollPaddingBottom = `${Math.ceil(covered)}px`
    return () => {
      root.style.scrollPaddingBottom = before
    }
  }, [note, noteError])

  // After Dismiss the button is gone, so focus goes to the switch's trigger, else the page heading (WCAG 2.4.3).
  function dismiss() {
    setNote(null)
    const trigger = document.querySelector<HTMLElement>('.hats-sw-trigger')
    const target = trigger ?? findHeading()
    if (trigger) trigger.focus()
    else if (target) focusQuietly(target)
  }

  async function switchBack() {
    if (!note?.back || noteError === t.switching) return
    setNoteError(t.switching)
    const res = await hatsApi(apiRoute, t).switchTo({ hat: note.back.id })
    if (!res.ok) return setNoteError(res.message || t.failed)
    saveNote(session(), { user: note.user, hatId: note.back.id, hat: note.back.label, back: null })
    if (onSwitched) onSwitched()
    else window.location.reload()
  }

  async function switchHome() {
    if (!home || noteError === t.switching) return
    setNoteError(t.switching)
    const res = await hatsApi(apiRoute, t).switchTo({ account: home.account, hat: home.hat })
    if (!res.ok) return setNoteError(res.message || t.failed)
    if (onSwitched) onSwitched()
    else window.location.reload()
  }

  return (
    <div className="hats-sw-note">
      <style>{css}</style>
      <div role="status">
        {note ? (
          <SwitchedNoteBanner
            banner={banner}
            t={t}
            note={note}
            home={home}
            error={noteError}
            onHold={setHeld}
            onSwitchBack={() => void switchBack()}
            onSwitchHome={() => void switchHome()}
            onDismiss={dismiss}
          />
        ) : null}
      </div>
    </div>
  )
}

type Home = NonNullable<Extract<HatsMenu, { signedIn: true }>['home']>

/**
 * The note itself. In a switched session whose first signer the site has ruled out, `home` is set: the only button is
 * the way back to the account they signed in with, and the hat's own way back is left out because the server would refuse it.
 */
export function SwitchedNoteBanner({
  banner,
  t,
  note,
  home,
  error,
  onHold,
  onSwitchBack,
  onSwitchHome,
  onDismiss,
}: {
  banner?: React.Ref<HTMLDivElement>
  t: HatsText
  note: SwitchedNote
  home: Home | null
  error: string
  onHold?: (held: boolean) => void
  onSwitchBack?: () => void
  onSwitchHome?: () => void
  onDismiss?: () => void
}) {
  return (
    <div
      ref={banner}
      className="hats-sw-banner"
      onPointerEnter={() => onHold?.(true)}
      onPointerLeave={() => onHold?.(false)}
      onFocus={() => onHold?.(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && onHold?.(false)}
    >
      <p>
        {t.nowActing(note.hat)}
        {home ? (
          <>
            {' '}
            <button type="button" className="hats-sw-link" onClick={onSwitchHome}>
              {t.switchHome(home.label)}
            </button>
          </>
        ) : note.back ? (
          <>
            {' '}
            <button type="button" className="hats-sw-link" onClick={onSwitchBack}>
              {t.switchBack(note.back.label)}
            </button>
          </>
        ) : null}
        {error ? <span className="hats-sw-help"> {error}</span> : null}
      </p>
      <button type="button" className="hats-sw-close" aria-label={t.dismiss} onClick={onDismiss}>
        <span aria-hidden="true">×</span>
      </button>
    </div>
  )
}
