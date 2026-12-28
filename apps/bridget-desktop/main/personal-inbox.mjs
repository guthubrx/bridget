// Seule la liaison authentifiée peut présenter une remise. Le reçu local ne
// confère ni autorité de l'opérateur, ni droit de répondre au nom de l'agent.
import { personalThread } from './profile-addresses.mjs'
import { custody } from './custody.mjs'
import { requireThat, uuid } from './validation.mjs'

const refused='Vérifiez le destinataire et son fil actif. Aucune réception confirmée.'
export function destination(bridge,p,{profile,address,generation,revision}){
  const s=bridge.store
  const project=s.must('projects',p.id)
  bridge.assert(project)
  const saved=s.pref('personalAddress:'+profile,null),owner=s.pref('owner:'+p.identity,null)
  const a=s.one('SELECT project,kind,lifetime FROM agents WHERE id=?',profile)
  const lease=custody(s,profile),known=saved?.receipt
  requireThat(uuid(owner)&&saved?.owner===owner&&saved.project===p.id&&saved.root===p.root&&
    saved.identity===p.identity&&project.identity===p.identity&&project.root===p.root&&
    a?.project===p.id&&a.kind==='auto'&&a.lifetime==='persistent'&&
    lease.state==='active'&&lease.generation===generation&&known?.generation===generation&&
    known.address===address&&known.profile===profile&&known.revision===revision&&!known.archived&&
    !s.one('SELECT 1 FROM profile_address_changes WHERE profile=?',profile),refused)
  const thread=personalThread(s,p.id,profile)
  requireThat(thread,refused)
  return thread
}

// Relire le registre au clic. Un identifiant de session ou un reçu local
// conservé après une passation ne permet pas de publier une adresse.
export async function verifiedMailbox(bridge,p,{profile,project,name,generation}){
  const s=bridge.store
  const reason='Vérifiez que ce profil permanent a un seul fil ouvert et que son adresse est enregistrée sur ce poste.'
  requireThat(uuid(profile)&&project===p.id&&Number.isSafeInteger(generation),reason)
  const thread=personalThread(s,project,profile)
  const current=()=>{
    if(!thread||bridge.stopping||!s.db.isOpen)return false
    const a=s.one('SELECT name,project FROM agents WHERE id=?',profile)
    return a?.project===project&&a.name===name&&custody(s,profile).generation===generation&&
      personalThread(s,project,profile)===thread&&
      !s.one('SELECT 1 FROM profile_address_changes WHERE profile=?',profile)
  }
  if(thread&&s.one('SELECT 1 FROM profile_address_changes WHERE profile=?',profile)){
    const a=s.must('agents',profile)
    requireThat(a.project===p.id&&a.name===name&&custody(s,profile).generation===generation,reason)
    await bridge.syncAddresses(p)
  }
  requireThat(current(),reason)
  const receipt=await bridge.personalAddress(p,profile,'read',current)
  requireThat(current()&&receipt.profile===profile&&receipt.generation===generation&&
    destination(bridge,p,receipt)===thread,reason)
  return {address:receipt.address,thread}
}

export function receivePersonal(bridge,p,packet){
  const s=bridge.store
  requireThat(!s.db.isTransaction&&packet&&typeof packet==='object',refused)
  const {profile,address,generation,revision,archived,delivery,sender,reference,body}=packet
  requireThat([profile,address,delivery,sender].every(uuid)&&archived===false&&
    Number.isSafeInteger(generation)&&generation>=0&&Number.isSafeInteger(revision)&&revision>0&&
    typeof reference==='string'&&reference.length>0&&typeof body==='string',refused)
  return s.transaction(()=>{
    const thread=destination(bridge,p,packet),id='personal:'+delivery
    requireThat(!s.one('SELECT 1 FROM deleted_receipts WHERE project=? AND id=?',p.id,id),refused)
    const payload={id,from:sender,text:body,reference,profile,address,generation,revision,notice:true}
    const prior=s.one('SELECT thread,payload FROM incoming WHERE project=? AND id=?',p.id,id)
    if(prior){
      requireThat(prior.thread===thread&&Object.keys(payload).every(k=>payload[k]===prior.payload[k]),refused)
      return {thread,inserted:false}
    }
    s.run('INSERT INTO incoming(project,id,payload,thread,time) VALUES(?,?,?,?,?)',p.id,id,JSON.stringify(payload),thread,Date.now())
    s.message(thread,'assistant',body,{meta:{sender,receipt:id,personal:true}})
    return {thread,inserted:true}
  })
}

