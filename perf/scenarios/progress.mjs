// A file of `size` MB fetched by a phone from a PC (the tests' filesOnPC), local DHT:
//   sfs.progress-events  `fetching` events per second of the transfer: bounded (lib/swarmfs.js
//                        PROGRESS_MS), whatever the size. flat
//   sfs.progress-fetch   the fetch itself, ms

import path from 'path'
import { context, record, now, sizes } from '../harness.mjs'
import { filesOnPC, bytes, syncEvents } from '../../test/helpers.js'

const REPEATS = 3

for (const mb of sizes([16, 64])) {
  const rates = []
  const times = []
  for (let r = 0; r < REPEATS; r++) {
    const t = context()
    try {
      const { phone, pd, byName, out } = await filesOnPC(t, { 'big.bin': bytes(mb * 1024 * 1024, r + 1) }, { fetchTimeout: 30000 })
      const events = syncEvents(phone)
      const start = now()
      await pd.fetch(byName['big.bin'].id, path.join(out, 'big.bin'))
      const ms = now() - start
      times.push(ms)
      rates.push(events.filter((e) => e.action === 'fetching').length / (ms / 1000))
    } finally {
      await t.close()
    }
  }
  record('sfs.progress-events', mb, 'events/s', rates, { flat: true })
  record('sfs.progress-fetch', mb, 'ms', times)
}
