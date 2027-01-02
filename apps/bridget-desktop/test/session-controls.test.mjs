import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {chmod,mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {selectRuntime,sessionControls} from '../main/session-controls.mjs'
import {queuedMessage} from '../renderer/message-state.mjs'
import {single,place,parseBoard,serializeBoard,lookup,openThread,remove,activeRef} from '../renderer/board.mjs'

test('Consommation reste unique et mobile sans remplacer les agents',()=>{
  const first={id:'a',post:'mac'},next={id:'b',post:'mac'},usage={post:'',id:'usage',kind:'usage'}
  const tabs=place(single(first),usage,0,'center')
  assert.equal(lookup(tabs,first).tab,0)
  assert.equal(lookup(tabs,usage).tab,1)
  const split=parseBoard(serializeBoard(place(tabs,usage,0,'right')))
  assert.equal(lookup(split,usage).index,1)
  const other=openThread(split,next,first)
  assert.equal(lookup(other,usage).index,1)
  assert.deepEqual(activeRef(remove(other,1,0)),next)
  assert.throws(()=>place(single(first),{...usage,id:'inconnu'},0,'center'))
})

const selection={model:'modele-test',effort:'high'}
async function session(t,outcome){
  const root=await mkdtemp('/tmp/bridget-session-'),file=join(root,'bridget.sock')
  const seen=[]
  const server=createServer(socket=>{
    socket.on('data',data=>{
      for(const line of String(data).trim().split('\n')){
        const msg=JSON.parse(line)
        seen.push(msg)
        const emit=obj=>socket.write(JSON.stringify(obj)+'\n')
        if(msg.type==='RoleHandshake')emit({type:'RoleAccepted',role:'attach'})
        if(msg.type==='Subscribe'){
          emit({type:'Subscribed',subscription_id:'1'})
          emit({type:'SnapshotCaughtUp'})
        }
        if(msg.type==='SelectRuntime'){
          if(outcome)emit({type:'RuntimeSelectionResult',outcome})
          else socket.end()
        }
      }
    })
  })
  t.after(async()=>{server.close();await rm(root,{recursive:true,force:true})})
  await new Promise(resolve=>server.listen(file,resolve))
  await chmod(file,0o600)
  return {root,seen}
}
test('Le modèle change sur le même fil, sans envoyer de message',async t=>{
  const {root,seen}=await session(t,{status:'selected',selection})
  const address=randomUUID()
  assert.deepEqual(await selectRuntime(root,address,selection,()=>{}),selection)
  assert.deepEqual(seen,[{type:'RoleHandshake',role:'attach'},
    {type:'Subscribe',agent:address,window:{kind:'Tail',value:1}},{type:'SelectRuntime',agent:address,selection}])
})
test('Une coupure après le réglage ne provoque aucun second essai',async t=>{
  const {root,seen}=await session(t,null)
  await assert.rejects(selectRuntime(root,randomUUID(),selection,()=>{}),/non confirmé/)
  assert.equal(seen.length,3)
})
test('Une nouvelle session invalide le choix avant écriture',async t=>{
  const {root,seen}=await session(t,null)
  await assert.rejects(selectRuntime(root,randomUUID(),selection,()=>{throw Error()}),/changé/)
  assert.equal(seen.length,2)
})
test('Priorité sur le seul reçu du fil courant, sans renvoi du contenu',async()=>{
  const key=randomUUID(),address=randomUUID(),args={id:key,to:address}
  const job={key,kind:'message',phase:'accepted',project:'p',thread:'f',payload:{address,args},details:{mode:'queued_peer_busy'}}
  const store={job:()=>job,one:()=>null,getThread:thread=>({id:thread,agent:'a',target:'a',project:'p'}),
    must:table=>table==='projects'?{id:'p',settings:{bridget:true}}:{id:'a',address,kind:'contact',project:'p'},
    progress:(_,__,v)=>Object.assign(job.details,v.details)}
  const calls=[]
  const bridge={read:async(_,params)=>{
    calls.push(params)
    return {state:'applied',request_id:params.at(-1)}
  }}
  const {promoteMessage}=sessionControls(store,bridge,()=>false,()=>true)
  await assert.rejects(promoteMessage({key,thread:'autre'}))
  assert.equal(calls.length,0)
  assert.equal((await promoteMessage({key,thread:'f'})).applied,true)
  await assert.rejects(promoteMessage({key,thread:'f'}))
  assert.deepEqual(calls,[['queue','promote','--target',address,'--message',key,'--request','desktop-promote-'+key]])
  assert(!queuedMessage({...job,phase:'finished'}))
  assert(!queuedMessage({...job,details:{mode:'queued_peer_busy',turnObserved:true}}))
})
