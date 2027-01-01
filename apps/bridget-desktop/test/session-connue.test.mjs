import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {localHost} from '../main/bridge.mjs'
import {stations} from './stations.mjs'

test('session connue du terminal, ouverture répétée sur la même conversation et contrôle du dossier au clic',async t=>{
  const [desk]=await stations(t,['atelier'])
  await desk.open()
  const {store}=desk,{bridge,commands}=desk.station.service
  const p=store.editProject(store.project(desk.dir).id,{settings:{bridget:true}})
  const other=store.project(desk.dir+'/second')
  const a={agent_id:randomUUID(),connection_id:randomUUID(),mode:'cli',agent_type:'codex',state:'busy',
    display_name:'Relecture',host:localHost,communication_project:{root:p.root,host:localHost}}
  bridge.read=async()=>[a]
  bridge.localTerminal=async()=>null
  const [row]=await commands.directory({id:p.id,terminalList:true})
  assert.equal(row.project,p.id)
  const data={kind:'contact',name:row.name,terminalHost:row.host,address:row.address,terminalAttach:true,verifiedProject:true}
  const attach=()=>commands.agent({project:p.id,data})
  a.communication_project=null
  await assert.rejects(attach(),/projet de cette session a changé/)
  a.communication_project={root:other.root,host:localHost}
  await assert.rejects(attach(),/projet de cette session a changé/)
  await assert.rejects(commands.agent({project:other.id,data:{...data,activate:true}}),/Activez Bridget/)
  assert.ok(!store.must('projects',other.id).settings.bridget)
  assert.equal(store.tree().agents.length,0)
  a.communication_project={root:p.root,host:localHost}
  const first=await attach()
  const f=store.newThread(first.id)
  store.message(f.id,'user','À conserver')
  assert.equal((await attach()).id,first.id)
  assert.equal(store.tree().agents.length,1)
  assert.equal(store.thread(f.id).messages.length,1)
  assert.equal(store.getThread(f.id).project,p.id)
})
