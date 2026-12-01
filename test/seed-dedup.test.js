import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { pair, eventually, writeTree, tmpDir, bytes, syncEvents } from './helpers.js'
import { all, mine, localPath } from '../lib/holdings.js'
import { rootOf } from '../lib/types.js'

const KB = 1024
const data = bytes(60 * KB, 7)
const records = async (sfs, root) => (await all(mine(sfs.hg, 'held').where({ root }))).items

test('the same file in two spaces: one copy, one download, served and counted for both, evicted once', { timeout: 120000 }, async (t) => {
  const { pc, phone } = await pair(t)
  phone.minFree = 0
  const disk = writeTree(tmpDir(t, 'disk'), { 'one.bin': data, 'two.bin': data })
  const a = await pc.createSpace('A')
  const b = await pc.createSpace('B')
  const ea = await a.add(path.join(disk, 'one.bin'))
  const eb = await b.add(path.join(disk, 'two.bin'))
  const root = ea.hash
  const pa = await eventually(() => phone.spaces().find((s) => s.key === a.key) && phone.space(a.key), 30000)
  const pb = await eventually(() => phone.spaces().find((s) => s.key === b.key) && phone.space(b.key), 30000)
  t.ok(await eventually(async () => (await pa.get(ea.id).catch(() => null)) && (await pb.get(eb.id).catch(() => null)), 30000))
  const bit = async (space) => (await phone.seed._bitmap(space.key)).bits[0] & 1
  const events = syncEvents(phone)

  fs.mkdirSync(phone.appStorage, { recursive: true })
  const file = path.join(phone.appStorage, root)
  t.ok((await pa.fetch(ea.id, file)).bytes > 0, 'fetched for A')
  t.is(await bit(pa), 1, 'the bitmap says it for A')
  t.is(await bit(pb), 0, 'and not for B: nothing here would serve B yet')
  t.absent(await localPath(phone.hg, root, (s) => s === b.key), 'indeed not served for B')

  const second = await pb.fetch(eb.id, path.join(tmpDir(t, 'out'), 'two.bin'))
  t.alike([second.bytes, second.path], [0, file], 'B: no transfer, the same copy')
  t.is(events.filter((e) => e.action === 'fetching').length > 0 && events.filter((e) => e.action === 'fetched').length, 1, 'one download only')
  const recs = await records(phone, root)
  t.alike(recs.map((r) => r.space).sort(), [a.key, b.key].sort(), 'one record per space')
  t.ok(recs.every((r) => r.path === file), 'one copy on disk')
  t.ok(await localPath(phone.hg, root, (s) => s === b.key), 'served for B')
  t.is(await bit(pb), 1, 'the bitmap now says it for B')
  t.is((await phone.seed.status()).used.total, data.length, 'counted once')

  await phone.seed.pin(pa.key, ea.id)
  const kept = path.join(phone.appStorage, 'kept', root)
  t.ok(await eventually(() => fs.existsSync(kept), 40000), 'pinned in A: moved to kept/')
  t.ok(await eventually(async () => (await records(phone, root)).every((r) => r.path === kept), 40000), 'both records follow it')
  await phone.seed.unpin(pa.key, ea.id)
  t.alike((await records(phone, root)).map((r) => r.path), [file, file], 'unpinned: both back in the cache')

  await phone.seed.setCap(null, 1 * KB)
  t.absent(fs.existsSync(file), 'evicted once')
  t.alike(await records(phone, root), [], 'and both records go')
})

test('the same file in two linked folders of one space; a fetch of a held hash transfers nothing', { timeout: 120000 }, async (t) => {
  const { pc, phone } = await pair(t)
  phone.minFree = 0
  const disk = writeTree(tmpDir(t, 'disk'), { 'd1/a.bin': data, 'd2/b.bin': data })
  const drive = await pc.createSpace('Files')
  const d1 = await drive.add(path.join(disk, 'd1'))
  const d2 = await drive.add(path.join(disk, 'd2'))
  const pd = await eventually(() => phone.spaces().find((s) => s.key === drive.key) && phone.space(drive.key), 30000)
  await pc.sync()
  await phone.sync()
  t.ok(await eventually(async () => (await pd.get(d2.id).catch(() => null)) && (await pd.list(d2.id, { timeout: 500 })).items.length === 1, 60000))
  const events = syncEvents(phone)
  const out = tmpDir(t, 'links')
  await pd.link(d1.id, path.join(out, 'd1'))
  await pd.link(d2.id, path.join(out, 'd2'))
  t.ok(await eventually(() => fs.existsSync(path.join(out, 'd1', 'a.bin')) && fs.existsSync(path.join(out, 'd2', 'b.bin')), 60000), 'both placed')
  t.alike(fs.readFileSync(path.join(out, 'd2', 'b.bin')), data)
  t.ok(events.filter((e) => e.action === 'fetching' && e.size === data.length).length > 0)
  t.is(events.filter((e) => e.action === 'fetched').length, 2, 'two placements')
  const item = (await pd.list(d1.id)).items[0]
  t.is((await pd.fetch(item.id, path.join(out, 'elsewhere.bin'))).bytes, 0, 'a held hash: 0 bytes transferred')
  t.is(rootOf((await pd.space.get(item.id)).record.content), item.hash)
})
