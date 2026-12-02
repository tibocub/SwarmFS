// What happened to entries over time (Drive#history), and putting it back (Drive#restore with a version,
// Drive#revertFolder). Built on hypergraph's `recordHistory`: every restore is a new write.

import fs from 'fs'
import path from 'path'
import { SwarmFSError } from './errors.js'
import { BIN, rootOf, nextBase } from './types.js'
import { all, localPath } from './holdings.js'
import { namesOf } from './members.js'

/**
 * @typedef {import('./drive.js').Drive} Drive
 * @typedef {import('./drive.js').Change} Change
 * @typedef {import('./drive.js').RevertReport} RevertReport
 * @typedef {import('./types.js').EntryRecord} EntryRecord
 * @typedef {import('./types.js').ContentRef} ContentRef
 * @typedef {{ name: string, parent: string, from: string, content: ContentRef | null, data: Uint8Array | null, mtime: number | undefined }} State an entry as one version left it
 * @typedef {{ version: number, state: State | null, author: string | null, stamp: number, counts: boolean }} Version
 */

export const KEEP_DAYS = 30

/**
 * Every version held, oldest first. `state` null: its fields are not readable here.
 * @param {Drive} drive
 * @param {string} id
 * @returns {Promise<Version[]>}
 */
async function versionsOf (drive, id) {
  const rows = await drive.space.recordHistory(id)
  return rows.reverse().map((r, i) => {
    const v = /** @type {Record<string, any>} */ (r.values)
    return {
      version: i + 1,
      author: r.author,
      stamp: r.stamp,
      counts: r.counts !== false,
      state: typeof v.name === 'string' ? { name: v.name, parent: v.parent, from: v.from || '', content: v.content || null, data: v.data || null, mtime: v.mtime ?? undefined } : null
    }
  })
}

/** @param {State} s the folder an entry counts as being in: where it was, in the bin */
const placeOf = (s) => (s.parent === BIN ? s.from : s.parent)
/** @param {State | null | undefined} s */
const rootOfState = (s) => (s?.content ? rootOf(s.content) : null)

/**
 * @param {Drive} drive
 * @param {string} id
 * @param {Map<string, string>} names
 * @returns {Promise<Change[]>} oldest first
 */
async function changesOf (drive, id, names) {
  const versions = await versionsOf(drive, id)
  /** @type {Change[]} */
  const out = []
  /** @type {State | null} */
  let prev = null
  /** @type {Set<string>} contents before `prev` */
  const earlier = new Set()
  for (const v of versions) {
    const s = v.state
    /** @type {Change['changes']} */
    const changes = []
    if (s && v.counts) {
      if (!prev) changes.push('added')
      else {
        if (rootOfState(s) !== rootOfState(prev)) changes.push(earlier.has(/** @type {string} */ (rootOfState(s))) ? 'restored' : 'edited')
        if (s.name !== prev.name) changes.push('renamed')
        if (s.parent === BIN && prev.parent !== BIN) changes.push('binned')
        else if (prev.parent === BIN && s.parent !== BIN) changes.push('restored')
        else if (s.parent !== prev.parent) changes.push('moved')
        if (!changes.length) changes.push('edited')
      }
    }
    out.push({
      id,
      kind: s?.content ? 'file' : 'folder',
      name: s?.name ?? '',
      version: v.version,
      by: { identity: v.author, name: (v.author && names.get(v.author)) || null },
      time: v.stamp,
      size: s?.content ? s.content.size : null,
      hash: s?.content ? rootOf(s.content) : null,
      changes: [...new Set(changes)],
      counts: v.counts
    })
    if (s && v.counts) {
      if (prev && rootOfState(prev)) earlier.add(/** @type {string} */ (rootOfState(prev)))
      prev = s
    }
  }
  return out
}

/** @param {Drive} drive @returns {Promise<EntryRecord[]>} every folder and file, the bin's too */
async function everything (drive) {
  return /** @type {EntryRecord[]} */ ([...(await all(drive.space.query('folder'))).items, ...(await all(drive.space.query('file'))).items])
}

/**
 * Entries below `folder` as they stand (an entry in the bin counts as where it was).
 * @param {Drive} drive
 * @param {string} folder
 * @param {EntryRecord[]} records
 * @returns {EntryRecord[]}
 */
function below (drive, folder, records) {
  const byId = new Map(records.map((r) => [r.id, r]))
  return records.filter((r) => {
    let at = r
    for (let i = 0; i < 64; i++) {
      const p = at.parent === BIN ? /** @type {string} */ (/** @type {any} */ (at).from) : at.parent
      if (p === folder) return true
      const up = byId.get(p)
      if (!up) return false
      at = up
    }
    return false
  })
}

/**
 * @param {Drive} drive
 * @param {string} id
 * @param {{ author?: string, limit?: number, after?: string }} [opts]
 * @returns {Promise<{ items: Change[], next: string | null }>}
 */
