// Le Mac possède la base chiffrée. Les postes de remise n'ouvrent ni Bureau,
// ni annuaire, ni conversation. Une liaison de présentation n'est pas réutilisée.
import { lstatSync,readFileSync,realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { connectPeers,stationId } from './peers.mjs'
import { requireThat } from './validation.mjs'
import { VaultTarget,uuidValue } from './vault-action.mjs'
import { Vault } from './vault.mjs'

const restricted='Cette opération est réservée au poste du coffre.'
const unavailable='Coffre indisponible. Vérifiez le Mac propriétaire et les postes autorisés.'
function settings(home){
  for(const name of [home,join(home,'liaison.json')]){
    const st=lstatSync(name)
    requireThat((name===home?st.isDirectory():st.isFile())&&realpathSync(name)===name&&
      st.uid===process.getuid()&&!(st.mode&0o077),unavailable)
  }
  const policy=JSON.parse(readFileSync(join(home,'liaison.json'),'utf8'))
  requireThat(stationId(policy.owner)&&Array.isArray(policy.programs||[])&&(policy.programs||[]).length<=24,unavailable)
  return policy
}
function receiver({id,home,policy,config}){
  const origins=[config.portal?.origin,...(config.peers||[]).map(p=>p.origin)].filter(Boolean)
  const target=new VaultTarget({id,home,programs:policy.programs,owner:policy.owner,banned:origins.map(o=>new URL(o).hostname)})
  const accept=async(from,q,allowed)=>{
    requireThat(q?.action==='vaultDeliver'&&from===policy.owner,restricted)
    try{return await target.accept(from,q.delivery,allowed)}
    catch{throw Error('Action non confirmée. Vérifiez le service choisi et le poste destinataire avant de poursuivre.')}
  }
  return {target,accept}
}
export async function receiveOnly(home){
  const policy=settings(home),{id,owner,bind,port,peers}=policy
  requireThat(owner!==id&&peers.length===1&&peers[0].id===owner,restricted)
  const config={id,bind,port,peers,receiverOnly:true}
  const {target,accept}=receiver({id,home,policy,config})
  try{
    const network=await connectPeers({config,dir:home,admin:accept})
    return {network,async close(){await network.close();target.close()}}
  }catch(e){target.close();throw e}
}

export async function vaultHost({dir,config,manage,presence,notify}){
  const home=dir+'.coffre'
  if(!lstatSync(home,{throwIfNoEntry:false}))return null
  const policy=settings(home)
  const {id,label}=config,{owner}=policy
  const local=id===owner
  const list=config.peers||[]
  const master=list.find(p=>p.id===owner)
  requireThat(local||master,unavailable)
  const {target,accept}=receiver({id,home,policy,config})
  let broker,channel
  try{
    if(local){
      const users=policy.users||[]
      requireThat(Array.isArray(users)&&users.every(user=>list.some(p=>p.id===user)),unavailable)
      const peers=[{id,label},...list.filter(p=>users.includes(p.id)).map(({id,label})=>({id,label}))]
      if(policy.receivers?.length){
        const outbound={id,bind:'127.0.0.1',port:1,peers:policy.receivers,dispatchOnly:true}
        channel=await connectPeers({config:outbound,dir:home})
        for(const row of channel.list()){
          requireThat(!list.some(p=>p.id===row.id),unavailable)
          peers.push({...row,receiverOnly:true})
        }
      }
      const deliver=(to,delivery,allowed)=>{
        const peer=peers.find(item=>item.id===to)
        requireThat(peer&&(delivery.op!=='apply'||typeof allowed==='function'),restricted)
        const q={action:'vaultDeliver',delivery}
        if(to===id)return accept(id,q,allowed)
        return peer.receiverOnly?channel.manage(to,q,allowed):manage(to,q,allowed)
      }
      broker=new Vault({id,home,peers,deliver,presence,notify})
    }
    const admin=async(from,q)=>{
      if(q.action==='vaultDeliver')return accept(from,q)
      requireThat(broker&&q.action==='vault'&&policy.users?.includes(from)&&(q.device===''||uuidValue(q.device)),restricted)
      if(q.forget===true){broker.forget(from,q.device);return true}
      return broker.handle(from,q.device,q.packet)
    }
    return {
      get busy(){return target.active>0||!!broker?.owner||!!broker?.opening},
      info:{id:owner,label:local?label:master.label,local},
      admin,
      forget(device=''){
        if(local)return broker.forget(id,device)
        manage(owner,{action:'vault',device,forget:true}).catch(()=>{})
      },
      async invoke(q,device=''){
        requireThat(!q.station&&q.params.owner===owner&&(!device||config.tools===true&&config.portal?.requireSSO===true),
          'Ouvrez le Bureau sur le Mac ou avec un appareil associé au portail authentifié.')
        const {packet}=q.params
        requireThat(packet&&typeof packet==='object'&&JSON.stringify(packet).length<250000,unavailable)
        if(local)return broker.handle(id,device,packet,device?null:q.meta?.vaultFile)
        return manage(owner,{action:'vault',device,packet})
      },
      async close(){
        await broker?.close()
        await channel?.close()
        target.close()
      }
    }
  }catch(error){target.close();await channel?.close();throw error}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  process.umask(0o077)
  const host=await receiveOnly(process.argv[2])
  const close=()=>host.close().catch(()=>{process.exitCode=1})
  process.once('SIGINT',close)
  process.once('SIGTERM',close)
}
