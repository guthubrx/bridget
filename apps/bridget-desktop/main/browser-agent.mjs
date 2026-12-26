// L’identité est donnée par le client Bridget installé, vérifié sur la connexion.
// La page vérifie sa propre autorisation à chaque geste.
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { chmodSync,lstatSync,mkdirSync,rmSync,readdirSync,writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { uuid } from './validation.mjs'
import { stationId } from './peers.mjs'
import { identifyCaller } from './browser-ports.mjs'

export async function allowPilots({id,navigation,mesh,folder=join(homedir(),'.cache/bridget-bureau')}){
  const clients=new Set()
  const excerpts=new Map()
  function remove(path){
    clearTimeout(excerpts.get(path))
    excerpts.delete(path)
    try{rmSync(path,{force:true})}catch{}
  }
  const receive=jpeg=>{
    if(typeof jpeg!=='string'||jpeg.length>950000||!/^\/9j\/[a-zA-Z0-9+/]+=*$/.test(jpeg)||excerpts.size>=24)throw Error()
    const file=join(folder,'extrait-'+randomUUID()+'.jpg')
    writeFileSync(file,Buffer.from(jpeg,'base64'),{mode:0o600,flag:'wx'})
    excerpts.set(file,setTimeout(()=>remove(file),900000).unref())
    return {image:file}
  }
  const path=join(folder,'navigation.sock')
  try{
    mkdirSync(folder,{mode:0o700,recursive:true})
    const root=lstatSync(folder)
    if(!root.isDirectory()||root.uid!==process.getuid()||(root.mode&0o077))return null
    for(const name of readdirSync(folder))if(/^extrait-[0-9a-f-]{36}\.jpg$/.test(name))remove(join(folder,name))
    const old=lstatSync(path,{throwIfNoEntry:false})
    if(old){
      if(!old.isSocket()||old.uid!==process.getuid())return null
      // Une seule instance, déjà sous le verrou du profil.
      rmSync(path)
    }
    const server=createServer(client=>{
      client.on('error',()=>client.destroy())
      if(clients.size>=8)return client.destroy()
      clients.add(client)
      client.once('close',()=>clients.delete(client))
      client.setTimeout(8000,()=>client.destroy())
      let data=''
      client.setEncoding('utf8')
      const handle=async piece=>{
        data+=piece
        if(data.length>8000)return client.destroy()
        if(!data.includes('\n'))return
        client.off('data',handle)
        try{
          // Le transfert du descripteur suspend la lecture dans Node.
          // Attendre la requête complète, puis vérifier le processus vivant.
          if(await identifyCaller(client)!==true||client.destroyed)throw Error()
          const {to,actor,command,kind,serial,x,y,dx,dy,key,text}=JSON.parse(data)
          if(!uuid(actor)||!stationId(to)||!uuid(command)||!['read','click','move','text','key','wheel','capture'].includes(kind))throw Error()
          const body={to,actor,command,kind,serial,x,y,dx,dy,key,text}
          const result=await (to===id?navigation.pilot(actor,body):mesh.pilot(to,body))
          client.end(JSON.stringify(kind==='capture'?receive(result.jpeg):result)+'\n')
        }catch{
          client.end(JSON.stringify({error:'Commande non confirmée. Relisez la page et vérifiez dans le Bureau quel agent a la main avant tout nouveau geste.'})+'\n')
        }
      }
      client.on('data',handle)
    })
    server.listen(path)
    await once(server,'listening')
    chmodSync(path,0o600)
    return {close(){
      for(const client of clients)client.destroy()
      for(const path of excerpts.keys())remove(path)
      server.close()
    }}
  }catch{return null}
}
