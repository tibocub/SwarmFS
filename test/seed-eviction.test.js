import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { filesOnPC, eventually, bytes } from './helpers.js'

const KB = 1024
const files = { 'a.bin': bytes(100 * KB, 1), 'b.bin': bytes(100 * KB, 2), 'c.bin': bytes(100 * KB, 3), 'd.bin': bytes(100 * KB, 4) }
const held = (phone) => fs.readdirSync(phone.appStorage).filter((n) => /^[0-9a-f]{64}$/.test(n))

// read in the order given, so the first is the least recently read
async function readAll (phone, pd, byName, names) {
  fs.mkdirSync(phone.appStorage, { recursive: true })
  for (const n of names) {
    await pd.fetch(byName[n].id, path.join(phone.appStorage, byName[n].hash))
    phone._used.set(path.join(phone.appStorage, byName[n].hash), Date.now())
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('eviction: low before normal before critical, then the least recently read; pins untouched', { timeout: 120000 }, async (t) => {
  const { pc, phone, drive, pd, byName } = await filesOnPC(t, files, { minFree: 0 })
  await phone.seed.setCap(null, 1000 * KB)
  await pc.seed.setPriority(drive.key, byName['b.bin'].id, 'low')
  await pc.seed.setPriority(drive.key, byName['c.bin'].id, 'critical')
  t.ok(await eventually(async () => (await phone.seed.priorityOf(pd.key, byName['b.bin'].id)) === 'low' && (await phone.seed.priorityOf(pd.key, byName['c.bin'].id)) === 'critical', 20000))
  await readAll(phone, pd, byName, ['a.bin', 'b.bin', 'c.bin', 'd.bin'])
  t.is(held(phone).length, 4, 'all four fit')

  await phone.seed.setCap(null, 300 * KB)
  const left = (await Promise.all(Object.keys(files).map((n) => [n, byName[n].hash]))).filter(([, h]) => held(phone).includes(h)).map(([n]) => n).sort()
  t.alike(left, ['a.bin', 'c.bin', 'd.bin'], 'over: b, the low one, goes although a was read before it')

  await phone.seed.setCap(null, 200 * KB)
  t.alike(['a.bin', 'c.bin', 'd.bin'].filter((n) => held(phone).includes(byName[n].hash)).sort(), ['c.bin', 'd.bin'], 'then the least recently read of the normal ones (a); critical stays')

  await phone.seed.pin(pd.key, byName['d.bin'].id) // moves it to kept/
  t.ok(await eventually(() => fs.existsSync(path.join(phone.appStorage, 'kept', byName['d.bin'].hash)), 20000), 'pinned, kept')
  await phone.seed.setCap(null, 1000)
  t.alike(held(phone), [], 'nothing left to drop in the cache: the critical one went at last')
  t.ok(fs.existsSync(path.join(phone.appStorage, 'kept', byName['d.bin'].hash)), 'the pin was never touched')
})

test('eviction: a space cap is its own; the last copy is never dropped to make room, and a seeder frees it', { timeout: 120000 }, async (t) => {
  const { phone, pd, byName } = await filesOnPC(t, files, { minFree: 0 })
  await readAll(phone, pd, byName, ['a.bin', 'b.bin', 'c.bin'])
  await phone.seed.setCap(pd.key, 250 * KB)
  t.is(held(phone).length, 2, 'over the space\'s cap: the least recently read went')
  t.absent(held(phone).includes(byName['a.bin'].hash))

  // what the others hold, as the bitmaps would say: b has nobody, c has three
  const ids = (await phone.seed._files(pd.key)).map((f) => f.id)
  const tr = await phone.seed._tracker(pd.key)
  tr.setIds(ids)
  for (const dev of ['x', 'y', 'z']) tr.days.set(dev, new Uint16Array(ids.length))
  const nobody = ids.indexOf(byName['b.bin'].id)
  const many = ids.indexOf(byName['c.bin'].id)
  for (const dev of ['x', 'y', 'z']) { tr.days.get(dev)[many] = 40000; tr.connected.add(dev) }
  t.is(phone.seed.seedersOf(pd.key, byName['b.bin'].id), 0)
  t.is(phone.seed.seedersOf(pd.key, byName['c.bin'].id), 3)
  const events = []
  phone.on('seed', (e) => events.push(e))

  await phone.seed.setCap(pd.key, 150 * KB)
  t.alike(held(phone), [byName['b.bin'].hash], 'c, with seeders to spare, went; b, the last copy, stayed although over the cap')
  const out = await phone.seed._evict({ need: 100 * KB, space: pd.key })
  t.alike([out.ok, out.lastCopy], [false, true], 'no room without dropping the last copy: said so')
  t.ok(held(phone).includes(byName['b.bin'].hash), 'still there')
  t.ok(events.some((e) => e.action === 'last-copy' && e.space === pd.key), 'a last-copy event')

  tr.days.get('x')[nobody] = 40000 // someone else holds it now
  await phone.seed.setCap(pd.key, 50 * KB)
  t.alike(held(phone), [], 'with a seeder it can go')
})
