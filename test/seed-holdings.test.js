import test from 'brittle'
import { Tracker, checksum, bitsOf, encode, decode, BITMAP, today } from '../lib/seeders.js'
import { filesOnPC, eventually, bytes } from './helpers.js'

test('seeders: a holder unseen for 7 days stops counting; a connected one counts; never this device', (t) => {
  const tr = new Tracker()
  tr.setIds(['a', 'b', 'c'])
  const day = 20000
  const bits = bitsOf(3, (i) => i !== 1)
  t.ok(tr.receive('dev1', 3, checksum(tr.ids), bits, day))
  t.absent(tr.receive('dev2', 3, checksum(['a', 'b', 'x']), bits, day), 'another list: ignored')
  t.alike([0, 1, 2].map((i) => tr.seeders(i, day)), [1, 0, 1])
  tr.gone('dev1', day) // never connected on this connection: nothing changes
  t.is(tr.seeders(0, day + 7), 1, 'still counted 7 days on')
  t.is(tr.seeders(0, day + 8), 0, 'not 8 days on')
  tr.connected.add('dev1')
  t.is(tr.seeders(0, day + 30), 1, 'connected: as last said')
  tr.receive('dev1', 3, checksum(tr.ids), bitsOf(3, () => false), day + 30)
  t.is(tr.seeders(0, day + 30), 0, 'it said it dropped it')
  tr.setIds(['a', 'c', 'd'])
  t.is(tr.days.get('dev1').length, 3, 'a new list: days follow their files')
  tr.receive('dev1', 3, checksum(tr.ids), bitsOf(3, (i) => i === 1), day + 30)
  tr.setIds(['b', 'c', 'e'])
  t.alike([0, 1, 2].map((i) => tr.seeders(i, day + 30)), [0, 1, 0], 'c kept its place across lists')
  t.is(Tracker.from(tr.toJSON()).seeders(1, day + 30), 1, 'kept over a restart')
  t.is(tr.indexOf('c'), 1)
  t.is(tr.indexOf('zz'), -1)
})

test('wire: a bitmap round-trips', (t) => {
  const bits = bitsOf(10, (i) => i % 3 === 0)
  const m = decode(encode(BITMAP, 'spacekey', { count: 10, check: 7, bits }))
  t.is(m.space, 'spacekey')
  t.alike([m.map.count, m.map.check, [...m.map.bits]], [10, 7, [...bits]])
  t.is(decode(new Uint8Array([9])), null, 'garbage is not ours')
})

test('seeders reach drive.list: null unknown (browse), 1 once the PC says it holds it, kept when it leaves', { timeout: 120000 }, async (t) => {
  const { pc, phone, drive, pd, byName } = await filesOnPC(t, { 'a.bin': bytes(2000, 1), 'b.bin': bytes(2000, 2) })
  t.is((await pd.get(byName['a.bin'].id)).seeders, null, 'browse tracks nothing: unknown')
  await phone.seed.setMode(pd.key, 'mirror')
  t.ok(await eventually(async () => (await pd.get(byName['a.bin'].id)).seeders === 1, 40000), 'the PC holds it: one seeder')
  t.is((await pd.list()).items.find((i) => i.name === 'b.bin').seeders, 1)
  t.is((await drive.get(byName['a.bin'].id)).seeders, null, 'the PC tracks nothing')
  t.is(today() > 0, true)
  await pc.close()
  t.is((await pd.get(byName['a.bin'].id)).seeders, 1, 'seen today: still counted with the PC gone')
  await phone.seed.setMode(pd.key, 'browse')
  t.is((await pd.get(byName['a.bin'].id)).seeders, null, 'browse again: forgotten')
})
