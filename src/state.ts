import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'

import type { Payload, PayloadRequest, Where } from 'payload'

import type { AuditEntry, HatsEvent, HatsState, HatsUser, ResolvedHatsOptions } from './types.js'

const KEY = '_hats'

/** Attaches the session's hat state to a user without it ever being serialised into a response. */
export function attachState<T extends object>(user: T, state: HatsState): T {
  Object.defineProperty(user, KEY, { value: state, enumerable: false, configurable: true, writable: false })
  return user
}

/** The hat state of a signed-in user (or request), for audit logs and the site's own checks. */
export function hatsStateOf(userOrReq: unknown): HatsState | null {
  if (!userOrReq || typeof userOrReq !== 'object') return null
  const user = 'payload' in userOrReq && 'user' in userOrReq ? (userOrReq as PayloadRequest).user : userOrReq
  return ((user as Record<string, unknown> | null)?.[KEY] as HatsState | undefined) ?? null
}

export const hatsOptions = (payload: Payload) => payload.config.custom?.hats as ResolvedHatsOptions

export const newToken = () => randomBytes(32).toString('base64url')
export const hashToken = (token: string) => createHash('sha256').update(`hats:${token}`).digest('hex')

/**
 * The marks the plugin puts on its own writes. They live in an async context only this module holds, so code outside
 * the plugin can't set them: nothing in `context` (which any server code can pass) counts. A mark is set for one
 * request object and holds for the code `withMark` runs and everything that code awaits, Payload's hooks included
 * (the Local API keeps the same request object through nested calls and hooks when `req` is passed, which every
 * plugin write does). It ends when that code returns, and code started elsewhere, or by the site from inside it
 * through `unmarked`, never sees it. (Symbol keys on `context` don't work: Payload treats a context with only symbol
 * keys as empty.)
 */
export const INTERNAL: unique symbol = Symbol('hats: the plugin itself')
export const DISSOLVING: unique symbol = Symbol('hats: dissolving a set')
type Mark = typeof INTERNAL | typeof DISSOLVING
type Marks = ReadonlyMap<object, ReadonlySet<Mark>>
const marks = new AsyncLocalStorage<Marks>()

const has = (req: PayloadRequest | undefined, mark: Mark) => Boolean(req && marks.getStore()?.get(req)?.has(mark))
export const isInternal = (req: PayloadRequest) => has(req, INTERNAL)
export const isDissolving = (req: PayloadRequest) => has(req, DISSOLVING)

/** Runs `fn` with the request carrying `mark`. The mark holds only inside `fn`, however it is nested or run alongside. */
export async function withMark<T>(req: PayloadRequest, mark: Mark, fn: () => Promise<T>): Promise<T> {
  const now = new Map(marks.getStore() ?? [])
  now.set(req, new Set([...(now.get(req) ?? []), mark]))
  return await marks.run(now, fn)
}

/** Runs `fn` with the request marked as the plugin's own. */
export const asPlugin = <T>(req: PayloadRequest, fn: () => Promise<T>): Promise<T> => withMark(req, INTERNAL, fn)

/**
 * Hooks the plugin owns. Every other hook (the site's, another plugin's), on any collection, runs with the marks
 * off, so code that isn't the plugin's never acts as the plugin, even when a plugin write sets it off on the same
 * request (an afterDelete another plugin put on `hat-members`, say).
 */
const own = new WeakSet<object>()
const plain = new WeakSet<object>()
export const ownHook = <T extends (...args: never[]) => unknown>(fn: T): T => {
  own.add(fn)
  return fn
}

/** Symbol key on a wrapper that points at the hook it wraps (the root original), so other plugins can tell their own hooks. */
const ORIGINAL = Symbol.for('extantape.hook.original')
const rootOf = (fn: unknown): unknown => {
  let h = fn
  const seen = new Set<unknown>()
  // Stops at the first repeat, so a marker that loops back on itself can't hang startup.
  while (typeof h === 'function' && !seen.has(h)) {
    seen.add(h)
    const next = (h as unknown as Record<symbol, unknown>)[ORIGINAL]
    if (typeof next !== 'function') break
    h = next
  }
  return h
}

