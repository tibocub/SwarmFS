import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { person, invited, tmpDir, writeTree, eventually, codeOf } from './helpers.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('an admin device pins old versions: a restore works with every other holder offline; keepVersions 0 lets go', { timeout: 120000 }, async (t) => {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Team')
  const bd = await invited(t, drive, bob)
  const disk = tmpDir(t, 'disk')
  const file = path.join(disk, 'a.txt')
  writeTree(disk, { 'a.txt': 'version one' })
  const e = await drive.add(file)
  t.is(await drive.keepVersions(), 30, 'default 30 days')
  t.is(await codeOf(bd.setKeepVersions(7)), 'NOT_ALLOWED', 'Bob is no admin')
  t.is(await codeOf(drive.setKeepVersions(-1)), 'INVALID_PARAMS')
  await eventually(() => bd.get(e.id).catch(() => null), 30000)
  await bd.fetch(e.id, path.join(tmpDir(t, 'bob-out'), 'a.txt')) // only Bob holds the first version once Alice edits
  await sleep(20)
  fs.writeFileSync(file, 'version two')
  await alice.rescan()
  const first = (await drive.history(e.id)).items.find((c) => c.version === 1)

  await alice.seed._round()
  const kept = path.join(alice.appStorage, 'kept', first.hash)
  t.ok(fs.existsSync(kept), 'the old version is pinned on the owner\'s device')
  t.is(fs.readFileSync(kept).toString(), 'version one')

  await bob.close()
  const back = await drive.restore(e.id, 1)
  t.is(back.hash, first.hash, 'restored with Bob offline')

  await sleep(20)
  fs.writeFileSync(file, 'version three')
  await alice.rescan() // the first version is an old one again
  await drive.setKeepVersions(0)
  await alice.seed._round()
  t.absent(fs.existsSync(kept), 'let go when nothing is to be kept')
  t.is(await drive.keepVersions(), 0)
})
