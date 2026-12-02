import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { filesOnPC, eventually, bytes } from './helpers.js'

const KB = 1024
const files = { 'a.bin': bytes(30 * KB, 1), 'b.bin': bytes(30 * KB, 2), 'c.bin': bytes(30 * KB, 3), 'd.bin': bytes(30 * KB, 4) }
const fetched = (phone, dir = 'rare') => {
  const d = path.join(phone.appStorage, dir)
  return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => /^[0-9a-f]{64}$/.test(n)) : []
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('browse fetches nothing unasked; rare fetches the rare files and stops at the cap, the most important first', { timeout: 120000 }, async (t) => {
  const { pc, phone, drive, pd, byName } = await filesOnPC(t, files, { minFree: 0 })
  await sleep(2500)
  t.alike([fetched(phone), fetched(phone, 'mirror')], [[], []], 'browse: nothing unasked')

  await pc.seed.setPriority(drive.key, byName['c.bin'].id, 'critical')
  t.ok(await eventually(async () => (await phone.seed.priorityOf(pd.key, byName['c.bin'].id)) === 'critical', 40000))
  await phone.seed.setCap(pd.key, 70 * KB) // two files
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => fetched(phone).length === 2, 30000), 'rare: two files, to the cap')
  t.ok(fetched(phone).includes(byName['c.bin'].hash), 'the critical one among them')
  await sleep(3000)
  t.is(fetched(phone).length, 2, 'and no more')
  t.ok((await pd.get(byName['c.bin'].id)).holders.some((h) => h.path), 'held here now')
  t.is((await pd.get(byName['c.bin'].id)).seeders, 1, 'still the PC alone')
})

test('rare: files with enough seeders are left; pause stops rare only, resume runs at once; mirror holds all', { timeout: 120000 }, async (t) => {
  const { phone, pd, byName } = await filesOnPC(t, files, { minFree: 0 })
  await phone.seed.setCap(null, 10000 * KB)
  const ids = (await phone.seed._files(pd.key)).map((f) => f.id)
  const tr = await phone.seed._tracker(pd.key)
  tr.setIds(ids)
  const a = ids.indexOf(byName['a.bin'].id)
  for (const dev of ['x', 'y', 'z']) { tr.days.set(dev, new Uint16Array(ids.length)); tr.days.get(dev)[a] = 60000; tr.connected.add(dev) }
  phone.seed.pause(true)
  await phone.seed.setMode(pd.key, 'rare')
  await sleep(3000)
  t.alike(fetched(phone), [], 'paused: nothing')
  phone.seed.pause(false)
  t.ok(await eventually(() => fetched(phone).length === 3, 30000), 'resumed: the three with fewer than 3 seeders')
  t.absent(fetched(phone).includes(byName['a.bin'].hash), 'a has three: not fetched')

  phone.seed.pause(true)
  await phone.seed.setMode(pd.key, 'mirror')
  t.ok(await eventually(() => fetched(phone, 'mirror').length + fetched(phone).length === 4, 30000), 'mirror: everything, paused or not')
})

test('a space marking everything critical cannot pass its cap', { timeout: 120000 }, async (t) => {
  const { pc, phone, drive, pd } = await filesOnPC(t, files, { minFree: 0 })
  await pc.seed.setPriority(drive.key, drive.key, 'critical')
  await phone.seed.setCap(pd.key, 70 * KB)
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => fetched(phone).length === 2, 30000))
  await sleep(3000)
  const used = fetched(phone).reduce((n, f) => n + fs.statSync(path.join(phone.appStorage, 'rare', f)).size, 0)
  t.ok(used <= 70 * KB, 'held ' + used + ' bytes of 71680')
})

test('rare: a space that wants one seeder leaves files the PC alone holds', { timeout: 120000 }, async (t) => {
  const { phone, pd, byName } = await filesOnPC(t, files, { minFree: 0 })
  await phone.seed.setCap(null, 10000 * KB)
  await phone.seed.setWanted(pd.key, 1)
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => phone.seed.seedersOf(pd.key, byName['a.bin'].id) === 1, 40000), 'the PC is seen holding')
  await sleep(3000)
  t.alike(fetched(phone), [], 'one seeder is enough: nothing fetched')
  await phone.seed.setWanted(pd.key, 2)
  t.ok(await eventually(() => fetched(phone).length === 4, 30000), 'two wanted: all four are rare now')
})

test('rare fetches several files at once and still stops at the cap', { timeout: 120000 }, async (t) => {
  const many = {}
  for (let i = 0; i < 8; i++) many[`f${i}.bin`] = bytes(30 * KB, 10 + i)
  const { phone, pd } = await filesOnPC(t, many, { minFree: 0 })
  await phone.seed.setCap(pd.key, 130 * KB) // four files
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => fetched(phone).length >= 4, 40000))
  await sleep(3000)
  t.is(fetched(phone).length, 4, 'in-flight files counted: not five or six')
})

test('the device cap is shared with what this device holds for its circles', { timeout: 120000 }, async (t) => {
  const { phone, pd } = await filesOnPC(t, { 'a.bin': bytes(30 * KB, 1), 'b.bin': bytes(30 * KB, 2) }, { minFree: 0 })
  await phone.seed.setCap(null, 100 * KB)
  phone.hg.holding = () => ({ on: true, bytes: 100 * KB, used: 80 * KB }) // circle copies, as hypergraph says
  await phone.seed.setMode(pd.key, 'rare')
  await sleep(4000)
  t.alike(fetched(phone), [], '20 KB left of the budget: not even one 30 KB file')
  phone.hg.holding = () => ({ on: true, bytes: 100 * KB, used: 35 * KB })
  await phone.seed.setCap(null, 101 * KB) // a change wakes the loop
  t.ok(await eventually(() => fetched(phone).length === 2, 40000), '65 KB left: both')
})
