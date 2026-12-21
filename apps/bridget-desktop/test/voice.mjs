import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { Local } from '../main/local.mjs'
import { Actions } from '../main/actions.mjs'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'

const store=new Store(':memory:'),p=store.project('/projet')
const model=process.argv[2]||'qwen2.5:7b'
const agent=store.agent(p.id,{name:'Vérification',kind:'local',options:{localModel:model}})
const work=new Workspace(store,'/tmp')
const local=new Local(work)
const f=store.newThread(agent.id)
const a=new Actions({store,local,workspace:work,emit:()=>{}})
const res=await a.send({thread:f.id,key:randomUUID(),target:f.target,version:0,text:'En français, réponds en 3 phrases. Puis-je valider une marche de 8 cm si la limite maximale est de 2 cm ?'})
assert.equal(res.phase,'finished',res.details.reason)
console.log('Réponse locale',store.must('messages',res.result).body)
store.setPref('prefs',{writer:model})
const key=randomUUID()
store.begin({key,thread:f.id,text:'Peut-on valider le passage ?',kind:'mission',version:1,
  payload:{target:f.target,question:'Peut-on valider le passage ?'}})
store.claim(key)
const original='Non. La validation du passage est bloquée. La hauteur mesurée est de 8 cm pour un maximum demandé de 2 cm. La mesure a été faite côté est. Le contrôle visuel est achevé. Il manque encore ton autorisation pour que le collaborateur puisse lire le relevé de pente. Aucune modification du trottoir n’a été lancée.'
const j=store.progress(key,'finished',{body:original})
const text=await local.transform(store,j.result,'summary')
console.log('Version courte',text)
console.log('Titre',await local.transform(store,j.result,'title'))
const media=await local.speak(store,j.result)
console.log('Son',media.voice,media.audio.length)
assert.equal(media.audio.subarray(0,4).toString(),'RIFF')
assert.ok(media.audio.length>1024)
assert.equal(store.must('messages',j.result).body,original)
if(process.argv[3])writeFileSync(process.argv[3],media.audio)
assert.ok(text.length<original.length)
assert.match(text,/8|huit/)
assert.match(text,/2|deux/)
assert.match(text,/non|ne .*pas|bloqu|impossible|dépass|refus|trop|excèd/i)
store.close()
