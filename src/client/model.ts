/**
 * The switcher's decisions, kept apart from React so they can be tested on their own: which hat is worn, how the
 * groups and rows are ordered, which hats ask for a code, what the trigger says, where focus goes, and the note
 * kept across the reload after a switch.
 */
import type { HatsMenu, MenuHat } from './api.js'

export type SignedInMenu = Extract<HatsMenu, { signedIn: true }>

/** What a site can say about one account, to head its group (for example its job: "Maintainer account"). */
export type AccountInfo = { id: string | number; label: string; hats: MenuHat[]; current: boolean }

export type SwitcherOptions = {
  /** The heading for an account's group. Default: "This account" for the current one, "Linked account" for others. */
  accountTitle?: (account: AccountInfo) => string
  /** The same two headings as plain text, for a switch that can't be given a function (the admin header). `accountTitle` wins when both are set. */
  accountTitles?: { current?: string; linked?: string }
  /**
   * One helper line under each hat: by hat id, or a function of the hat and its account (so the same hat can read
   * differently on different accounts). A hat with none shows no line.
   */
  hatHelp?: HatHelp
  /** The order of hats inside a group. Default: as the site gives them, with hats that ask for a code last. */
  orderHats?: (hats: MenuHat[]) => MenuHat[]
}

export type HatHelp = Record<string, string> | ((hat: MenuHat, account: AccountInfo) => string | null | undefined)

/** The helper line for one hat on one account's group, if the site gave one. */
export function helpLine(help: HatHelp | undefined, hat: MenuHat, group: Group): string | undefined {
  if (!help) return undefined
  const line = typeof help === 'function' ? help(hat, { id: group.id, label: group.email, hats: group.hats, current: group.current }) : Object.hasOwn(help, hat.id) ? help[hat.id] : undefined
  return line || undefined
}

export type Group = {
  /** Undefined for the current account (a switch without `account` stays on it). */
  account: string | number | undefined
  id: string | number
  title: string
  email: string
  current: boolean
  hats: MenuHat[]
  /** The account's narrowest hat, as the site gave it (before ordering): where "Back to …" goes. */
  first: MenuHat | undefined
}

/** A hat that asks for a code, or that the site marks sensitive, sits after the ones that don't. */
export const isSensitive = (h: MenuHat) => h.needsCode || h.sensitive === true

/** Default order: as given, with sensitive hats after the others. Stable, so the site's own order holds inside each part. */
export const defaultOrder = (hats: MenuHat[]) => [...hats.filter((h) => !isSensitive(h)), ...hats.filter(isSensitive)]

/**
 * The hat worn now: the menu's hat, else the hidden hat the server named in `wearing`, else the account's full set
 * (the last hat) for a plain sign-in. A hidden hat worn now is never one of the rows.
 */
export const currentHatOf = (menu: SignedInMenu): MenuHat | undefined =>
  menu.hats.find((h) => h.id === menu.hat) ?? (menu.wearing && menu.wearing.id === menu.hat ? { id: menu.wearing.id, label: menu.wearing.label, needsCode: false } : undefined) ?? menu.hats.at(-1)

/**
 * The groups the panel draws: all of them, except the current account's when it has no rows because the hat worn
 * there is hidden and nothing else on it is offered. An empty group would be a labeled group with nothing to choose.
 */
export const shownGroups = (menu: SignedInMenu, groups: Group[]) => groups.filter((g) => g.hats.length > 0 || !(g.current && menu.wearing))

/** Whether the hat worn now is one of the current account's rows (it isn't when the site hides it). */
export const wornIsRow = (menu: SignedInMenu, current: MenuHat | undefined) => Boolean(current && menu.hats.some((h) => h.id === current.id))


/** The groups, current account first, then linked accounts in the order the server gives. */
export function groupsOf(menu: SignedInMenu, opts: SwitcherOptions = {}, words: { accountThis: string; accountLinked: string } = { accountThis: 'This account', accountLinked: 'Linked account' }): Group[] {
  const order = opts.orderHats ?? defaultOrder
  const title = opts.accountTitle ?? ((a: AccountInfo) => (a.current ? (opts.accountTitles?.current ?? words.accountThis) : (opts.accountTitles?.linked ?? words.accountLinked)))
  const one = (id: string | number, email: string, hats: MenuHat[], current: boolean): Group => ({
    account: current ? undefined : id,
    id,
    title: title({ id, label: email, hats, current }),
    email,
    current,
    hats: order(hats),
    first: hats[0],
  })
  return [one(menu.account.id, menu.account.label, menu.hats, true), ...menu.linked.map((l) => one(l.id, l.label, l.hats, false))]
}

/** What tapping a row does: nothing for the hat worn now, the code screen for one that asks, else switch at once. */
export function actionFor(group: Group, hat: MenuHat, current: MenuHat | undefined): 'none' | 'code' | 'switch' {
  if (group.current && current && hat.id === current.id) return 'none'
  return hat.needsCode ? 'code' : 'switch'
}

/**
 * The narrowest offered hat on the current account, offered as "Back to …" when the hat worn is above it. Null when
 * already there, when the narrowest would itself ask for a code, or when the hat worn is hidden: the menu doesn't say
 * where a hidden hat sits, so "back" could be a step up, and the rows are there to switch away.
 */
export function backHat(menu: SignedInMenu): MenuHat | null {
  const first = menu.hats[0]
  const current = currentHatOf(menu)
  if (!first || !current || first.id === current.id || first.needsCode || !wornIsRow(menu, current)) return null
  return first
}

