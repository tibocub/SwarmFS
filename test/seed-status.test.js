import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { filesOnPC, eventually, bytes, aliceSite, person } from './helpers.js'

const KB = 1024
const files = { 'a.bin': bytes(30 * KB, 1), 'b.bin': bytes(30 * KB, 2), 'c.bin': bytes(30 * KB, 3) }

test('status: mode, cap, used by kind, health and at-risk, queue, per file; events', { timeout: 120000 }, async (t) => {
  const { pc, phone, drive, pd, byName } = await filesOnPC(t, files, { minFree: 0 })
  const events = []
  phone.on('seed', (e) => events.push(e))
  let st = (await phone.seed.status()).spaces.find((s) => s.key === pd.key)
  t.alike([st.kind, st.mode, st.cap, st.health, st.used.total], ['files', 'browse', null, null, 0], 'browse: nothing known, nothing used')

  await phone.seed.pin(pd.key, byName['a.bin'].id)
  await phone.seed.setCap(pd.key, 40 * KB)
  await phone.seed.setMode(pd.key, 'rare')
  await pc.seed.setPriority(drive.key, byName['b.bin'].id, 'critical')
  t.ok(await eventually(async () => {
    st = (await phone.seed.status({ files: true })).spaces.find((s) => s.key === pd.key)
    return st.used.pinned === 30 * KB && st.used.helping === 30 * KB
  }, 40000), 'pinned and helping bytes told apart (one rare file fits under 40 KB beside the pin)')
  t.is(st.cap, 40 * KB)
  t.is(st.mode, 'rare')
  t.ok(st.health !== null && st.health < 0.5, 'one seeder of three wanted: at risk')
  t.is(st.atRiskCount, 3, 'every file has 0 or 1 seeders')
  t.ok(st.atRisk.every((f) => f.seeders === 1))
  const fa = st.files.find((f) => f.name === 'a.bin')
  t.alike([fa.pinned, fa.held, fa.seeders, fa.priority], [true, true, 1, 'normal'], 'per file')
  t.is(st.files.find((f) => f.name === 'b.bin').priority, 'critical')
  t.ok(st.files.some((f) => !f.held), 'one is not held')
  t.ok(events.some((e) => e.action === 'changed'), 'a seed event')
  const device = await phone.seed.status()
  t.alike([device.cap, device.paused, device.used.total >= 60 * KB], [null, false, true])

  const n = events.length
  for (let i = 0; i < 20; i++) await phone.seed.setMode(pd.key, i % 2 ? 'rare' : 'mirror')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.ok(events.length - n <= 8, 'a burst of 20 changes: ' + (events.length - n) + ' events, bounded in rate')
})

test('status: a site is listed as a site, its cache counted', { timeout: 120000 }, async (t) => {
  const { site } = await aliceSite(t, { 'site/index.html': 'hi', 'site/a.bin': bytes(100 * KB, 1) })
  const dave = await person(t, 'dave')
  const ds = await dave.visit(await site.invite({ role: 'reader' }))
  await ds.read('a.bin')
  const st = (await dave.seed.status()).spaces.find((s) => s.key === ds.key)
  t.alike([st.kind, st.used.cache], ['site', 100 * KB])
  t.ok(fs.existsSync(path.join(dave.appStorage)))
})
