import test from 'brittle'
import path from 'path'
import { filesOnPC, bytes } from './helpers.js'
test('stream and fetch of one file at once: neither ends the other', async (t) => {
  const content = bytes(60_000_000, 9)
  const { pd, byName, out } = await filesOnPC(t, { 'big.bin': content }, { fetchTimeout: 8000 })
  const id = byName['big.bin'].id
  const p = pd.fetch(id, path.join(out, 'x.bin'))
  await new Promise((r) => setTimeout(r, 200))
  const reader = await pd.stream(id)
  t.alike(Buffer.from(await reader.read(30_000_000, 1000)), content.subarray(30_000_000, 30_001_000), 'a view while the fetch goes')
  t.is((await p).bytes, 60_000_000, 'the fetch ends whole')
  const again = await pd.stream(id)
  t.is(again, null, 'held now')
  // the other order: a view first, then a fetch
  const { pd: pd2, byName: b2, out: out2 } = await filesOnPC(t, { 'm.bin': bytes(60_000_000, 3) }, { fetchTimeout: 8000 })
  const r2 = await pd2.stream(b2['m.bin'].id)
  await r2.read(1_000_000, 100)
  const f2 = pd2.fetch(b2['m.bin'].id, path.join(out2, 'y.bin'))
  await new Promise((r) => setTimeout(r, 100))
  t.alike(Buffer.from(await r2.read(30_000_000, 100)), bytes(60_000_000, 3).subarray(30_000_000, 30_000_100), 'a view goes on while a fetch of the same file replaces its part')
  t.is((await f2).bytes, 60_000_000)
})