// shortcut: reads the history of every entry of a subtree to merge them: fine for thousands, index by time if folders get huge.
export async function history (drive, id, { author, limit = 100, after } = {}) {
  const names = await namesOf(drive.space)
  /** @type {Change[]} */
  let items = []
  const { record } = /** @type {{ record: EntryRecord | null }} */ (await drive.space.get(id))
  if (id === drive.top || record?.type === 'folder') {
    const records = await everything(drive)
    const ids = [...below(drive, id, records).map((r) => r.id), ...(id === drive.top ? [] : [id])]
    for (const one of ids) items.push(...await changesOf(drive, one, names).catch(missing))
  } else {
    items = await changesOf(drive, id, names)
  }
  /** @param {Change} c */
  const key = (c) => `${c.time}:${c.id}:${c.version}`
  items.sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || b.version - a.version)
  if (author) items = items.filter((c) => c.by.identity === author)
  let from = 0
  if (after) {
    from = items.findIndex((c) => key(c) === after) + 1
    if (!from) throw new SwarmFSError('INVALID_PARAMS', 'after: not the next of a page of this list')
  }
  const page = items.slice(from, from + limit)
  return { items: page, next: from + limit < items.length ? key(page[page.length - 1]) : null }
}

/** @param {unknown} err @returns {Change[]} an entry erased meanwhile has no history */
function missing (err) {
  if (/** @type {{ code?: string }} */ (err).code !== 'NOT_FOUND') throw err
  return []
}

/**
 * The bytes of `ref` are here (held, inline, or fetched from an online holder), or `CONTENT_UNAVAILABLE`.
 * @param {Drive} drive
 * @param {string} id
 * @param {EntryRecord} record - the entry, as it stands
 * @param {State} want
 * @param {AbortSignal} [signal]
 */
async function haveBytes (drive, id, record, want, signal) {
  const ref = /** @type {ContentRef} */ (want.content)
  if (want.data?.length === ref.size) return
  const root = rootOf(ref)
  if (await localPath(drive.hg, root)) return
  await fs.promises.mkdir(drive.sfs.appStorage, { recursive: true })
  try {
    await drive._pull(id, /** @type {any} */ ({ ...record, content: ref, data: null }), path.join(drive.sfs.appStorage, root), signal)
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err).code
    if (code === 'EXISTS') return
    if (code === 'NOT_AVAILABLE') throw new SwarmFSError('CONTENT_UNAVAILABLE', `no device holding the content of ${id} (${root.slice(0, 8)}) is online`)
    throw err
  }
}

/**
 * The edit that makes `record` look like `want` (what differs only).
 * @param {Drive} drive
 * @param {EntryRecord} record
 * @param {State} want
 * @returns {Promise<{ changes: Record<string, unknown>, what: string[] }>}
 */
async function editTo (drive, record, want) {
  /** @type {Record<string, unknown>} */
  const changes = {}
  /** @type {string[]} */
  const what = []
  const file = /** @type {import('./types.js').FileRecord} */ (record)
  if (want.content && rootOf(want.content) !== rootOf(file.content)) {
    Object.assign(changes, { content: want.content, data: want.data ?? null, base: nextBase(file) })
    if (want.mtime !== undefined) changes.mtime = want.mtime
    what.push('content')
  }
  if (want.name !== record.name) {
    changes.name = want.name
    what.push('name')
  }
  if (want.parent !== record.parent) {
    // the folder it was in may be gone: the top then
    const gone = want.parent !== BIN && want.parent !== drive.top && !(await drive.space.get(want.parent)).record
    Object.assign(changes, want.parent === BIN ? { parent: BIN, from: want.from, binned: Date.now() } : { parent: gone ? drive.top : want.parent, from: '', binned: 0 })
    what.push(want.parent === BIN || record.parent === BIN ? 'bin' : 'place')
  }
  return { changes, what }
}

/**
 * @param {Drive} drive
 * @param {string} id
 * @param {number} version
 * @param {{ signal?: AbortSignal }} opts
 * @returns {Promise<import('./types.js').HgRecord>}
 */
export async function restoreVersion (drive, id, version, { signal } = {}) {
  if (signal?.aborted) throw new SwarmFSError('CANCELLED', `restore of ${id} cancelled`)
  const { record } = /** @type {{ record: import('./types.js').FileRecord | null }} */ (await drive.space.get(id))
  if (!record) throw new SwarmFSError('NOT_FOUND', `no entry ${id}`)
  if (record.type !== 'file') throw new SwarmFSError('INVALID_PARAMS', `${id} is a folder: it has no content to restore (revertFolder puts a folder back)`)
  const old = (await versionsOf(drive, id)).find((v) => v.version === version)
  if (!old?.state?.content) throw new SwarmFSError('NOT_FOUND', `${id} has no readable version ${version}`)
  const binned = record.parent === BIN
  /** @type {State} */
  const want = { ...old.state, name: record.name, parent: binned ? record.from || drive.top : record.parent, from: '' }
  if (!binned && rootOf(old.state.content) === rootOf(record.content)) return record
  await drive._need(id, want.parent)
  await haveBytes(drive, id, record, want, signal)
  const { changes } = await editTo(drive, record, want)
  if (binned) Object.assign(changes, { parent: (await drive.space.get(want.parent)).record || want.parent === drive.top ? want.parent : drive.top, from: '', binned: 0 })
  return drive.space.edit(id, changes)
}

