import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { filesOnPC, eventually, bytes, device } from './helpers.js'

const KB = 1024
const GROUP = 16 * KB
const big = bytes(192 * KB, 7) // 12 groups: four blocks of 3 groups (a file is in four blocks at least)

test('rare: a big file is held in part, the rarest blocks, to the cap; the groups are served again after a restart', { timeout: 120000 }, async (t) => {
  const { phone, pd, byName } = await filesOnPC(t, { 'big.bin': big, 'small.bin': bytes(8 * KB, 1) }, { minFree: 0, partialMin: 100 * KB })
  const root = byName['big.bin'].hash
  await phone.seed.setCap(pd.key, 110 * KB) // the 8 KB file whole and two blocks of 48 KiB, not three
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => phone.seed.partials.held.get(root)?.blocks.size === 2, 60000), 'two blocks')
  const p = phone.seed.partials.held.get(root)
  t.is(p.dl.have, 6, 'six groups, not the whole file')
  t.absent(fs.existsSync(path.join(phone.appStorage, 'rare', root + '.nope')))
  t.ok(fs.existsSync(path.join(phone.appStorage, 'rare', root + '.swarmwire-part')), 'swarmwire\'s part file beside it')
  const status = await phone.seed.status()
  const used = status.spaces.find((s) => s.key === pd.key).used
  t.ok(used.helping >= 6 * GROUP && used.helping <= 110 * KB, 'counted as helping: ' + used.helping)
  t.is((await pd.get(byName['big.bin'].id)).holders.filter((h) => h.path).length, 0, 'not a whole copy: no held record')

  const dir = phone.dir
  const blocks = [...p.blocks].sort()
  await phone.close()
  const again = await device(t, 'phone', { dir, minFree: 0, partialMin: 100 * KB })
  const back = again.seed.partials.held.get(root)
  t.ok(back, 'reopened')
  await back.dl.ready()
  t.is(back.dl.have, 6, 'what is on disk is held again')
  t.alike([...back.blocks].sort(), blocks)
})

test('a whole fetch of a file held in part takes over; a lower cap drops the part', { timeout: 120000 }, async (t) => {
  const { phone, pd, byName, out } = await filesOnPC(t, { 'big.bin': big }, { minFree: 0, partialMin: 100 * KB })
  const root = byName['big.bin'].hash
  await phone.seed.setCap(pd.key, 100 * KB)
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => phone.seed.partials.held.get(root)?.blocks.size >= 1, 60000))
  await phone.seed.setCap(pd.key, 20 * KB)
  t.ok(await eventually(() => !phone.seed.partials.held.has(root), 30000), 'over the cap: dropped')
  t.absent(fs.existsSync(path.join(phone.appStorage, 'rare', root)))

  await phone.seed.setMode(pd.key, 'browse')
  const got = await pd.fetch(byName['big.bin'].id, path.join(out, 'big.bin'))
  t.is(fs.statSync(got.path).size, big.length, 'whole file')
  t.ok((await pd.get(byName['big.bin'].id)).holders.some((h) => h.path), 'held whole now')
})

test('the groups held in part are served to another device when the original is gone', { timeout: 120000 }, async (t) => {
  const { pc, phone, pd, drive, byName, out } = await filesOnPC(t, { 'big.bin': big }, { minFree: 0, partialMin: 100 * KB })
  const root = byName['big.bin'].hash
  const { code, added } = await pc.addDevice()
  const tablet = await device(t, 'tablet', { joinCode: code, minFree: 0 })
  await added
  await eventually(() => tablet.spaces().find((s) => s.key === drive.key))
  await phone.seed.setCap(pd.key, 60 * KB) // one block of 48 KiB
  await phone.seed.setMode(pd.key, 'rare')
  t.ok(await eventually(() => phone.seed.partials.held.get(root)?.blocks.size === 1, 60000), 'a block')
  const block = [...phone.seed.partials.held.get(root).blocks][0]
  await pc.close()

  const tp = tablet.hg.space(drive.key)
  await eventually(() => tp.memberConnections().some((m) => m.device === phone.device), 30000)
  const download = tablet._partialDownload(root, big.length, path.join(out, 'tablet.part'), drive.key, [[block * 3, block * 3 + 3]])
  const timer = setTimeout(() => download.stop(), 40000)
  await download
  clearTimeout(timer)
  t.is(download.have, 3, 'the block came from the phone')
  const from = block * 3 * GROUP
  t.alike(fs.readFileSync(path.join(out, 'tablet.part')).subarray(from, from + 3 * GROUP), big.subarray(from, from + 3 * GROUP), 'verified bytes')
})