type HookFn = (...args: unknown[]) => unknown
function unmarkHook(fn: unknown): unknown {
  if (typeof fn !== 'function' || own.has(fn) || plain.has(fn)) return fn
  const wrapped = (...args: unknown[]) => marks.exit(() => (fn as HookFn)(...args))
  plain.add(wrapped)
  // Lets another plugin that checks its own hooks by identity find the original behind the wrapper.
  ;(wrapped as unknown as Record<symbol, unknown>)[ORIGINAL] = rootOf(fn)
  return wrapped
}
function unmarkHookLists(hooks: unknown) {
  if (!hooks || typeof hooks !== 'object') return
  const lists = hooks as Record<string, unknown>
  for (const key of Object.keys(lists)) if (Array.isArray(lists[key])) lists[key] = (lists[key] as unknown[]).map(unmarkHook)
}
function unmarkFieldHooks(fields: unknown) {
  if (!Array.isArray(fields)) return
  for (const f of fields as Record<string, unknown>[]) {
    if (!f || typeof f !== 'object') continue
    unmarkHookLists(f.hooks)
    unmarkFieldHooks(f.fields)
    for (const b of (Array.isArray(f.blocks) ? f.blocks : []) as Record<string, unknown>[]) unmarkFieldHooks(b?.fields)
    for (const t of (Array.isArray(f.tabs) ? f.tabs : []) as Record<string, unknown>[]) unmarkFieldHooks(t?.fields)
  }
}
/** Wraps every hook that isn't the plugin's, in every collection, global and the config, to run with the marks off. */
export function unmarkForeignHooks(payload: Payload) {
  unmarkHookLists(payload.config.hooks)
  const configs = [...payload.config.collections, ...(payload.config.globals ?? [])] as unknown as Record<string, unknown>[]
  for (const c of configs) {
    unmarkHookLists(c.hooks)
    unmarkFieldHooks(c.fields)
    unmarkFieldHooks(c.flattenedFields)
  }
}

/**
 * A bulk delete or update by `where` that throws when any row fails. Payload's bulk operations catch a row's error and
 * return it in `errors`; with a transaction, the failure has usually ended the transaction already, so carrying on
 * would report a change that was undone. The plugin's own bulk writes go through these.
 */
type ByWhere = { collection: unknown; where: Where; [key: string]: unknown }
export async function removeWhere(payload: Payload, args: ByWhere) {
  stillInTransaction(args.req as PayloadRequest | undefined)
  const result = (await renamed(payload.delete(args as never))) as unknown as { docs: unknown[]; errors?: unknown[] }
  if (result.errors?.length) throw bulkError(result.errors, `Hats: ${result.errors.length} ${String(args.collection)} row(s) couldn't be removed.`)
  return result
}
export async function changeWhere(payload: Payload, args: ByWhere & { data: unknown }) {
  stillInTransaction(args.req as PayloadRequest | undefined)
  const result = (await renamed(payload.update(args as never))) as unknown as { docs: unknown[]; errors?: unknown[] }
  if (result.errors?.length) throw bulkError(result.errors, `Hats: ${result.errors.length} ${String(args.collection)} row(s) couldn't be changed.`)
  return result
}

/**
 * What the caller sees when a plugin write collided with another change to the same linked set (an account joining
 * it while this one leaves, say): the database refused one of the two, and trying again works.
 */
export const COLLIDED = 'Hats: a linked set was being changed at the same moment, so this couldn\'t finish. Try again.'
const collided = (message: string) => message === COLLIDED || /write ?conflict|NoSuchTransaction|transaction\b[^.]*\bhas been aborted/i.test(message)
const messageOf = (e: unknown) => String((e as { message?: unknown } | null)?.message ?? '')
function bulkError(errors: unknown[], plain: string) {
  const messages = errors.map(messageOf)
  // A collision says so even when later calls were then refused because it ended the transaction.
  return new Error(messages.some(collided) ? COLLIDED : messages.includes(ENDED) ? ENDED : plain)
}
/** The write's own error, or COLLIDED in its place when the database refused it for a collision. */
async function renamed<T>(write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (error) {
    throw collided(messageOf(error)) ? new Error(COLLIDED) : error
  }
}

/**
 * Events the plugin holds back until the change they describe is for real. `holdEvents` collects every `tell` for the
 * request made inside `fn` (its hooks included). Nested holds join the outermost one in the same call chain.
 *
 * - Without a transaction, every write is final as it's made, so the events go out when `fn` ends, also when it
 *   throws partway (the changes before the throw stay).
 * - With a transaction, they wait for that transaction: sent once the database has committed it, dropped if it's
 *   rolled back or its commit fails. So a delete undone by a collision, by a sibling document of the same bulk delete
 *   losing to a join (that ends the shared transaction), or by a site hook that throws after the plugin's never
 *   reports anything. If `fn` throws while its transaction is still live, its events still wait for the commit:
 *   Payload ends the transaction for a single delete, so they're dropped, but a bulk delete commits the documents
 *   that didn't fail along with what the failed one changed before its throw, and those events then go out.
 */
