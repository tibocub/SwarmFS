// Downloads that are not flushed to disk one by one (flushing a file costs 100 ms on a hard disk), and the check that
// makes that safe: each one's root is journaled first, and after a crash those files are hashed again before anything
// trusts them. A rescan trusts a held file by its size and time, and would record a file a power cut damaged as the
// person's edit of it.

import fs from 'fs'
import path from 'path'
import { all, mine, stat, hash } from './holdings.js'

/**
 * @typedef {import('./types.js').Hypergraph} Hypergraph
 * @typedef {import('./types.js').HeldRecord} HeldRecord
 */

/** An append-only list of roots, one flush for the roots added while the one before was being flushed. */
export class Journal {
  /** @param {string} file */
  constructor (file) {
    this.file = file
    /** @type {{ roots: string[], done: Promise<void> | null } | null} */
    this._batch = null
    /** @type {Promise<void>} */
    this._last = Promise.resolve()
    /** @type {import('fs').promises.FileHandle | null} */
    this._handle = null
    /** @type {Map<string, Promise<void>>} root -> its flush, kept: a root listed once is listed (the journal starts over only at the next open) */
    this._listed = new Map()
  }

  /**
   * Resolves when `root` is on disk in the journal: the download it is for may be renamed into place.
   * @param {string} root
   * @returns {Promise<void>}
   */
  add (root) {
    const listed = this._listed.get(root)
    if (listed) return listed // asked for ahead (`prepare`): the flush is done or under way
    const batch = this._batch ??= { roots: [], done: null }
    batch.roots.push(root)
    batch.done ??= this._last.then(() => this._write(batch))
    this._last = batch.done.catch(() => {})
    const done = batch.done
    this._listed.set(root, done)
    done.catch(() => this._listed.delete(root)) // a failed flush lists nothing
    return done
  }

  /** @param {{ roots: string[] }} batch */
  async _write (batch) {
    this._batch = null // adds from now on belong to the next batch
    this._handle ??= await fs.promises.open(this.file, 'a')
    await this._handle.write(Buffer.from(batch.roots.join('\n') + '\n'))
    await this._handle.sync()
  }

  /** @returns {Promise<Set<string>>} the roots listed (a torn last line is not one) */
  async roots () {
    const text = await fs.promises.readFile(this.file, 'utf8').catch(() => '')
    return new Set(text.split('\n').filter((line) => /^[0-9a-f]{64}$/.test(line)))
  }

  /** Forget everything listed: what it listed has been checked. */
  async clear () {
    await this.close()
    this._listed.clear()
    await fs.promises.rm(this.file, { force: true })
  }

  async close () {
    await this._last
    const handle = this._handle
    this._handle = null
    await handle?.close()
  }
}

/**
 * Hash again the files the journal names that are still as they were fetched, and take away the ones that are not what
 * was fetched: a file the crash left damaged (zeros, a short write) is not the person's edit, and is renamed aside
 * (`<name>.damaged`, never deleted: it may be more than a fetched copy) with its held record taken away, so the entry
 * is fetched again when asked. A file changed since (a later modified time) is an edit: left
 * to the rescan.
 *
 * @param {Hypergraph} hg
 * @param {Journal} journal
 * @returns {Promise<Array<{ path: string, space: string, entry: string }>>} the files put aside
 */
export async function recover (hg, journal) {
  const roots = await journal.roots()
  if (roots.size === 0) return []

  const damaged = []
  const held = /** @type {HeldRecord[]} */ ((await all(mine(hg, 'held'))).items).filter((h) => h.root !== '' && roots.has(h.root))
  for (const h of held) {
    const st = await stat(h.path)
    if (!st || !st.file) continue // gone: the rescan stops holding it
    if (st.mtime > h.mtime) continue // edited since it was fetched: theirs
    if ((await hash(h.path)).root === h.root) continue
    await fs.promises.rename(h.path, h.path + '.damaged').catch(() => {})
    await hg.personal.del(h.id)
    damaged.push({ path: path.resolve(h.path), space: h.space, entry: h.entry })
  }

  await journal.clear()
  return damaged
}
