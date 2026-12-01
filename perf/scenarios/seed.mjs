// The seed policy (spec 011), what a helper pays to know who holds what:
//   sfs.seed-tracker-bytes   memory per file of the rarity state, 5 devices (`size` files in 10 spaces); the model
//                            said about 320 bytes per file with plain Maps, the real arrays: flat
//   sfs.seed-tracker-bytes50 the same with 50 devices
//   sfs.seed-receive-ms      a bitmap taken in over a list of `size` files (list remapped, 5 devices)
//   sfs.seed-rank-ms         the seeders of every file of `size`, 50 devices: a rare-fetching round's rank step
//   sfs.seed-bitmap-bytes    bytes a connect (or a change) sends, per file, over a real space of `size` files: flat
//   sfs.seed-bitmap-ms       making that bitmap from the space's records
//   sfs.seed-newcomer        a second phone and a first one both take a file from the PC (rare mode), ms

import path from 'path'
import b4a from 'b4a'
import { context, record, now, sizes, mem, eventually } from '../harness.mjs'
import { filesOnPC, bytes, device, syncEvents } from '../../test/helpers.js'
import { Tracker, bitsOf, checksum, encode, BITMAP } from '../../lib/seeders.js'
import { contentRef } from '../../lib/types.js'

const REPEATS = 3
const rnd = (n) => Array.from({ length: n }, () => Math.random().toString(36).slice(2, 10)).join('').slice(0, n)
const ids = (n) => Array.from({ length: n }, () => rnd(52)).sort()

for (const m of sizes([10000, 100000])) {
  for (const devices of [5, 50]) {
    const all = ids(m)
    const before = mem().heap
    const trackers = []
    for (let s = 0; s < 10; s++) {
      const tr = new Tracker()
      tr.setIds(all.slice(s * (m / 10), (s + 1) * (m / 10)))
      for (let d = 0; d < devices; d++) {
        const bits = bitsOf(tr.ids.length, (i) => (i + d) % 3 !== 0)
        tr.receive('device-' + d, tr.ids.length, checksum(tr.ids), bits)
      }
      trackers.push(tr)
    }
    const used = mem().heap - before
    record(devices === 5 ? 'sfs.seed-tracker-bytes' : 'sfs.seed-tracker-bytes50', m, 'bytes/file', used / m, { flat: true })
    if (devices === 5) {
      const tr = trackers[0]
      const times = []
      for (let r = 0; r < REPEATS; r++) {
        const next = [...tr.ids]
        next.splice(Math.floor(next.length / 2), 0, rnd(52)) // one file arrived: the list and every device's days follow
        next.sort()
        const start = now()
        tr.setIds(next)
        tr.receive('device-0', next.length, checksum(next), bitsOf(next.length, () => true))
        times.push(now() - start)
      }
      record('sfs.seed-receive-ms', m / 10, 'ms', times)
    } else {
      const tr = trackers[0]
      const times = []
      for (let r = 0; r < REPEATS; r++) {
        const start = now()
        let n = 0
        for (let i = 0; i < tr.ids.length; i++) n += tr.seeders(i)
        times.push(now() - start)
        if (n < 0) throw new Error('unreachable')
      }
      record('sfs.seed-rank-ms', m / 10, 'ms', times)
    }
    trackers.length = 0
  }
}

for (const n of sizes([200, 2000])) {
  const t = context()
  try {
    const { phone, pd } = await filesOnPC(t, { 'seed.bin': bytes(1000, 1) })
    const space = phone.hg.space(pd.key)
    for (let i = 0; i < n; i++) await space.put('file', { name: `f${i}`, parent: pd.key, mtime: 1, content: contentRef(b4a.toString(bytes(32, i + 1), 'hex'), 1000 + i) })
    const times = []
    let size = 0
    for (let r = 0; r < REPEATS; r++) {
      phone.seed._fileCache.clear()
      const start = now()
      const map = await phone.seed._bitmap(pd.key)
      times.push(now() - start)
      size = encode(BITMAP, pd.key, map).length
    }
    record('sfs.seed-bitmap-ms', n, 'ms', times)
    record('sfs.seed-bitmap-bytes', n, 'bytes/file', size / n, { flat: true })
  } finally {
    await t.close()
  }
}

{
  const times = []
  for (let r = 0; r < REPEATS; r++) {
    const t = context()
    try {
      const { pc, phone, pd, byName } = await filesOnPC(t, { 'big.bin': bytes(512 * 1024, r + 1) }, { minFree: 0 })
      const { code, added } = await pc.addDevice()
      const second = await device(t, 'phone2', { joinCode: code, minFree: 0 })
      await added
      const sd = await eventually(() => second.spaces().find((s) => s.key === pd.key) && second.space(pd.key), 30000)
      syncEvents(second)
      const held = (sfs, key) => eventually(async () => (await sfs.space(key).get(byName['big.bin'].id)).holders.some((h) => h.path), 60000, 20)
      const start = now()
      for (const sfs of [phone, second]) {
        await sfs.seed.setCap(null, 64 * 1024 * 1024)
        await sfs.seed.setMode(pd.key, 'rare')
      }
      if (!(await held(phone, pd.key)) || !(await held(second, sd.key))) throw new Error('a phone never took the file')
      times.push(now() - start)
    } finally {
      await t.close()
    }
  }
  record('sfs.seed-newcomer', 1, 'ms', times)
}
