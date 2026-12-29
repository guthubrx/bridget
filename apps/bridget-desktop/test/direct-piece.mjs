// Qualification longue sur deux postes de test en boucle locale. Aucun compte réel.
import test from 'node:test'
import assert from 'node:assert/strict'
import {statfsSync,truncateSync,writeFileSync,createReadStream,statSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {stations} from './stations.mjs'
import {partSize} from '../renderer/piece-limits.mjs'
async function hash(path){
  const sha=createHash('sha256')
  for await(const bytes of createReadStream(path))sha.update(bytes)
  return sha.digest('hex')
}
test('Deux Gio, deux postes de test associés, reçus perdus à trois positions',async t=>{
  const [a,b]=await stations(t,['depart','dest'])
  const stat=statfsSync(a.dir)
  assert.ok(stat.bsize*stat.bavail>20*1024**3,'Le témoin complet requiert plus de 20 Gio disponibles au départ.')
  await a.open();await b.open()
  const origin=a.station.service.workspace.delivery,dest=b.station.service.workspace.delivery
  origin.host=a.id
  dest.host=b.id
  const source=join(a.dir,'temoin.bin')
  writeFileSync(source,'Exemple qualification')
  const size=2*1024**3
  truncateSync(source,size)
  const digest=await hash(source)
  let reads=0,bytes=0,writes=0
  const send=origin.send
  const memory=process.resourceUsage().maxRSS
  const started=Date.now()
  origin.send=async(to,q)=>{
    const ack=await send(to,q)
    if(q.probe)return ack
    if(q.pieceStatus){reads++;return ack}
    assert.equal(q.at,bytes)
    bytes+=Buffer.byteLength(q.data,'base64')
    writes++
    if(writes%512===0)console.log({writes,bytes,reads,elapsedMs:Date.now()-started,maxRSSKiB:process.resourceUsage().maxRSS})
    if(q.at===0||q.at===size/2||bytes===size)throw Error('réponse supprimée par le test')
    return ack
  }
  const receipt=await origin.deliverFile(b.id,'temoin.bin',{source,size,digest},()=>true)
  assert.equal(bytes,size)
  assert.equal(writes,size/partSize)
  assert.equal(reads,3)
  assert.equal(statSync(receipt.path).mode&0o777,0o400)
  assert.equal(await hash(receipt.path),digest)
  assert.equal(readdirSync(dest.dir).length,1)
  const peak=process.resourceUsage().maxRSS
  console.log({writes,reads,bytes,elapsedMs:Date.now()-started,startPeakKiB:memory,endPeakKiB:peak})
  assert.ok(peak-memory<512*1024,'La consommation de mémoire croît trop pendant le transfert.')
})
