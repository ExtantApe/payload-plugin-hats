import { APIError, validations, type CollectionConfig, type PayloadRequest, type Validate } from 'payload'

import { exactlyTrue } from './access.js'
import { checkLink, loadAccount } from './linking.js'
import { dissolveIfAlone, revokeSessions } from './sessions.js'
import { hatsStateOf, idOf, isDissolving, isInternal, ownHook, tell } from './state.js'
import { LINKS, MEMBERS, REQUESTS, SESSIONS, type HatsUser, type ResolvedHatsOptions } from './types.js'

const internal = isInternal

/**
 * Required on every write, but nullable in the database. On SQL databases the account's foreign key sets these to
 * null as the account is deleted; a NOT NULL column would refuse that, so the delete failed. The plugin removes those
 * rows straight after, in the account's afterDelete.
 */
const requiredOnWrite: Validate = (value, options) => validations.relationship(value as never, { ...(options as object), required: true } as never)

/**
 * An account relationship every row must have. On MongoDB it stays `required`, as in 0.4.0, so its indexes come out
 * exactly as 0.4.0 built them (Payload makes a unique index sparse when the field isn't required, and a database that
 * already has the 0.4.0 index then refuses to start with `ensureIndexes`). MongoDB has no foreign keys, so nothing
 * there needs the column to take null. On SQL databases the column is nullable and the rule moves to validation.
 */
const requiredAccount = (sql: boolean) => (sql ? { validate: requiredOnWrite } : { required: true as const })

/**
 * Whether the request's user may approve links. A person never approves their own link: an approver who is (or
 * who signed in as) a member of the set is refused, so the owner's own links need another approver. Only an exact
 * `true` from `canApproveLinks` counts: a truthy value or a thrown error is a no.
 */
async function approver(opts: ResolvedHatsOptions, req: PayloadRequest) {
  const user = req.user as HatsUser | null
  if (!user || user.collection !== opts.users || !opts.canApproveLinks) return false
  const ask = opts.canApproveLinks
  return exactlyTrue(() => ask({ req, user }))
}

