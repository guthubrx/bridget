import { missingPresence } from './presence.mjs'
// Deux registres locaux. Le portail associe une preuve privée à un appareil
// vivant et à sa destination. Seul le Bureau local de destination peut
// l'accepter. La page ne reçoit ni la preuve ni le cookie d'un autre appareil.
import { randomUUID } from 'node:crypto'
import { requireThat, uuid } from './store.mjs'
import { stationId } from './peers.mjs'

const refused='Contrôle désactivé pour ce navigateur. Sur le Mac, ouvrez Paramètres puis Appareils et activez le contrôle pour ce navigateur.'
const invalid='Association introuvable. Actualisez la liste des appareils sur le Mac.'
export function browserControls(store,config,manage,presence){
  const pending=new Map()
  const hosted=config.tools===true&&config.portal?.requireSSO===true
  store.db.exec(`CREATE TABLE IF NOT EXISTS browser_proofs(
    target TEXT NOT NULL, device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    proof TEXT NOT NULL, PRIMARY KEY(target,device));
    CREATE TABLE IF NOT EXISTS browser_grants(
    portal TEXT NOT NULL, device TEXT NOT NULL, proof TEXT NOT NULL, PRIMARY KEY(portal,device))`)
  function proof(target,device,create=false){
    if(!hosted||!stationId(target)||!uuid(device)||!store.one('SELECT id FROM devices WHERE id=? AND expires>?',device,Date.now()))return null
    if(create)store.run('INSERT OR IGNORE INTO browser_proofs VALUES(?,?,?)',target,device,randomUUID())
    return store.one('SELECT proof FROM browser_proofs WHERE target=? AND device=?',target,device)?.proof||null
  }
  function granted(portal,device){
    return store.one('SELECT proof FROM browser_grants WHERE portal=? AND device=?',portal,device)?.proof
  }
  return {
    proof,
    async set({station,id,enabled}){
      requireThat(stationId(station)&&station!==config.id&&config.peers?.some(p=>p.id===station)&&uuid(id)&&typeof enabled==='boolean',invalid)
      const route=station+':'+id
      // Un retrait local prime même si le portail répond à une demande antérieure.
      if(enabled){
        const attempt=Symbol()
        pending.set(route,attempt)
        try{
          const value=await manage(station,{action:'browserProof',device:id})
          requireThat(uuid(value)&&pending.get(route)===attempt,invalid)
          requireThat(await presence?.('browser')===true,missingPresence)
          requireThat(pending.get(route)===attempt,invalid)
          const current=await manage(station,{action:'browserProof',device:id})
          requireThat(current===value&&pending.get(route)===attempt,invalid)
          store.run('INSERT OR REPLACE INTO browser_grants VALUES(?,?,?)',station,id,value)
        }finally{if(pending.get(route)===attempt)pending.delete(route)}
      }else{
        pending.delete(route)
        store.run('DELETE FROM browser_grants WHERE portal=? AND device=?',station,id)
      }
      return {enabled}
    },
    enabled:(station,id)=>Boolean(granted(station,id)),
    request:(target,device,name,params)=>manage(target,{action:'browserCommand',device,proof:proof(target,device),name,params}),
    accept(from,q,control,{rpc,transfer,devices}){
      const {device,proof:value,name,params}=q
      requireThat(from!==config.id&&uuid(device)&&params&&params._expectedStation===config.id,invalid)
      const enabled=uuid(value)&&granted(from,device)===value
      if(name==='browserAccess')return {enabled,silenio:enabled||control}
      if(name==='silenioSetKey'||name==='silenioClearKey'){
        requireThat(enabled||control,refused)
        return rpc({name,params},true,from+':'+device)
      }
      requireThat(enabled,refused)
      if(name==='deviceCode')return devices.issue()
      if(name==='deviceRevoke')return devices.revoke(params.id)
      if(name==='devicePolicy')return devices.configure(params.value)
      if(name==='devices')return {entries:devices.list(),policy:devices.policy()}
      return transfer(name,params)
    }
  }
}
