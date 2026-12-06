import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { filesOnPC, bytes, eventually } from './helpers.js'

test('fetch with onstart: bytes of any range while the transfer goes on, and after it; none when the file is held', async (t) => {
  const content = bytes(900000, 7)
  const { phone, pc, drive, pd, byName, out } = await filesOnPC(t, { 'a.bin': content }, { fetchTimeout: 8000 })

  let reader = null
  const target = path.join(out, 'a.bin')
  const fetching = pd.fetch(byName['a.bin'].id, target, { onstart: (r) => { reader = r } })
  t.ok(await eventually(() => reader, 15000), 'called when the transfer starts')
  t.is(reader.size, 900000)

  // the end first, then the start, then a stretch across groups
  t.alike(Buffer.from(await reader.read(899000, 1000)), content.subarray(899000, 900000), 'the end, first')
  t.alike(Buffer.from(await reader.read(0, 5000)), content.subarray(0, 5000), 'the start')
  t.alike(Buffer.from(await reader.read(123457, 70000)), content.subarray(123457, 193457), 'across groups')
  await fetching
  t.alike(fs.readFileSync(target), content, 'the fetch ended with the whole file')
  t.alike(Buffer.from(await reader.read(450000, 100)), content.subarray(450000, 450100), 'a read after the end of the fetch')

  // held here (the PC has its own file): no transfer, no onstart
  let called = 0
  await drive.fetch(byName['a.bin'].id, path.join(out, 'again.bin'), { onstart: () => called++ })
  t.is(called, 0)
  t.ok(phone && pc)
})

test('stream: only what is read is fetched and nothing is kept as a file; a held file has nothing to stream', async (t) => {
  const content = bytes(40_000_000, 9)
  const { drive, pd, byName, out } = await filesOnPC(t, { 'big.bin': content }, { fetchTimeout: 8000 })
  const reader = await pd.stream(byName['big.bin'].id)
  t.is(reader.size, 40_000_000)
  t.alike(Buffer.from(await reader.read(20_000_000, 20000)), content.subarray(20_000_000, 20_020_000), 'a read from the middle')
  t.alike(Buffer.from(await reader.read(0, 1000)), content.subarray(0, 1000), 'the start')
  const part = pd.sfs.seed.partials.held.get(byName['big.bin'].hash)
  t.ok(part, 'what was read is held as a partial, to be served')
  await new Promise((resolve) => setTimeout(resolve, 1500)) // time for a fetch that should not be happening
  t.ok(part.dl.have * 16384 < 10_000_000, 'a few MiB of 40 (what was read and a little after it): ' + part.dl.have * 16384)
  t.is(fs.readdirSync(out).length, 0, 'no file made')
  t.is(await drive.stream(byName['big.bin'].id), null, 'the owner holds it: nothing to stream')
})
