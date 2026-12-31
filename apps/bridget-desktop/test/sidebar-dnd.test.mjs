import test from 'node:test'
import assert from 'node:assert/strict'
import {
  repoBadge,labelPath,descendantsOf,containerItems,
  computeInsertList,dropZoneForFolder,computeRangeSelection
} from '../renderer/sidebar-dnd.mjs'

test('repoBadge fournit des repères courts lisibles pour les répertoires connus et génériques',()=>{
  assert.deepEqual(repoBadge({name:'73.parix'}),{badge:'73',tone:'blue'})
  assert.deepEqual(repoBadge({name:'74.parix-recherche-voirie'}),{badge:'74',tone:'emerald'})
  assert.deepEqual(repoBadge({name:'64.bridget'}),{badge:'64',tone:'indigo'})
  assert.equal(repoBadge({name:'99.mon-projet'}).badge,'99')
  assert.equal(repoBadge({name:'alpha'}).badge,'AL')
})

test('containerItems, computeInsertList, dropZoneForFolder et descendantsOf gèrent ordre exact et anti-cycle',()=>{
  const labels=[
    {id:'twinz',name:'Twinz',parent:null,sort_order:10},
    {id:'drp',name:'DRP',parent:'twinz',sort_order:1010},
    {id:'sub',name:'RGPD',parent:'drp',sort_order:1010},
    {id:'tools',name:'Tools',parent:null,sort_order:30}
  ]
  const agents=[
    {id:'a1',name:'Un',root_order:null},
    {id:'a2',name:'Deux',root_order:20},
    {id:'a3',name:'Trois',root_order:null}
  ]
  const agentLabels=[
    {agent:'a1',label:'tools',source:'t3',sort_order:10},
    {agent:'a3',label:'tools',source:'t3',sort_order:20}
  ]
  assert.equal(labelPath(labels,'sub'),'Twinz / DRP / RGPD')
  assert.deepEqual([...descendantsOf(labels,'twinz')].sort(),['drp','sub','twinz'])

  // Racine mixte : Twinz (10), agent a2 sorti entre dossiers (20), Tools (30)
  const root=containerItems({labels,agents,agentLabels},null)
  assert.deepEqual(root.map(x=>[x.kind,x.id]),[['label','twinz'],['agent','a2'],['label','tools']])

  // Insérer a2 en avant-dernière position (avant a3) dans Tools
  const toolsItems=containerItems({labels,agents,agentLabels},'tools')
  const nextTools=computeInsertList(toolsItems,[{kind:'agent',id:'a2'}],{kind:'agent',id:'a3'},'before')
  assert.deepEqual(nextTools.map(x=>x.id),['a1','a2','a3'])

  // Zones 3-tiers sur dossier fermé vs ouvert
  assert.deepEqual(dropZoneForFolder(0.1,false),{mode:'before',intoFolder:false})
  assert.deepEqual(dropZoneForFolder(0.5,false),{mode:'inside',intoFolder:true,pos:'end'})
  assert.deepEqual(dropZoneForFolder(0.9,false),{mode:'after',intoFolder:false})
  assert.deepEqual(dropZoneForFolder(0.9,true),{mode:'after',intoFolder:true,pos:'start'})
})

test('computeRangeSelection sélectionne une plage continue et respecte le mode additif',()=>{
  const vis=['a1','a2','a3','a4','a5']
  assert.deepEqual([...computeRangeSelection(vis,'a2','a4',new Set(),false)],['a2','a3','a4'])
  assert.deepEqual([...computeRangeSelection(vis,'a4','a2',new Set(['a1']),true)].sort(),['a1','a2','a3','a4'])
})

test('déposer un dossier en bas d’un dossier ouvert le place après, le centre conserve l’imbrication',()=>{
  assert.equal(dropZoneForFolder(.85,true,'label').intoFolder,false)
  assert.equal(dropZoneForFolder(.5,true,'label').intoFolder,true)
  assert.equal(dropZoneForFolder(.85,true,'agent').pos,'start')
})
