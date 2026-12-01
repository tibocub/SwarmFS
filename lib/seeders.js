// Who holds what, as this device saw it: per space, the sorted list of its files' ids and, for each other device,
// one Uint16Array of the day it was last seen holding each (0: never; days since 1970, so good until 2149),
// indexed by the file's place in the list. 2 bytes per file and device. Local only, never written to a space.

import b4a from 'b4a'

export const DAY = 864e5
export const WINDOW = 7 // days: a holder unseen for longer stops counting

/** @returns {number} */
export const today = () => Math.floor(Date.now() / DAY)

/**
 * A check of the list a bitmap was made over, so a peer whose list differs (records still arriving) is ignored.
 * @param {string[]} ids
 * @returns {number}
 */
export function checksum (ids) {
  let h = 0x811c9dc5
  for (const id of ids) {
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193)
    h = Math.imul(h ^ 0xff, 0x01000193)
  }
  return h >>> 0
}

/**
 * @param {number} n
 * @param {(i: number) => boolean} held
 * @returns {Uint8Array} bit i set: file i held
 */
export function bitsOf (n, held) {
  const bits = new Uint8Array((n + 7) >> 3)
  for (let i = 0; i < n; i++) if (held(i)) bits[i >> 3] |= 1 << (i & 7)
  return bits
}

export class Tracker {
  constructor () {
    /** @type {string[]} the space's files' ids, sorted */
    this.ids = []
    /** @type {Map<string, Uint16Array>} device -> day last seen holding, per file */
    this.days = new Map()
    /** @type {Set<string>} devices connected now */
    this.connected = new Set()
    /** @type {Set<string>} connected devices whose list matched ours since they connected: what they hold is known now */
    this.fresh = new Set()
    this.dirty = false
  }

  /**
   * The list changed: every device's days follow their files to the new places.
   * @param {string[]} ids - sorted
   */
  setIds (ids) {
    const old = this.ids
    if (old.length === ids.length && old.every((id, i) => id === ids[i])) return
    for (const [device, days] of this.days) {
      const next = new Uint16Array(ids.length)
      for (let i = 0, j = 0; i < old.length && j < ids.length;) {
        if (old[i] === ids[j]) next[j++] = days[i++]
        else if (old[i] < ids[j]) i++
        else j++
      }
      this.days.set(device, next)
    }
    this.ids = ids
    this.dirty = true
  }

  /**
   * A device's bitmap: it holds exactly these now.
   * @param {string} device
   * @param {number} count
   * @param {number} check
   * @param {Uint8Array} bits
   * @param {number} [day]
   * @returns {boolean} false: made over another list than ours (ignored)
   */
  receive (device, count, check, bits, day = today()) {
    if (count !== this.ids.length || check !== checksum(this.ids) || bits.length < (count + 7) >> 3) return false
    let days = this.days.get(device)
    if (!days) this.days.set(device, days = new Uint16Array(count))
    for (let i = 0; i < count; i++) days[i] = bits[i >> 3] & (1 << (i & 7)) ? day : 0
    this.fresh.add(device)
    this.dirty = true
    return true
  }

  /**
   * @param {string} device
   * @param {number} [day]
   */
  gone (device, day = today()) {
    this.connected.delete(device)
    const days = this.days.get(device)
    if (days && this.fresh.delete(device)) { // what it held when it left, held that day
      for (let i = 0; i < days.length; i++) if (days[i]) days[i] = day
      this.dirty = true
    }
  }

  /**
   * @param {string} id
   * @returns {number} the file's place in the list, -1 if none
   */
  indexOf (id) {
    let lo = 0
    let hi = this.ids.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (this.ids[mid] === id) return mid
      if (this.ids[mid] < id) lo = mid + 1
      else hi = mid - 1
    }
    return -1
  }

  /**
   * Other devices seen holding file `i` in the last 7 days, or connected and holding it as last said. Never this one.
   * @param {number} i
   * @param {number} [day]
   * @returns {number}
   */
  seeders (i, day = today()) {
    let n = 0
    for (const [device, days] of this.days) {
      const d = days[i]
      if (d && (this.connected.has(device) || day - d <= WINDOW)) n++
    }
    return n
  }

  /** @returns {boolean} some device has been heard of */
  get known () { return this.days.size > 0 }

  /** @returns {string} */
  toJSON () {
    /** @type {Record<string, string>} */
    const days = {}
    for (const [device, a] of this.days) days[device] = b4a.toString(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), 'base64')
    return JSON.stringify({ ids: this.ids, days })
  }

  /**
   * @param {string} json
   * @returns {Tracker}
   */
  static from (json) {
    const t = new Tracker()
    const { ids, days } = JSON.parse(json)
    t.ids = ids
    for (const [device, text] of Object.entries(/** @type {Record<string, string>} */ (days))) {
      const raw = b4a.from(text, 'base64')
      const a = new Uint16Array(ids.length)
      new Uint8Array(a.buffer).set(raw.subarray(0, a.byteLength))
      t.days.set(device, a)
    }
    return t
  }
}

// The wire: byte 0 the kind (0 a bitmap, 1 a request for one), a length-prefixed space key, then for a bitmap the
// count and the check (4 bytes each, big-endian) and the bits.
export const BITMAP = 0
export const REQUEST = 1

/**
 * @param {number} kind
 * @param {string} space
 * @param {{ count: number, check: number, bits: Uint8Array }} [map]
 * @returns {Uint8Array}
 */
export function encode (kind, space, map) {
  const key = b4a.from(space)
  const head = 2 + key.length
  const out = b4a.alloc(head + (map ? 8 + map.bits.length : 0))
  out[0] = kind
  out[1] = key.length
  out.set(key, 2)
  if (map) {
    const view = new DataView(out.buffer, out.byteOffset)
    view.setUint32(head, map.count)
    view.setUint32(head + 4, map.check)
    out.set(map.bits, head + 8)
  }
  return out
}

/**
 * @param {Uint8Array} buf
 * @returns {{ kind: number, space: string, map?: { count: number, check: number, bits: Uint8Array } } | null} null: not ours
 */
export function decode (buf) {
  if (buf.length < 2 || buf[1] + 2 > buf.length) return null
  const head = 2 + buf[1]
  const space = b4a.toString(buf.subarray(2, head))
  if (buf[0] === REQUEST) return { kind: REQUEST, space }
  if (buf[0] !== BITMAP || buf.length < head + 8) return null
  const view = new DataView(buf.buffer, buf.byteOffset)
  return { kind: BITMAP, space, map: { count: view.getUint32(head), check: view.getUint32(head + 4), bits: buf.subarray(head + 8) } }
}