type Hold = { queue: HatsEvent[]; tx?: string | number }
const holds = new AsyncLocalStorage<ReadonlyMap<object, Hold>>()
type Pending = { req: PayloadRequest; event: HatsEvent }
/** Events waiting for their transaction to commit, by transaction id. */
const afterCommit = new Map<string | number, Pending[]>()
/** Transactions rolled back lately, and the last transaction a hold saw on each request. */
const ended = new Set<string | number>()
/** Transactions the database refused a write in for a collision lately. Calls refused after that say COLLIDED. */
const collidedIn = new Set<string | number>()
const remember = (set: Set<string | number>, key: string | number) => {
  set.add(key)
  // Only the latest few matter (a bulk operation's siblings check right after); the oldest go first.
  if (set.size > 1000) set.delete(set.values().next().value!)
}
/** Why a transaction ended: a collision says so, anything else is ENDED. */
const endedError = (tx: string | number | undefined) => new Error(tx !== undefined && collidedIn.has(tx) ? COLLIDED : ENDED)
const lastTx = new WeakMap<object, string | number>()
// Payload leaves a promise in `transactionID` while one starts (and for good on a database without transactions). It
// may come from another realm, so it's recognized by its `then`, and only a string or number counts as a transaction.
const thenable = (t: unknown): t is PromiseLike<unknown> => typeof (t as { then?: unknown } | null)?.then === 'function'
/**
 * Takes the `transactionID` off a `req` that came in without one. Payload's `initTransaction` leaves a promise there
 * for good on a database that has no transactions, and a request must leave as it arrived. A req that came with a
 * transaction is left alone: the host owns it, and if the database ended it, it stays ended.
 */
export function restoreTransaction(req: PayloadRequest, before: unknown) {
  if (before) return
  if (before === undefined) delete (req as { transactionID?: unknown }).transactionID
  else (req as { transactionID?: unknown }).transactionID = before
}

const liveTx = (req: PayloadRequest) => {
  const t = req.transactionID as unknown
  return (typeof t === 'string' && t !== '') || typeof t === 'number' ? t : undefined
}

/**
 * What the caller sees when the transaction a change ran in ended under it (another document of the same bulk delete
 * failed, say). The plugin stops there, so nothing of its clean-up is written outside the transaction.
 */
export const ENDED = "Hats: the transaction this change ran in ended (another change in it failed), so the plugin's clean-up stopped there. Try again."

/** Throws ENDED when the hold this request is in started inside a transaction that has since ended. */
export function stillInTransaction(req: PayloadRequest | undefined) {
  const hold = req ? holds.getStore()?.get(req) : undefined
  if (req && hold?.tx !== undefined && liveTx(req) !== hold.tx) throw endedError(hold.tx)
}

export async function holdEvents<T>(req: PayloadRequest, fn: () => Promise<T>): Promise<T> {
  if (holds.getStore()?.has(req)) return await fn()
  const raw = req.transactionID as unknown
  if (thenable(raw)) await Promise.resolve(raw).catch(() => undefined)
  const tx = liveTx(req)
  if (tx !== undefined) lastTx.set(req, tx)
  else {
    // The request's transaction was rolled back before this hook started (a sibling document failed first): its
    // clean-up would write outside any transaction, so it doesn't start.
    const was = lastTx.get(req)
    if (was !== undefined && ended.has(was)) throw endedError(was)
  }
  const hold: Hold = { queue: [], tx }
  const now = new Map(holds.getStore() ?? [])
  now.set(req, hold)
  let result: T
  try {
    result = await holds.run(now, fn)
  } catch (error) {
    await release(req, hold)
    throw error
  }
  await release(req, hold)
  return result
}
/**
 * Hands a hold's events on when `fn` ends, whether or not it threw: sent now without a transaction, otherwise left
 * for the commit while the transaction is still the live one. A throw doesn't drop them by itself, because Payload
 * doesn't always end the transaction for it (a bulk delete commits the documents that didn't fail), and what was
 * changed before the throw is then kept.
 */
async function release(req: PayloadRequest, hold: Hold) {
  if (hold.tx === undefined) return await sendAll(req, hold.queue)
  if (liveTx(req) !== hold.tx || !hold.queue.length) return
  const list = afterCommit.get(hold.tx) ?? []
  for (const event of hold.queue.splice(0)) list.push({ req, event })
  afterCommit.set(hold.tx, list)
}
async function sendAll(req: PayloadRequest, queue: HatsEvent[]) {
  for (const event of queue.splice(0)) await send(req.payload, req, event)
}

