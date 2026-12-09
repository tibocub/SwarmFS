import test from 'brittle'
import { Hypergraph } from 'hypergraph/next'
import { tmpDir, bootstrap, eventually } from './helpers.js'
import { SwarmFS } from '../index.js'

test('waitOnline: false returns before the swarm is joined, and the join still happens', { timeout: 60000 }, async (t) => {
  let release = () => {}
  let joined = false
  const real = Hypergraph.prototype.connectToSwarm
  Hypergraph.prototype.connectToSwarm = async function () {
    await new Promise((resolve) => { release = resolve })
    await real.call(this)
    joined = true
  }
  t.teardown(() => { Hypergraph.prototype.connectToSwarm = real })

  const sfs = await SwarmFS.open(tmpDir(t, 'wait-online'), { bootstrap: await bootstrap(t), waitOnline: false })
  t.teardown(() => sfs.close())
  t.absent(joined, 'open returned with the join still pending')
  t.ok(await sfs.devices(), 'and the folder works')
  release()
  t.ok(await eventually(() => joined), 'the join completes in the background')
})
