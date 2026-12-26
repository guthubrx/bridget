import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../main/store.mjs'
import { readMarks,updateMark,markPicture } from '../main/marks.mjs'
import { resolveMark } from '../renderer/identity.mjs'
import { allowedRemote } from '../main/network.mjs'

const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
test('projet, groupe, agent et libellé, héritage, retrait et choix concurrents',t=>{
  const db=new Store(':memory:')
  t.after(()=>db.db.close())
  const p=db.project('/tmp/voies','/tmp/voies','Voies')
  const g=db.group(p.id,{name:'Bâti'})
  const a=db.agent(p.id,{name:'Relecture',groupId:g.id,kind:'auto'})
  const l=db.label({name:'Favoris de travail'})
  const set=(key,mark,revision=0)=>updateMark(db,{key,mark,revision})
  const get=label=>resolveMark({...db.tree(),marks:readMarks(db)},'agent',a.id,label,()=>null)
  set('project:'+p.id,{kind:'glyph',value:'Mountain',tone:'blue'})
  assert.equal(get().value,'Mountain')
  set('group:'+g.id,{kind:'mono',value:'VR',tone:'green'})
  assert.equal(get().value,'VR')
  db.setAgentLabels({agents:[a.id],add:[l.id],manual:true})
  set('label:'+l.id,{kind:'emoji',value:'🗂️'})
  assert.equal(get(l.id).value,'🗂️')
  const key='agent:'+a.id
  const saved=set(key,{kind:'logo',value:png})
  assert.equal(get(l.id).kind,'logo')
  assert.ok(!JSON.stringify(readMarks(db)).includes('base64'))
  assert.equal(markPicture(db,{key,revision:saved.revision}),png)
  assert.throws(()=>set(key,null,0),/autre/)
  set(key,null,saved.revision)
  assert.equal(get(l.id).value,'🗂️')
  assert.throws(()=>markPicture(db,{key,revision:saved.revision}))
  assert.throws(()=>set(key,{kind:'mono',value:'XX'},0))
  assert.equal(resolveMark({...db.tree(),marks:readMarks(db)},'agent',a.id,l.id,()=>'Car').kind,'emoji')
  for(const name of ['markUpdate','markPicture'])assert.ok(allowedRemote(name))
})
test('un appareil ne peut ni viser une préférence arbitraire ni enregistrer une image active',t=>{
  const db=new Store(':memory:')
  t.after(()=>db.db.close())
  const l=db.label({name:'Portes'})
  const key='label:'+l.id
  const valid={kind:'glyph',value:'Car'}
  for(const bad of ['prefs','label:absent','project:'+l.id,'__proto__:'+l.id,null])
    assert.throws(()=>updateMark(db,{key:bad,mark:valid,revision:0}))
  for(const mark of [{kind:'logo',value:'data:image/svg+xml,<svg/>'},{kind:'logo',value:png+'ab'},
    {kind:'mono',value:'ABC'},{kind:'mono',value:' '},{kind:'glyph',value:'FAUX'},
    {...valid,tone:'url()'},{kind:'emoji',value:'xx'},{kind:'emoji',value:'😇🤓'}]){
    assert.throws(()=>updateMark(db,{key,mark,revision:0}))
  }
  assert.deepEqual(readMarks(db),{})
})
