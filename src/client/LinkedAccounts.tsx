'use client'

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'

import { defaultText, hatsApi, type HatsMenu, type HatsText } from './api.js'
import { linkedCss } from './styles.js'

const v = (name: string, fallback: string) => `var(--hats-${name}, ${fallback})`
const ink = v('ink', 'currentColor')
const line = v('line', 'color-mix(in srgb, currentColor 45%, transparent)')
// Muted text is the surrounding text color, slightly faded, so it keeps its contrast on light and dark pages.
const muted = v('muted', 'color-mix(in srgb, currentColor 78%, transparent)')

const s = {
  list: { listStyle: 'none', margin: '0 0 16px', padding: 0 } as CSSProperties,
  row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', padding: '8px 0', borderBottom: `1px solid ${line}` } as CSSProperties,
  note: { color: muted, fontSize: '0.9em', margin: '2px 0 0' } as CSSProperties,
  button: { font: 'inherit', color: ink, background: 'transparent', border: `1px solid ${line}`, borderRadius: 6, minHeight: 32, padding: '4px 12px', cursor: 'pointer' } as CSSProperties,
  input: { font: 'inherit', color: ink, background: 'transparent', border: `1px solid ${line}`, borderRadius: 4, padding: '4px 8px', minHeight: 32, minWidth: '16em' } as CSSProperties,
}

/**
 * The account-page section for linking: the accounts in your set and where each stands, a form to ask for another,
 * and unlinking (it ends any session switched through that account straight away).
 */
export function LinkedAccounts({ apiRoute = '/api', text, headingClassName, headingLevel = 'h2' }: {
  apiRoute?: string
  text?: Partial<HatsText>
  headingClassName?: string
  headingLevel?: 'h2' | 'h3' | 'none'
}) {
  const t = { ...defaultText, ...text }
  const api = hatsApi(apiRoute, t)
  const [menu, setMenu] = useState<HatsMenu | null>(null)
  const [email, setEmail] = useState('')
  const [said, setSaid] = useState('')
  const [busy, setBusy] = useState(false)
  const [unlinking, setUnlinking] = useState<string | number | null>(null)
  const id = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const focusNext = useRef<string | null>(null)
  const reload = () => api.menu().then(setMenu)

  // Focus moves after the render that makes its target (WCAG 2.4.3): a pressed button that goes away or
  // is replaced would otherwise drop focus to the page.
  useLayoutEffect(() => {
    if (!focusNext.current) return
    const el = document.getElementById(focusNext.current)
    if (!el) return
    focusNext.current = null
    el.focus()
  })

  useEffect(() => {
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiRoute])

  if (!menu?.signedIn || !menu.canLink) return null
  const full = menu.set.length >= menu.maxLinked

  async function request(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    const res = await api.link(email.trim())
    setBusy(false)
    setSaid(res.message)
    if (res.ok) setEmail('')
    await reload()
  }

  async function unlink(account: string | number, you: boolean) {
    setBusy(true)
    const res = await api.unlink(account)
    setBusy(false)
    setUnlinking(null)
    if (res.ok && res.body.signedOut) return window.location.reload()
    // After an unlink, focus goes to the heading or intro. After a refusal, it returns to the row's button.
    focusNext.current = res.ok ? `${id}-h` : `${id}-unlink-${account}`
    setSaid(res.ok ? (you ? t.youUnlinked : t.unlinked) : res.message)
    await reload()
  }

  const showHeading = headingLevel !== 'none'
  const Heading = headingLevel === 'h3' ? 'h3' : 'h2'
  const headingId = `${id}-h`

  return (
    <section aria-labelledby={showHeading ? headingId : undefined}>
      <style>{linkedCss}</style>
      {showHeading && (
        <Heading id={headingId} className={headingClassName} tabIndex={-1}>
          {t.linkedHeading}
        </Heading>
      )}
      <p style={s.note} id={showHeading ? undefined : headingId} tabIndex={showHeading ? undefined : -1}>{t.linkedIntro(menu.maxLinked)}</p>
      {menu.set.length ? (
        <ul style={s.list}>
          {menu.set.map((m) => (
            <li key={String(m.id)} style={s.row}>
              <div>
                <strong>{m.label}</strong>
                {m.you ? ` ${t.thisAccount}` : ''}
                <p style={s.note}>{t.status(m.status, m.you)}</p>
              </div>
              {unlinking === m.id ? (
                <div role="group" aria-label={t.unlinkAsk(m.label)}>
                  <span>{t.unlinkAsk(m.you ? null : m.label)} </span>
                  <button id={`${id}-confirm-${m.id}`} type="button" className="hats-la-btn" style={s.button} disabled={busy} onClick={() => void unlink(m.id, m.you)}>
                    {t.unlink}
                  </button>{' '}
                  <button
                    type="button"
                    className="hats-la-btn"
                    style={s.button}
                    onClick={() => {
                      focusNext.current = `${id}-unlink-${m.id}`
                      setUnlinking(null)
                    }}
                  >
                    {t.keep}
                  </button>
                </div>
              ) : (
                <button
                  id={`${id}-unlink-${m.id}`}
                  type="button"
                  className="hats-la-btn"
                  style={s.button}
                  disabled={busy}
                  onClick={() => {
                    focusNext.current = `${id}-confirm-${m.id}`
                    setUnlinking(m.id)
                  }}
                  aria-label={t.unlinkNamed(m.label)}>
                  {t.unlink}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {full ? (
        <p style={s.note}>{t.setFull}</p>
      ) : (
        <form onSubmit={(e) => void request(e)}>
          <label htmlFor={`${id}-email`} style={{ display: 'block', marginBottom: 6 }}>
            {t.emailLabel}
          </label>
          <input id={`${id}-email`} type="email" autoComplete="off" required className="hats-la-input" style={s.input} value={email} onChange={(e) => setEmail(e.target.value)} />{' '}
          <button type="submit" className="hats-la-btn" style={s.button} disabled={busy || !email.trim()}>
            {t.send}
          </button>
        </form>
      )}
      <p role="status" style={s.note}>
        {said}
      </p>
    </section>
  )
}
