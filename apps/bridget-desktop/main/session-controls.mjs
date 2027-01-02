import {createConnection} from 'node:net'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {defaultSystemCacheRoot} from './retention.mjs'
import {lstat} from 'node:fs/promises'
import {requireThat,uuid} from './store.mjs'
import {writable} from './custody.mjs'
import {enabled,localHost} from './bridge.mjs'
import {queuedMessage} from '../renderer/message-state.mjs'

const changed='La session a changé. Rouvrez ce fil pour vérifier son modèle.'
const uncertain='Réglage non confirmé. Vérifiez le modèle dans la session avant de recommencer.'
const refusals={
  busy:'La session termine son tour. Choisissez le modèle une fois le tour terminé.',
  unsupported:'Cette session ne permet pas de régler le modèle depuis le Bureau.',
  model_unavailable:'Ce modèle ne figure plus dans la session. Rouvrez la liste.',
  effort_unavailable:'Ce niveau d’effort est indisponible. Choisissez un autre niveau.',
  catalogue_unavailable:'La session ne fournit pas son catalogue. Consultez ses modèles dans le terminal.'
}

// Le protocole Attach contrôle le fil déjà ouvert. Une seule opération, aucun
// envoi de texte et aucun rejeu automatique si le reçu se perd.
export async function selectRuntime(root,address,selection,check){
  requireThat(root&&uuid(address),changed)
  const path=join(root,'bridget.sock')
  const stat=await lstat(path).catch(()=>null)
  requireThat(stat?.isSocket()&&stat.uid===process.getuid()&&!(stat.mode&0o077),changed)
  return new Promise((resolve,reject)=>{
    const socket=createConnection(path)
    let stage=0,buffer='',done=false
    const finish=(error,value)=>{
      if(done)return
      done=true
      clearTimeout(timer)
      socket.destroy()
      if(error)reject(Error(error))
      else resolve(value)
    }
    const fail=()=>finish(stage===3?uncertain:changed)
    const timer=setTimeout(fail,7500)
    const send=request=>socket.write(JSON.stringify(request)+'\n')
    socket.once('error',fail).once('close',fail)
    socket.once('connect',()=>send({type:'RoleHandshake',role:'attach'}))
    socket.setEncoding('utf8')
    socket.on('data',chunk=>{
      buffer+=chunk
      if(buffer.length>1024*1024)return fail()
      let end
      while(!done&&(end=buffer.indexOf('\n'))!==-1){
        let msg
        try{msg=JSON.parse(buffer.slice(0,end))}catch{return fail()}
        buffer=buffer.slice(end+1)
        if(stage===0&&msg?.type==='RoleAccepted'&&msg.role==='attach'){
          stage=1
          send({type:'Subscribe',agent:address,window:{kind:'Tail',value:1}})
        }else if(stage===1&&msg?.type==='Subscribed'&&msg.subscription_id){
          stage=2
          Promise.resolve().then(check).then(()=>{
            if(done)return
            stage=3
            send({type:'SelectRuntime',agent:address,selection})
          }).catch(fail)
        }else if(stage===3&&msg?.type==='RuntimeSelectionResult'){
          const o=msg.outcome
          if(o?.status==='refused')return finish(refusals[o.reason]||changed)
          if(o?.status!=='selected'||o.selection?.model!==selection.model||
             o.selection?.effort!==selection.effort)return fail()
          return finish(null,selection)
        }else if(stage<2||!['JournalFragment','SnapshotCaughtUp','Gap','JournalReadError'].includes(msg?.type))return fail()
      }
    })
  })
}

export function sessionControls(store,bridge,protectedThread,authorize){
  function target(q){
    const f=store.getThread(q.thread),p=store.must('projects',f.project)
    const a=store.must('agents',f.agent)
    requireThat(!f.archived&&!f.origin&&f.target===a.id&&a.kind==='contact'&&a.project===p.id&&uuid(a.address)&&
      !f.silenioProtected&&!f.silenioActiveHandle&&!protectedThread(f.id)&&enabled(store,p,'bridget'),changed)
    writable(store,a.id,q.generation)
    return {f,a,p}
  }
  async function observed(q){
    const {p,a}=target(q)
    const rows=await bridge.rosterRows(p,0)
    const hits=rows.filter(r=>r.agent_id===a.address),r=hits[0]
    requireThat(hits.length===1&&r.connection_id&&r.mode==='cli'&&!r.agent_link&&
      ['busy','connected'].includes(r.state)&&r.host===localHost&&r.transport==='codex_app_server',changed)
    const match=(await bridge.directory(p,true,0,a.address)).find(x=>x.address===a.address)
    requireThat(match&&!match.external&&target(q).a.address===a.address,changed)
    const stamp=createHash('sha256').update(JSON.stringify([p.id,a.address,r.connection_id])).digest('hex')
    return {p,a,r,stamp}
  }
  async function terminalOptions(q){
    const {p,r,stamp}=await observed(q)
    const rows=await bridge.catalogue(p)
    const models=[]
    for(const row of rows){
      if(row.engine!=='codex'||!row.here||row.disabled||!row.efforts?.length)continue
      let item=models.find(m=>m.model===row.model)
      if(!item)models.push(item={model:row.model,efforts:[],preferred:row.defaultEffort})
      for(const level of row.efforts)if(!item.efforts.includes(level))item.efforts.push(level)
    }
    requireThat(models.length,refusals.catalogue_unavailable)
    return {models,stamp,model:r.model,effort:r.effort}
  }
  async function terminalModel(q){
    const {stamp,models}=await terminalOptions(q)
    requireThat(stamp===q.stamp&&models.some(m=>m.model===q.model&&m.efforts.includes(q.effort)),changed)
    const {a}=target(q)
    return selectRuntime(bridge.cacheRoot??defaultSystemCacheRoot(),a.address,{model:q.model,effort:q.effort},async()=>{
      requireThat((await observed(q)).stamp===stamp,changed)
    })
  }
  async function promoteMessage(q){
    requireThat(uuid(q.key)&&await authorize('promoteMessage',q),'Utilisez la flèche du message en file.')
    const {p,a,f}=target(q),j=store.job(q.key)
    requireThat(j&&j.thread===f.id&&j.project===p.id&&queuedMessage(j)&&j.payload?.args?.id===j.key&&
      j.payload.args.to===a.address&&j.payload.address===a.address,'Ce message ne figure plus dans la file de cet agent. Consultez son reçu.')
    const request='desktop-promote-'+j.key
    const result=await bridge.read(p,['queue','promote','--target',a.address,'--message',j.key,'--request',request],7500)
    requireThat(result?.request_id===request,'Priorité non confirmée. Consultez le reçu. Aucun nouvel envoi.')
    if(result.state==='refused'){
      if(result.refusal==='not_held')return {notice:'Le message a déjà quitté la file. Consultez son reçu.'}
      if(result.refusal==='no_active_turn')return {notice:'Aucun tour actif. Le message garde sa place dans la file.'}
      if(result.refusal==='steer_unavailable')return {notice:'Ce moteur prendra le message au prochain tour.'}
      throw Error('Priorité refusée pour ce message. Consultez le reçu dans le fil.')
    }
    requireThat(result.state==='applied','Priorité non confirmée. Consultez le reçu.')
    const current=store.job(j.key)
    if(queuedMessage(current))store.progress(j.key,current.phase,{details:{promotionRequested:true}})
    return {applied:true,notice:'Priorité demandée. La remise reste à confirmer.'}
  }
  return {terminalOptions,terminalModel,promoteMessage}
}