// Une lecture, un dépôt local, puis son accusé. La reprise relit la même
// remise tant que le maître n'a pas reçu de confirmation.
export async function collectPersonal(bridge,p,profile){
  const receipt=bridge.store.pref('personalAddress:'+profile,null)?.receipt
  requireThat(receipt?.profile===profile&&receipt.archived===false,refused)
  const {address,revision,generation}=receipt
  const initial=destination(bridge,p,receipt)
  const current=()=>requireThat(!bridge.stopping&&destination(bridge,p,receipt)===initial,refused)
  const call=async operation=>{
    current()
    const result=await bridge.call(p,'desktop_address',{profile,generation,operation:{address,revision,...operation}},current)
    current()
    requireThat(result?.address===address&&result.revision===revision&&result.generation===generation&&
      result.profile===profile&&result.archived===false,refused)
    return result
  }
  const {packet}=await call({action:'collect'})
  if(packet===null)return false
  requireThat(packet&&uuid(packet.delivery),refused)
  const {thread,inserted}=receivePersonal(bridge,p,{...packet,...receipt})
  if(inserted)bridge.emit({type:'incoming',project:p.id,thread})
  const result=await call({action:'confirm',delivery:packet.delivery})
  requireThat(result.confirmed===packet.delivery,refused)
  return true
}

// Le signal ne contient aucun texte. Le maître ne présente que les profils
// ayant du courrier pour cette liaison. Un seul lecteur par connexion.
export async function collectPending(bridge,p,link){
  const valid=()=>!bridge.stopping&&bridge.store.db.isOpen&&!link.closed&&bridge.links.get(p.identity)===link&&
    link.project.id===p.id&&link.project.root===p.root&&uuid(link.address)&&
    bridge.store.pref('owner:'+p.identity,null)===link.address
  if(!valid())return
  link.mailRequested=true
  if(link.mailWork)return link.mailWork
  const check=()=>{
    requireThat(valid(),refused)
    bridge.assert(p)
  }
  let retry=false
  async function read(){
    do{
      link.mailRequested=false
      let after=null
      do{
        check()
        const result=await bridge.call(p,'desktop_address',{profile:link.address,generation:0,
          operation:{action:'pending',after}},check)
        check()
        const {profiles,more}=result||{}
        requireThat(Array.isArray(profiles)&&profiles.length<=16&&typeof more==='boolean'&&
          (!more||profiles.length===16)&&profiles.every((id,i)=>uuid(id)&&id>(i?profiles[i-1]:after||'')),refused)
        for(const profile of profiles){
          check()
          try{
            if(await bridge.collectPersonal(p,profile))link.mailRequested=true
            // Une boîte annoncée non vide peut être suspendue ou avoir
            // expiré en tête. Vérifier ultérieurement, sans attendre un nouvel envoi.
            else retry=true
          }catch{
            retry=true
            // Le maître garde cette remise. Les autres profils peuvent continuer.
            if(!link.mailIssue&&valid()){
              link.mailIssue=true
              bridge.emit?.({type:'issue',message:'Un message reste chez Bridget. Vérifiez le fil actif et le rattachement de son destinataire.'})
            }
          }
        }
        after=more?profiles.at(-1):null
      }while(after&&valid())
    }while(link.mailRequested&&valid())
  }
  link.mailWork=read()
  try{return await link.mailWork}
  catch(e){retry=true;throw e}
  finally{
    link.mailWork=null
    if(retry){
      link.mailDelay=Math.min(300000,(link.mailDelay||1000)*2)
      link.mailRetry=Date.now()+link.mailDelay
    }else{
      link.mailRetry=link.mailDelay=0
      link.mailIssue=false
    }
  }
}