export function hatCollections(opts: ResolvedHatsOptions, sql: boolean): CollectionConfig[] {
  const canApprove = ({ req }: { req: PayloadRequest }) => approver(opts, req)
  const never = () => false

  const links: CollectionConfig = {
    slug: LINKS,
    labels: { singular: 'Linked set', plural: 'Linked sets' },
    admin: { hidden: true, group: 'Accounts', useAsTitle: 'label' },
    access: { read: canApprove, create: never, update: never, delete: never },
    fields: [
      // What approvers see where a row names its set: "Started by someone@example.com".
      { name: 'label', type: 'text', admin: { readOnly: true } },
      { name: 'requestedBy', type: 'relationship', relationTo: opts.users as never, admin: { readOnly: true } },
    ],
  }

  const members: CollectionConfig = {
    slug: MEMBERS,
    labels: { singular: 'Linked account', plural: 'Linked accounts' },
    admin: {
      group: 'Accounts',
      defaultColumns: ['user', 'status', 'link', 'confirmedAt', 'approvedAt'],
      description:
        'Accounts that one person asked to link. Approve a confirmed one by setting its status to Approved. You can’t approve a set you belong to. Delete a row to unlink it.',
    },
    access: { read: canApprove, create: never, update: canApprove, delete: canApprove },
    fields: [
      { name: 'link', type: 'relationship', relationTo: LINKS, required: true, index: true, label: 'Linked set', admin: { readOnly: true, description: 'Filter the list by this set to see every account in it.' } },
      { name: 'user', type: 'relationship', relationTo: opts.users as never, ...requiredAccount(sql), unique: true, admin: { readOnly: true } },
      {
        name: 'status',
        type: 'select',
        required: true,
        defaultValue: 'requested',
        options: [
          { label: 'Waiting for the email to be confirmed', value: 'requested' },
          { label: 'Confirmed, waiting for approval', value: 'confirmed' },
          { label: 'Approved', value: 'approved' },
        ],
      },
      { name: 'tokenHash', type: 'text', index: true, hidden: true },
      { name: 'tokenExpires', type: 'date', hidden: true },
      { name: 'addedBy', type: 'relationship', relationTo: opts.users as never, admin: { readOnly: true } },
      { name: 'confirmedAt', type: 'date', admin: { readOnly: true } },
      { name: 'approvedBy', type: 'relationship', relationTo: opts.users as never, admin: { readOnly: true } },
      { name: 'approvedAt', type: 'date', admin: { readOnly: true } },
    ],
    hooks: {
      beforeChange: [
        ownHook(async ({ data, originalDoc, operation, req }) => {
          if (internal(req)) return data
          // Outside the plugin's own endpoints, the only change allowed is an approver approving a confirmed account.
          if (operation !== 'update' || !originalDoc) throw new APIError('Links are requested from the account page.', 403, undefined, true)
          if (!(await approver(opts, req))) throw new APIError('You can’t approve links.', 403, undefined, true)
          const fields = ['link', 'user', 'tokenHash', 'tokenExpires', 'addedBy', 'confirmedAt', 'approvedBy', 'approvedAt'] as const
          for (const f of fields)
            if (f in data && data[f] !== undefined && String(idOf(data[f] ?? null)) !== String(idOf(originalDoc[f] ?? null)))
              throw new APIError('Only the status can be changed here.', 403, undefined, true)
          if (data.status === originalDoc.status) return data
          if (originalDoc.status !== 'confirmed' || data.status !== 'approved')
            throw new APIError('Only a confirmed account can be approved, and an approval can’t be undone here: delete the row to unlink.', 400, undefined, true)
          const me = req.user as HatsUser
          const people = [String(me.id), hatsStateOf(me)?.via].filter(Boolean) as string[]
          const mine = await req.payload.count({
            collection: MEMBERS,
            where: { and: [{ link: { equals: idOf(originalDoc.link) } }, { user: { in: people } }] },
            overrideAccess: true,
            req,
          })
          if (mine.totalDocs > 0) throw new APIError('You can’t approve a set you belong to. Ask another administrator.', 403, undefined, true)
          // The shared link check holds at approval too, whatever happened before: the account still has to be one
          // that may be linked and isn't disabled, and a set never has more approved accounts than maxLinked.
          const account = originalDoc.user == null ? null : await loadAccount(req.payload, idOf(originalDoc.user), req)
          if (!account) throw new APIError('That account no longer exists.', 400, undefined, true)
          const check = await checkLink(req.payload, opts, { req, set: idOf(originalDoc.link), members: [account], joining: [], count: 'approved' })
          if (!check.ok) throw new APIError(check.message, check.status, { reason: check.reason }, true)
          return { ...data, approvedBy: me.id, approvedAt: new Date().toISOString() }
        }),
      ],
      afterChange: [
        ownHook(async ({ doc, previousDoc, operation, req }) => {
          if (operation === 'update' && previousDoc?.status !== 'approved' && doc.status === 'approved' && !internal(req))
            await opts.onEvent?.({ type: 'link-approved', req, link: idOf(doc.link), account: idOf(doc.user), by: String((req.user as HatsUser).id) })
        }),
      ],
      afterDelete: [
        ownHook(async ({ doc, req }) => {
          const link = idOf(doc.link)
          const account = idOf(doc.user)
          await revokeSessions(req.payload, { and: [{ link: { equals: link } }, { or: [{ user: { equals: account } }, { via: { equals: account } }] }] }, 'unlinked', req)
          if (!internal(req)) await tell(req.payload, req, { type: 'unlinked', payload: req.payload, link, account, by: req.user ? String((req.user as HatsUser).id) : null })
          if (!isDissolving(req)) await dissolveIfAlone(req.payload, link, req)
        }),
      ],
    },
  }

  const sessions: CollectionConfig = {
    slug: SESSIONS,
    admin: { hidden: true },
    access: { read: never, create: never, update: never, delete: never },
    fields: [
      { name: 'sid', type: 'text', required: true, unique: true },
      { name: 'user', type: 'text', required: true, index: true },
      { name: 'via', type: 'text', index: true },
      { name: 'link', type: 'text', index: true },
      { name: 'hat', type: 'text' },
      // Per account: when its second factor was last given in this browser, so switching up is asked again later.
      { name: 'steppedUp', type: 'json' },
      { name: 'expiresAt', type: 'date', index: true },
      // Set when the session is ended. Kept so a session Payload puts back by accident stays signed out.
      { name: 'revokedAt', type: 'date', index: true },
    ],
  }

  // A link request waiting for the other account to confirm. Nobody reads or writes these but the plugin, so the
  // person asking can't tell from them whether the address they gave has an account. One is written for every
  // request, whatever the address; `account` is set only when an invitation was sent, and only one invitation to an
  // account is open at a time, which the unique `holds` field enforces.
  const requests: CollectionConfig = {
    slug: REQUESTS,
    admin: { hidden: true },
    access: { read: never, create: never, update: never, delete: never },
    fields: [
      { name: 'requestedBy', type: 'relationship', relationTo: opts.users as never, ...requiredAccount(sql), index: true },
      { name: 'account', type: 'relationship', relationTo: opts.users as never, index: true },
      // Unique, so the database keeps it to one open invitation per account even when requests arrive together:
      // `account:<id>` while an invitation is open, otherwise a random `none:` value that holds nothing.
      { name: 'holds', type: 'text', required: true, unique: true, index: true },
      { name: 'tokenHash', type: 'text', index: true },
      { name: 'expiresAt', type: 'date', required: true, index: true },
      // The asker's set when they asked, so a confirmation can't put the account into a set the invitation came before.
      { name: 'link', type: 'text' },
    ],
    hooks: {
      beforeChange: [
        ownHook(({ data, req }) => {
          // Server code with overrideAccess included: a request written outside the plugin could be confirmed.
          if (!internal(req)) throw new APIError('Only the hats plugin writes link requests.', 403, undefined, true)
          return data
        }),
      ],
    },
  }

  return [links, members, sessions, requests]
}