/** Trigger words, at most `max` characters, cut with an ellipsis. */
export const clip = (s: string, max = 24) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`)

/** A stable element id for one hat's radio, so the code screen can hand focus back to it. */
export const radioId = (base: string, account: string | number | undefined, hat: string) =>
  `${base}-r-${String(account ?? 'self').replace(/[^A-Za-z0-9_-]/g, '_')}-${hat.replace(/[^A-Za-z0-9_-]/g, '_')}`

/**
 * Where focus goes after an action: back to the hat's radio when the code screen is left with Cancel, to the
 * trigger when the panel closes, and to the code box when the code screen opens.
 */
export function focusAfter(action: 'cancel-code' | 'close' | 'open-code', ids: { trigger: string; radio: string; code: string }): string {
  if (action === 'cancel-code') return ids.radio
  if (action === 'open-code') return ids.code
  return ids.trigger
}

/**
 * A typed or pasted code, ready to send: spaces removed, and dashes too for the numeric code ("123 456" and
 * "123-456" both become "123456"). Recovery codes (`otherWay`) keep their dashes. Not capped; the server decides.
 */
export const cleanCode = (raw: string, otherWay = false) => raw.replace(otherWay ? /\s+/g : /[\s-]+/g, '')

/**
 * The note kept across the reload after a switch, read once by the next page. `user` is the account acted as after
 * the switch and `hatId` the hat put on, so the next page shows the note only to that account wearing that hat.
 */
export type SwitchedNote = { hat: string; back: { id: string; label: string } | null; at: number; user: string; hatId: string }
/** Who the page is signed in as when it reads the note: the account's id and the id of the hat worn. */
export type NoteReader = { user: string | number; hat: string | null }
export const NOTE_KEY = 'hats:switched'
/** A note older than this is stale (a switch that never reloaded, or a tab left for later) and is dropped. */
export const NOTE_MAX_AGE_MS = 60_000
/** Written over a shown note that storage refuses to remove, so later pages know it was shown. */
export const NOTE_SHOWN = 'shown'

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** The shown note each storage refused to remove, for this page's lifetime. It holds when the marker can't be written either. */
const shownHere = new WeakMap<object, string>()

const read = (store: Store | undefined): string | null => {
  try {
    return store?.getItem(NOTE_KEY) ?? null
  } catch {
    // Storage blocked: there is no note to read.
    return null
  }
}

export function saveNote(store: Store | undefined, note: Omit<SwitchedNote, 'at' | 'user'> & { user: string | number }, now = Date.now()) {
  try {
    store?.setItem(NOTE_KEY, JSON.stringify({ ...note, user: String(note.user), at: now }))
  } catch {
    // Storage full or blocked: the switch still happened, there's just no note.
  }
}

/** Whether something that could be a note is stored and hasn't been shown. Lets a page ask who is signed in only when there is a note to show. */
export function noteWaiting(store: Store | undefined): boolean {
  const raw = read(store)
  return Boolean(raw) && raw !== NOTE_SHOWN && !(store && shownHere.get(store) === raw)
}

/**
 * Reads the note for `reader`, the account signed in now and the hat it wears. By default it's removed, so it shows
 * once; `keep` leaves it for whoever shows it to remove (a page that mounts twice, or is replaced before the note
 * appears, must not lose it). A note is dropped when it is malformed or stale, when it was already shown, when it
 * names no account or hat, when it belongs to another account or another hat, or when the reader isn't known.
 */
export function takeNote(store: Store | undefined, reader: NoteReader | null | undefined, now = Date.now(), keep = false): SwitchedNote | null {
  const raw = read(store)
  if (!raw) return null
  let n: Partial<SwitchedNote> | null = null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) n = parsed as Partial<SwitchedNote>
  } catch {
    // Not JSON (the shown marker included): dropped below.
  }
  const fresh = n !== null && typeof n.hat === 'string' && typeof n.at === 'number' && Number.isFinite(n.at) && now - n.at <= NOTE_MAX_AGE_MS && n.at <= now + 5_000
  const theirs = n !== null && Boolean(reader) && typeof n.user === 'string' && n.user !== '' && n.user === String(reader!.user) && typeof n.hatId === 'string' && n.hatId === reader!.hat
  const ok = fresh && theirs && !(store && shownHere.get(store) === raw)
  // A bad note is always removed. A good one is removed unless `keep`; if removing fails it is still returned, once.
  if (!ok || !keep) dropNote(store)
  if (!ok || n === null) return null
  const back = n.back && typeof n.back === 'object' && typeof n.back.id === 'string' && typeof n.back.label === 'string' ? { id: n.back.id, label: n.back.label } : null
  return { hat: n.hat as string, back, at: n.at as number, user: n.user as string, hatId: n.hatId as string }
}

/**
 * Removes the note once it has been shown, or because it is bad. When storage refuses (removal throws, or the note
 * is still there after), the note is remembered for this page and the shown marker is written over it, so it doesn't
 * show again. If that write is refused too, only this page remembers: a later page load inside the note's 60 seconds
 * shows it again.
 */
export function dropNote(store: Store | undefined) {
  if (!store) return
  const raw = read(store)
  try {
    store.removeItem(NOTE_KEY)
    if (read(store) === null) return
  } catch {
    // Storage blocked: handled below.
  }
  if (raw && raw !== NOTE_SHOWN) shownHere.set(store, raw)
  try {
    store.setItem(NOTE_KEY, NOTE_SHOWN)
  } catch {
    // Storage refuses writes too: the page's own record is all there is.
  }
}

/** This tab's sessionStorage, or nothing where there is none (server render, storage blocked). */
export const session = (): Store | undefined => {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    return undefined
  }
}
