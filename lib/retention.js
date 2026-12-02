// Old versions' content, kept by the devices of owners and admins so that a restore (Drive#restore, #revertFolder)
// finds bytes. Each round of the seed policy (seed.js `_round`) pins the versions newer than the space's
// `keepVersions` into `app-storage/kept/`, outside the caps, up to a quota per space, the oldest dropped first.
// The seed policy of 011 is untouched: these are not "wanted" by other devices, only held here.

import fs from 'fs'
import path from 'path'
import { rootOf } from './types.js'
import { all, mine, spaceOf, localPath, recordHeld } from './holdings.js'
import { siteOf } from './members.js'
import { keepDays } from './history.js'
import { DAY } from './seeders.js'

/**
 * @typedef {import('./swarmfs.js').SwarmFS} SwarmFS
 * @typedef {import('./types.js').RetainedRecord} RetainedRecord
 * @typedef {import('./types.js').FileRecord} FileRecord
 */

export const QUOTA = 1024 ** 3 // bytes of old versions kept per space

/**
 * @param {SwarmFS} sfs
 * @param {() => boolean} [stopped] - the round is over (closing)
 * @returns {Promise<void>}
 */
// shortcut: reads the history of every file edited inside the window each round; fine for thousands of files, keep a cursor on the space's changes if it gets slow.
export async function sweepVersions (sfs, stopped = () => false) {
  const me = sfs.hg.identity.publicKey
  const kept = path.join(sfs.appStorage, 'kept')
  for (const { key } of sfs.spaces()) {
    if (stopped()) return
    const space = spaceOf(sfs.hg, key)
    if (!space || space.parent || !space.private) continue // a files space: private, not a sub-space
    const role = await space.getRole(me).catch(() => null)
    if (role !== 'owner' && role !== 'admin') continue
    if ((await siteOf(space)).site) continue
    const drive = sfs.space(key)
    const days = await keepDays(drive).catch(() => 0)
    const have = /** @type {RetainedRecord[]} */ ((await all(mine(sfs.hg, 'retained').where({ space: key }))).items)
    const cutoff = Date.now() - days * DAY
    /** @type {Array<{ root: string, size: number, stamp: number, id: string, ref: FileRecord['content'] }>} */
    const wanted = []
    const current = new Set()
    for (const r of /** @type {FileRecord[]} */ ((await all(space.query('file'))).items)) {
      current.add(rootOf(r.content))
      if (days === 0 || Math.max(r.stamp, typeof r.edited === 'number' ? r.edited : 0) < cutoff) continue
      const rows = await space.recordHistory(r.id).catch(() => [])
      for (const row of rows) {
        const v = /** @type {Record<string, any>} */ (row.values)
        if (row.counts === false || row.stamp < cutoff || !v.content || rootOf(v.content) === rootOf(r.content)) continue
        wanted.push({ root: rootOf(v.content), size: v.content.size, stamp: row.stamp, id: r.id, ref: v.content })
      }
    }
    wanted.sort((a, b) => b.stamp - a.stamp)
    /** @type {Map<string, (typeof wanted)[number]>} */
    const keep = new Map()
    let total = 0
    for (const w of wanted) {
      if (keep.has(w.root)) continue
      if (total + w.size > QUOTA) break // the older ones are dropped, the newer kept
      total += w.size
      keep.set(w.root, w)
    }
    for (const h of have) { // no longer wanted: gone, unless it is some file's content now
      if (keep.has(h.root)) continue
      await sfs.hg.personal.del(h.id)
      const others = /** @type {RetainedRecord[]} */ ((await all(mine(sfs.hg, 'retained').where({ root: h.root }))).items)
      if (current.has(h.root) || others.some((o) => o.id !== h.id)) continue
      const file = path.join(kept, h.root)
      for (const held of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(sfs.hg, 'held').where({ root: h.root }))).items)) if (held.path === file) await sfs.hg.personal.del(held.id)
      await fs.promises.rm(file, { force: true }).catch(() => {})
    }
    const had = new Set(have.map((h) => h.root))
    for (const [root, w] of keep) {
      if (stopped()) return
      if (had.has(root)) continue
      try {
        const file = path.join(kept, root)
        const here = await localPath(sfs.hg, root)
        if (here !== file) {
          await fs.promises.mkdir(kept, { recursive: true })
          await fs.promises.rm(file, { force: true })
          // a copy held for another purpose may be evicted or edited away: this one is ours
          if (here) await fs.promises.copyFile(here, file)
          else await drive._pull(w.id, /** @type {any} */ ({ ...(await space.get(w.id)).record, content: w.ref, data: null }), file)
          if (here) await recordHeld(sfs.hg, { root, path: file, size: w.size, space: key, entry: w.id })
        }
        await sfs.hg.personal.put('retained', { space: key, root, size: w.size })
      } catch {
        // no holder online: the next round
      }
    }
  }
}
