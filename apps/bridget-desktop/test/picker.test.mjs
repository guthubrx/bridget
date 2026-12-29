import {manualModel} from '../renderer/model-confirmation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Le sélecteur dépend de la page. Ses règles de tri se vérifient sans elle.
const source=readFileSync(new URL('../renderer/picker.mjs',import.meta.url),'utf8')
const part=(from,to)=>source.slice(source.indexOf(from),source.indexOf(to))
const {modelLabel,modelChoice,modelFamilies}=await import('data:text/javascript,'+encodeURIComponent(
  part('export function modelLabel','function choose(')))
const rows=(engine,models)=>models.map(([model,...efforts])=>({engine,model,efforts,disabled:false,exhausted:false}))
const shown=(engine,models)=>modelFamilies(rows(engine,models),engine).filter(m=>m.recent).map(m=>m.label)

test('seul le modèle le plus récent de chaque famille est proposé d’emblée',()=>{
  assert.deepEqual(shown('claude',[['claude-opus-5-5'],['claude-opus-5-6'],['claude-opus-5'],['claude-sonnet-5-6'],['claude-sonnet-5-5'],['claude-haiku-5-5'],['claude-fable-5-2'],['sonnet'],['glm-5.4']]).sort(),
    ['Claude Fable 5.2','Claude Haiku 5.5','Claude Opus 5.6','Claude Sonnet 5.6'])
  assert.deepEqual(shown('codex',[['gpt-6-astra'],['gpt-6.2-astra'],['gpt-6.3-astra'],['gpt-6-sol'],['gpt-6.1-sol'],['gpt-6.2-sol'],['gpt-6.1-terra'],['gpt-5.6-luna'],['gpt-6-luna']]),
    ['GPT-6.3 Astra','GPT-6.2 Sol','GPT-6.1 Terra','GPT-6 Luna'])
  assert.deepEqual(shown('cursor',[['auto'],['composer-2.5']]),['Composer 2.5'])
  assert.deepEqual(shown('cursor',[['auto']]),['Auto'],'un moteur sans version garde son modèle')
})
test('les variantes d’effort d’Antigravity forment un seul modèle',()=>{
  const list=modelFamilies(rows('antigravity',[['gemini-4-neon-high'],['gemini-4-neon-low'],['gemini-4-neon-xhigh'],['gemini-4-carbon-medium'],['claude-opus-5-5-high'],['gemini-helium-high'],['gemini-pro-orchestrator']]),'antigravity')
  assert.deepEqual(list.filter(m=>m.recent).map(m=>m.label),['Gemini 4 Carbon','Gemini 4 Neon'])
  assert.deepEqual([...list.find(m=>m.name==='gemini-4-neon').levels],[['high','gemini-4-neon-high'],['low','gemini-4-neon-low'],['xhigh','gemini-4-neon-xhigh']])
  assert.deepEqual(modelChoice({model:'gemini-4-neon-xhigh',effort:''}),{name:'gemini-4-neon',effort:'xhigh'})
  assert.deepEqual(modelChoice({model:'gpt-6.3-astra',effort:'ultra'}),{name:'gpt-6.3-astra',effort:'ultra'})
})
test('les niveaux de tous les comptes sont réunis et un modèle épuisé le dit',()=>{
  const [a,b]=rows('codex',[['gpt-6.2-sol','high'],['gpt-6.2-sol','low','ultra']])
  assert.deepEqual([...modelFamilies([a,b],'codex')[0].levels.keys()],['high','low','ultra'])
  assert.equal(modelFamilies([{...a,exhausted:true},b],'codex')[0].state,'')
  assert.equal(modelFamilies([{...a,exhausted:true},{...b,disabled:true}],'codex')[0].state,'Quota épuisé')
  assert.equal(modelLabel('claude-opus-5-6'),'Claude Opus 5.6')
})

test('un clic explicite confirme le modèle pour le fil même sans machine imposée',async()=>{
  const {missionArgs,bridgeProblem}=await import('../main/bridge.mjs')
  const {choose,deltas}=await import('data:text/javascript,'+encodeURIComponent(
    part('const axes=','const choice=')+'const manualModel='+JSON.stringify(manualModel)+';'+part('function deltas','export function allowance')+
    part('export function modelLabel','const rights=')+'export {choose,deltas}'))
  const base={root:'/projet',text:'Question',head:'1'.repeat(40),key:'essai'}
  for(const [engine,model] of [['codex','gpt-6.3-astra'],['claude','claude-opus-5-6'],['claude','claude-fable-5-2'],['antigravity','gemini-4-neon-high']]){
    const all=rows(engine,[[model,'high']])
    const [m]=modelFamilies(all,engine)
    const previous={engine,model,effort:'high',workspace:'worktree',access:'edit'}
    const selected=choose(m,'high',previous,true)
    const saved=deltas(selected,previous)
    assert.equal(saved.model,model)
    assert.equal(saved.engine,engine)
    const args=missionArgs(base,{...previous,...saved},all)
    assert.equal(args.pin?.model,model)
    const costly=all.map(m=>({...m,tier:'S'}))
    assert.equal(missionArgs(base,previous,costly).pin.model,model)
    assert.equal(missionArgs(base,{...previous,...saved},costly).pin.model,model)
    assert.ok(args.pin.strict&&args.pin.reason.length>=12&&args.pin.reason.length<=240)
    assert.equal(args.pin.machine_id,undefined)
    assert.equal(args.machine_id,undefined)
    assert.equal(args.workspace.strategy,'worktree')
    assert.equal(args.quota_fallback_authorized,false)
    assert.equal(missionArgs(base,previous,all).pin.model,model)
    assert.equal(choose(m,'high',previous).reason,'')
    assert.equal(choose(m,'high',selected).reason,selected.reason)
  }
  const msg=bridgeProblem('bridget_auto_delegate : le modèle privé est de classe S, la plus coûteuse en quota. pin secret','invalid_arguments')
  assert.match(msg,/sélecteur/)
  assert.doesNotMatch(msg,/secret|privé|pin|bridget_auto/)
  assert.doesNotMatch(bridgeProblem('autre refus','invalid_arguments'),/sélecteur/)
})

test('service363 Fast dépend du modèle, du compte, du poste et de l’effort exacts',async()=>{
  const {fastTier}=await import('../renderer/subscriptions.mjs')
  const choice={engine:'codex',model:'m',effort:'high',account:'a',machine:'mac'}
  const source={...choice,efforts:['high'],services:['priority']}
  assert.equal(fastTier([source],choice),'priority')
  assert.equal(fastTier([{...source,services:['fast']}],choice),'fast')
  assert.equal(fastTier([source],{}),'')
  for(const delta of [{disabled:true},{ended:true},{exhausted:true},{stale:true},{services:['other']},
    {engine:'autre'},{model:'n'},{account:'b'},{machine:'distant'},{efforts:['low']}]){
    assert.equal(fastTier([{...source,...delta}],choice),'',JSON.stringify(delta))
  }
})