/**
 * Wraps the database adapter's commit and rollback so held events follow their transaction. Payload commits and rolls
 * back through these two methods for every operation that opens a transaction; a host transaction goes through them
 * too when the host ends it.
 */
const WATCHED = Symbol.for('extantape.hats.transactions')
type TxFn = (this: unknown, id?: unknown) => Promise<void>
export function watchTransactions(payload: Payload) {
  const db = payload.db as unknown as Record<string | symbol, unknown>
  if (db[WATCHED]) return
  db[WATCHED] = true
  const commit = db.commitTransaction as TxFn | undefined
  const rollback = db.rollbackTransaction as TxFn | undefined
  // A transaction id is a string or a number. A promise in its place (notx mode keeps one there) never held any
  // events, so it is passed straight through: the wrapper adds no wait to a commit with nothing held.
  const keyOf = (id: unknown) => (typeof id === 'string' && id !== '') || typeof id === 'number' ? id : undefined
  if (typeof commit === 'function')
    db.commitTransaction = async function (this: unknown, id?: unknown) {
      const key = keyOf(id)
      const pending = key === undefined ? undefined : afterCommit.get(key)
      if (!pending) return commit.call(this, id)
      afterCommit.delete(key!)
      await commit.call(this, id)
      for (const p of pending) await send(payload, p.req, p.event)
    }
  if (typeof rollback === 'function')
    db.rollbackTransaction = async function (this: unknown, id?: unknown) {
      const key = keyOf(id)
      if (key !== undefined) {
        afterCommit.delete(key)
        remember(ended, key)
      }
      await rollback.call(this, id)
    }
  // Database calls made inside a hold that started in a transaction are pinned to that transaction. Payload ends a
  // shared transaction by removing it from the adapter's open sessions and then clearing `req.transactionID`; a call
  // that looks up its session after that (Payload's own writes for a plugin delete included) would find none, or start
  // a new transaction, and write outside the one it belongs to. Here the call gets a request whose transaction id
  // is read at the moment the adapter looks up its session, and refuses with ENDED when that transaction is gone, so
  // no check-then-write gap is left.
  const sessions = () => db.sessions as Record<string, { inTransaction?: () => boolean } | undefined> | undefined
  const pinned = (req: PayloadRequest, tx: string | number) =>
    Object.create(req, {
      transactionID: {
        enumerable: true,
        configurable: true,
        get() {
          const open = sessions()
          // An adapter without a list of open sessions can't be checked (said in the README).
          if (!open || typeof open !== 'object') return tx
          const session = open[String(tx)]
          if (!session || (typeof session.inTransaction === 'function' && !session.inTransaction())) throw endedError(tx)
          return tx
        },
        set() {},
      },
    }) as PayloadRequest
  for (const name of PINNED) {
    const fn = db[name]
    if (typeof fn !== 'function') continue
    db[name] = function (this: unknown, args?: { req?: PayloadRequest }, ...rest: unknown[]) {
      const req = args?.req
      const hold = req ? holds.getStore()?.get(req) : undefined
      if (!req || hold?.tx === undefined) return (fn as (...a: unknown[]) => unknown).call(this, args, ...rest)
      const tx = hold.tx
      const result = (fn as (...a: unknown[]) => unknown).call(this, { ...args, req: pinned(req, tx) }, ...rest)
      // A collision ends the transaction, and the calls refused after it then report the collision too.
      return Promise.resolve(result).catch((error: unknown) => {
        if (collided(messageOf(error))) remember(collidedIn, tx)
        throw error
      })
    }
  }
}
/** The adapter calls pinned to a hold's transaction: every read and write Payload makes for a collection. */
const PINNED = ['count', 'create', 'deleteMany', 'deleteOne', 'find', 'findOne', 'updateMany', 'updateOne', 'upsert'] as const

/**
 * An id as a relationship to `slug` stores it: a number where that collection's ids are numbers (SQL adapters by
 * default, or a custom number id), otherwise as it is. The plugin compares ids as strings, so every id it writes
 * into a relationship goes through this first.
 */
export function relId(payload: Payload, slug: string, v: unknown): string | number | null {
  if (v == null) return null
  const id = idOf(v)
  const type = (payload.collections as Record<string, { customIDType?: string } | undefined>)[slug]?.customIDType ?? payload.db.defaultIDType
  return type === 'number' && /^-?\d+(\.\d+)?$/.test(id) ? Number(id) : id
}

