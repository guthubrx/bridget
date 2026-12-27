// Services, répertoires et certificats propres à l'essai. Ne contacte aucun hôte réel.
import { createServer } from 'node:net'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStation } from '../main/server.mjs'
import { provision } from '../main/peers.mjs'
import { sendLocal } from '../main/connection.mjs'

const address='127.0.0.1'
async function freePort(){
  const s=createServer().listen(0,address)
  await once(s,'listening')
  const {port}=s.address()
  await new Promise(resolve=>s.close(resolve))
  return port
}
export async function stations(t,ids=['atelier','maison'],paths={}){
  const nodes=ids.map(id=>{
    const dir=paths[id]||realpathSync(mkdtempSync(join(tmpdir(),'bureau-')))
    const node={id,dir,presence:async()=>true,config:{id,label:'Poste '+id,bind:address,peers:[]},
      call:(name,params={},station)=>sendLocal(dir,{name,params,station}),
      async open(){
        node.station=await startStation(node)
        // Les essais ne doivent pas interroger les modèles du poste personnel.
        node.station.service.commands.models=async()=>['modèle d’essai']
        return node
      },
      async close(){await node.station?.stop()},
      get store(){return node.station.service.store}}
    t.after(async()=>{await node.close();rmSync(dir,{recursive:true,force:true})})
    node.certificate=provision(dir,id)
    return node
  })
  for(const node of nodes)node.config.port=await freePort()
  for(const a of nodes){
    for(const b of nodes)if(a!==b){
      const {id,label,port}=b.config
      copyFileSync(b.certificate,join(a.dir,'pairs',id+'.pem'))
      a.config.peers.push({id,label,address,port,control:true})
    }
  }
  return nodes
}
