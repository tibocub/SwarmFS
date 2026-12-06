// Holding only the rarest groups of a big file (spec 011, phase 2): in mode `rare`, a file from `partialMin` bytes up
// is not fetched whole. Its groups are taken in blocks, the ones fewest peers hold first, into `rare/<root>` with
// swarmwire's part file beside it, and served from there as swarmwire serves a download in progress. Not a seeder
// of the file: the bitmaps and `seeders` count whole files only.

import fs from 'fs'
import path from 'path'
import { rootOf } from './types.js'

export const PARTIAL_MIN = 256 * 1024 * 1024
const GROUP = 16384 // swarmwire's group (its default groupLog)
const BLOCK = 4096 // groups taken at once at most: 64 MiB
const AHEAD = 128 // groups (2 MiB) asked for past a read
const LOOK_MS = 5000 // how long to wait for the peers to say what they hold

/**
 * @typedef {object} Partial
 * @property {string} space
 * @property {string} id the entry
 * @property {number} size
 * @property {Set<number>} blocks the blocks taken
 * @property {import('swarmwire-lib').Download} dl
 */

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class Partials {
  /** @param {import('./seed.js').Seed} seed */
  constructor (seed) {
    this.seed = seed
    /** @type {Map<string, Partial>} root -> what is held of it */
    this.held = new Map()
  }

  get file () { return path.join(this.seed.sfs.hg.dir, 'seed', 'partial.json') }

  /** @param {string} root */
  target (root) { return path.join(this.seed.sfs.appStorage, 'rare', root) }

  /** @param {Partial} p */
  bytes (p) { return Math.min(p.size, p.dl.have * GROUP) }

  async save () {
    /** @type {Record<string, { space: string, id: string, size: number, blocks: number[] }>} */
    const out = {}
    for (const [root, p] of this.held) out[root] = { space: p.space, id: p.id, size: p.size, blocks: [...p.blocks] }
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
    await fs.promises.writeFile(this.file, JSON.stringify(out))
  }

  // After a restart: what is on disk is served again, nothing is fetched.
  async load () {
    /** @type {Record<string, { space: string, id: string, size: number, blocks: number[] }>} */
    let saved = {}
    try { saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8')) } catch { return }
    for (const [root, r] of Object.entries(saved)) {
      if (!fs.existsSync(this.target(root))) continue
      this.held.set(root, { space: r.space, id: r.id, size: r.size, blocks: new Set(r.blocks), dl: this.seed.sfs._partialDownload(root, r.size, this.target(root), r.space, []) })
    }
  }

  /**
   * Takes the rarest blocks of a big file, while the caps allow.
   * @param {string} space
   * @param {import('./types.js').FileRecord} f
   * @param {import('./seed.js').Level} level
   * @param {number} seeders whole copies seen
   * @param {() => boolean} stop
   * @returns {Promise<'ok' | 'failed' | 'full'>} full: the budget is spent
   */
  async fill (space, f, level, seeders, stop) {
    const seed = this.seed
    const root = rootOf(f.content)
    const size = f.content.size
    let p = this.held.get(root)
    if (!p) {
      const dl = seed.sfs._partialDownload(root, size, this.target(root), space, [])
      p = { space, id: f.id, size, blocks: new Set(), dl }
      this.held.set(root, p)
      await fs.promises.mkdir(path.dirname(this.target(root)), { recursive: true })
    }
    const dl = p.dl
    await dl.ready()
    // the peers say what they hold once asked; a file nobody answers for stays due
    for (let waited = 0; waited < LOOK_MS && !holders(dl, 0) && !holders(dl, dl.total - 1); waited += 250) await sleep(250)
    const wanted = seed.wanted(space, level)
    const block = Math.min(BLOCK, Math.ceil(dl.total / 4)) // a file is in four blocks at least
    const blocks = []
    for (let b = 0; b * block < dl.total; b++) {
      if (p.blocks.has(b)) continue
      let least = Infinity
      for (let i = b * block; i < Math.min(dl.total, (b + 1) * block); i += Math.max(1, block >> 8)) least = Math.min(least, dl.holders(i)) // sampled
      if (least > 0 && least < wanted) blocks.push({ b, least, r: Math.random() }) // 0: nobody can give it now
    }
    blocks.sort((x, y) => x.least - y.least || x.r - y.r)
    for (const { b } of blocks) {
      if (stop()) return 'ok'
      const start = b * block
      const end = Math.min(dl.total, start + block)
      const need = Math.min(size, end * GROUP) - start * GROUP
      const room = await seed._evict({ need, space, incoming: { level, seeders }, keep: root })
      if (!room.ok) return 'full'
      seed._fly(space, need, 1)
      try {
        await withStall(dl, dl.fetchGroups([[start, end]]), seed.sfs.fetchTimeout)
        p.blocks.add(b)
        await this.save()
      } catch {
        return 'failed'
      } finally {
        seed._fly(space, need, -1)
      }
      seed._changed()
    }
    return 'ok'
  }

  /**
   * A reader of a file this device does not hold, for someone who only looks at it (a player): what it reads is fetched, kept and
   * served like the rest of a partial, and nothing else is fetched. The part is the seed's to evict when room is needed.
   * @param {string} space
   * @param {string} id the entry
   * @param {string} root
   * @param {number} size
   * @returns {Promise<{ size: number, read: (offset: number, length: number, opts?: { signal?: AbortSignal }) => Promise<Uint8Array> }>}
   */
  async stream (space, id, root, size) {
    let p = this.held.get(root)
    if (!p) {
      await fs.promises.mkdir(path.dirname(this.target(root)), { recursive: true })
      const dl = this.seed.sfs._partialDownload(root, size, this.target(root), space, [])
      p = { space, id, size, blocks: new Set(), dl }
      this.held.set(root, p)
      await this.save()
    }
    const dl = p.dl
    return {
      size,
      read: async (offset, length, opts) => {
        const full = this.held.get(root) !== p && this.seed.sfs._readers.get(root) // a full fetch of the file took its place: read from it
        if (full) return full.read(offset, length, opts)
        const bytes = await dl.read(offset, length, opts)
        // the player will want what comes next: asked for without waiting, a failed look-ahead is not the read's failure
        const next = Math.floor((offset + bytes.length) / GROUP)
        if (next < dl.total) dl.fetchGroups([[next, Math.min(dl.total, next + AHEAD)]]).catch(() => {})
        return bytes
      }
    }
  }

  /**
   * Lets go of what is held of a file: the groups, the part file.
   * @param {string} root
   */
  async drop (root) {
    const p = this.held.get(root)
    if (!p) return
    this.held.delete(root)
    await p.dl.stop().catch(() => {})
    this.seed.sfs._partialDone(root, p.space)
    await fs.promises.rm(this.target(root), { force: true })
    await fs.promises.rm(this.target(root) + '.swarmwire-part', { force: true })
    await this.save().catch(() => {})
  }
}

/**
 * @param {import('swarmwire-lib').Download} dl
 * @param {number} i
 */
function holders (dl, i) { return i >= 0 && dl.holders(i) > 0 }

// A block that makes no progress for `ms` is given up (a stalled download never fails by itself).
/**
 * @param {import('swarmwire-lib').Download} dl
 * @param {Promise<void>} done
 * @param {number} ms
 */
function withStall (dl, done, ms) {
  return new Promise((resolve, reject) => {
    /** @type {ReturnType<typeof setTimeout>} */
    let timer
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { cleanup(); reject(new Error('stalled')) }, ms) }
    const cleanup = () => { clearTimeout(timer); dl.off('progress', arm) }
    dl.on('progress', arm)
    arm()
    done.then(() => { cleanup(); resolve(undefined) }, (err) => { cleanup(); reject(err) })
  })
}