/**
 * Runs one of the site's own callbacks with the plugin's marks off the request, so nothing the site does from it
 * passes as the plugin. The marks come back afterwards.
 */
export async function unmarked<T>(req: PayloadRequest | undefined, fn: () => T | Promise<T>): Promise<T> {
  const held = marks.getStore()
  if (!req || !held?.has(req)) return await fn()
  const now = new Map(held)
  now.delete(req)
  return await marks.run(now, fn)
}

/**
 * Runs `fn` after every earlier `serial` call on the same request has finished. Payload deletes the documents of a
 * bulk delete side by side on one request; the plugin's clean-up after each account runs one at a time, so two
 * accounts leaving one set together can't each see the other still there.
 */
const queues = new WeakMap<object, Promise<unknown>>()
export function serial<T>(req: PayloadRequest, fn: () => Promise<T>): Promise<T> {
  const before = queues.get(req) ?? Promise.resolve()
  const run = before.then(fn, fn)
  queues.set(
    req,
    run.catch(() => undefined),
  )
  return run
}

/** The longest the plugin waits for the site's `onEvent` handler; it carries on unwaited after. */
export const TELL_MS = 2000

/** An error's name for the log, only when it's a short plain word; anything else, or a name that throws, is `Error`. */
export function safeName(error: unknown): string {
  try {
    const name = (error as { name?: unknown } | null | undefined)?.name
    return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : typeof error === 'object' && error ? 'Error' : typeof error
  } catch {
    return 'Error'
  }
}

/**
 * Tells the site about an event once the change is made. The handler runs unmarked. One that throws is logged by its
 * error's name only (a message can carry what the event was about) and skipped, and one still running after
 * `TELL_MS` is left to finish unwaited, so a handler can never block or undo what already happened.
 */
export async function tell(payload: Payload, req: PayloadRequest | undefined, event: HatsEvent) {
  if (!hatsOptions(payload).onEvent) return
  const hold = req ? holds.getStore()?.get(req) : undefined
  if (hold) {
    hold.queue.push(event)
    return
  }
  await send(payload, req, event)
}
async function send(payload: Payload, req: PayloadRequest | undefined, event: HatsEvent) {
  const onEvent = hatsOptions(payload).onEvent
  if (!onEvent) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), TELL_MS)
  })
  const run = unmarked(req, () => onEvent(event)).then(
    () => 'ok' as const,
    (error: unknown) => {
      payload.logger.error({ msg: `Hats: an onEvent handler failed on ${event.type} (${safeName(error)})` })
      return 'failed' as const
    },
  )
  try {
    if ((await Promise.race([run, late])) === 'late') payload.logger.warn({ msg: `Hats: an onEvent handler on ${event.type} is still running; the plugin didn't wait for it` })
  } finally {
    clearTimeout(timer)
  }
}

/** Thrown when the host's `audit` hook didn't take an entry. The change it was for must not be committed. */
export class AuditFailed extends Error {
  constructor() {
    super('Hats: the audit hook did not take an entry')
    this.name = 'AuditFailed'
  }
}

/**
 * Gives the host's `audit` hook its entries, one at a time, awaited, with the plugin's marks off. Called after the
 * writes and before they are committed. A hook that throws stops the call with `AuditFailed`; it is logged by its
 * error's name only, since a message can carry what the entry was about. Without the hook this does nothing.
 */
export async function writeAudit(payload: Payload, req: PayloadRequest, entries: Omit<AuditEntry, 'req'>[]) {
  const audit = hatsOptions(payload).audit
  if (typeof audit !== 'function') return
  for (const entry of entries) {
    try {
      await unmarked(req, () => audit({ ...entry, req }))
    } catch (error) {
      payload.logger.error({ msg: `Hats: the audit hook failed on ${entry.action} (${safeName(error)})` })
      throw new AuditFailed()
    }
  }
}

/** Link requests still working after their answer, so tests (and a graceful shutdown) can wait for them. */
const working = new Set<Promise<unknown>>()
export function trackWork(p: Promise<unknown>) {
  working.add(p)
  void p.finally(() => working.delete(p))
}
/** Resolves once every link request's work has finished, including any started meanwhile. */
export async function linkWorkSettled() {
  while (working.size) await Promise.allSettled([...working])
}

export const idOf = (v: unknown) => String(v && typeof v === 'object' && 'id' in v ? (v as { id: unknown }).id : v)
export type { HatsUser }
