import test from 'brittle'
import { person, codeOf, eventually } from './helpers.js'

test('modes: browse by default; rare takes a cap; a device\'s own, not the person\'s', { timeout: 60000 }, async (t) => {
  const a = await person(t, 'alice')
  const drive = await a.createSpace('Files')
  t.is(await a.seed.getMode(drive.key), 'browse', 'browse until set')
  t.is(await codeOf(a.seed.setMode(drive.key, 'rare')), 'NEEDS_CAP', 'rare with no cap and no device cap')
  t.is(await codeOf(a.seed.setMode(drive.key, 'everything')), 'INVALID_PARAMS')
  t.is(await codeOf(a.seed.setMode('nope', 'mirror')), 'NOT_FOUND')

  await a.seed.setMode(drive.key, 'mirror')
  t.is(await a.seed.getMode(drive.key), 'mirror', 'mirror needs no cap')
  await a.seed.setCap(drive.key, 1000)
  await a.seed.setMode(drive.key, 'rare')
  t.is(await a.seed.getMode(drive.key), 'rare', 'a space cap is enough')
  t.is(await codeOf(a.seed.setCap(drive.key, null)), 'NEEDS_CAP', 'its cap cannot go while it is rare')
  await a.seed.setCap(null, 5000)
  await a.seed.setCap(drive.key, null)
  t.is(await a.seed.getMode(drive.key), 'rare', 'the device cap serves too')
  t.is(await codeOf(a.seed.setCap(null, null)), 'NEEDS_CAP', 'and cannot go either')

  const other = await a.createSpace('Other')
  t.is(await a.seed.getMode(other.key), 'browse', 'per space')

  t.is(await a.seed.getCap(null), 5000)
  t.is(await codeOf(a.seed.setCap(null, 0)), 'INVALID_PARAMS')
  t.is(await codeOf(a.seed.setCap(null, 1.5)), 'INVALID_PARAMS')
  t.is(await codeOf(a.seed.setCap('nope', 1)), 'NOT_FOUND')
})

test('settings stay over a restart, and are this device\'s: its other device keeps its own', { timeout: 90000 }, async (t) => {
  const pc = await person(t, 'pc')
  const drive = await pc.createSpace('Files')
  const { code, added } = await pc.addDevice()
  const phone = await person(t, 'phone', { joinCode: code })
  await added
  await eventually(() => phone.spaces().find((s) => s.key === drive.key))
  await pc.seed.setCap(null, 4096)
  await pc.seed.setMode(drive.key, 'mirror')
  const dir = pc.dir
  await pc.close()
  const again = await person(t, 'pc', { dir })
  t.is(await again.seed.getMode(drive.key), 'mirror', 'mode kept')
  t.is(await again.seed.getCap(null), 4096, 'cap kept')
  t.is(await phone.seed.getMode(drive.key), 'browse', 'the other device did not take it')
  t.is(await phone.seed.getCap(null), null)
})

test('the lowest cap wins; an unset one limits nothing; seeding settings never reach the space', { timeout: 60000 }, async (t) => {
  const a = await person(t, 'alice')
  const drive = await a.createSpace('Files')
  t.is(a.seed.limit(drive.key), a.appStorageMax, 'nothing set: the instance default')
  await a.seed.setCap(null, 100)
  t.is(a.seed.limit(drive.key), 100, 'a device cap alone')
  await a.seed.setCap(drive.key, 500)
  t.is(a.seed.limit(drive.key), 100, 'the lower of the two')
  await a.seed.setCap(drive.key, 40)
  t.is(a.seed.limit(drive.key), 40)
  await a.seed.setCap(drive.key, null)
  await a.seed.setCap(null, null)
  t.is(a.seed.limit(drive.key), a.appStorageMax)
  const seen = []
  for (const type of ['seed', 'pin', 'held']) seen.push((await drive.space.query(type).latest(10)).items.length)
  t.alike(seen, [0, 0, 0], 'no record about seeding in the space')
})

test('an upload limit is refused until swarmwire can: NOT_SUPPORTED', async (t) => {
  const { SwarmFS } = await import('../index.js')
  const { tmpDir } = await import('./helpers.js')
  t.is(await codeOf(SwarmFS.open(tmpDir(t), { uploadLimit: 100000 })), 'NOT_SUPPORTED')
})