/**
 * @param {Drive} drive
 * @param {string} folder
 * @param {number | Date} asOf
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<RevertReport>}
 */
export async function revertFolder (drive, folder, asOf, { signal } = {}) {
  const me = drive.hg.identity.publicKey
  const role = await drive.space.getRole(me)
  if (role !== 'owner' && role !== 'admin') throw new SwarmFSError('NOT_ALLOWED', 'only the owner and admins revert a folder')
  const at = +asOf
  if (!Number.isFinite(at)) throw new SwarmFSError('INVALID_PARAMS', 'asOf: a time')
  if (folder !== drive.top) {
    const { record } = await drive.space.get(folder)
    if (!record || record.type !== 'folder') throw new SwarmFSError('NOT_FOUND', `no folder ${folder}`)
  }
  const records = await everything(drive)
  const now = new Map(records.map((r) => [r.id, r]))
  /** @type {Map<string, State | null>} as of `asOf`; null: it did not exist yet */
  const then = new Map()
  /** @type {Map<string, string | null>} who made each entry's latest change */
  const last = new Map()
  for (const r of records) {
    const rows = (await versionsOf(drive, r.id).catch(() => [])).filter((v) => v.counts)
    last.set(r.id, rows.length ? rows[rows.length - 1].author : null)
    const upto = rows.filter((v) => v.stamp <= at)
    if (!rows.length) continue // no history held: not ours to touch
    then.set(r.id, upto.length ? upto[upto.length - 1].state : null)
  }
  /** @param {string} id @returns {boolean} under `folder` as of `asOf` */
  const wasBelow = (id) => {
    for (let s = then.get(id), i = 0; s && i < 64; i++) {
      const p = placeOf(s)
      if (p === folder) return true
      s = then.get(p)
    }
    return false
  }
  const nowBelow = new Set(below(drive, folder, records).map((r) => r.id))
  /** @type {RevertReport} */
  const report = { restored: [], failed: [], skipped: 0, own: 0, note: null }
  /** @type {Set<string>} */
  const unmade = new Set()
  for (const id of nowBelow) if (then.has(id) && then.get(id) === null) unmade.add(id)

  for (const [id, want] of then) {
    if (signal?.aborted) throw new SwarmFSError('CANCELLED', 'revert cancelled')
    const record = /** @type {EntryRecord} */ (now.get(id))
    if (!want || !wasBelow(id)) continue
    const { changes, what } = await editTo(drive, record, want)
    if (!what.length) { report.skipped++; continue }
    try {
      if (what.includes('content')) await haveBytes(drive, id, record, want, signal)
      await drive.space.edit(id, changes)
      report.restored.push({ id, name: want.name, what })
      if (last.get(id) === me) report.own++
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err).code
      if (code === 'CANCELLED') throw err
      report.failed.push({ id, name: want.name, code: code || 'ERROR', message: /** @type {Error} */ (err).message })
    }
  }
  for (const id of unmade) { // did not exist yet: out of the way (an entry inside one that goes is gone with it)
    const record = /** @type {EntryRecord} */ (now.get(id))
    if (record.parent !== BIN && unmade.has(record.parent)) continue
    if (record.parent === BIN) continue
    if (signal?.aborted) throw new SwarmFSError('CANCELLED', 'revert cancelled')
    try {
      await drive.remove(id)
      report.restored.push({ id, name: record.name, what: ['removed'] })
      if (last.get(id) === me) report.own++
    } catch (err) {
      report.failed.push({ id, name: record.name, code: /** @type {{ code?: string }} */ (err).code || 'ERROR', message: /** @type {Error} */ (err).message })
    }
  }
  if (report.own) report.note = `${report.own} of the changes undone were your own`
  return report
}

/**
 * @param {Drive} drive
 * @returns {Promise<number>}
 */
export async function keepDays (drive) {
  const { items } = await drive.space.query('retention').latest(1)
  return items.length ? /** @type {import('./types.js').RetentionRecord} */ (items[0]).days : KEEP_DAYS
}

/**
 * @param {Drive} drive
 * @param {number} days
 */
export async function setKeepDays (drive, days) {
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new SwarmFSError('INVALID_PARAMS', 'days: 0 to 3650')
  await drive.space.put('retention', { days })
}
