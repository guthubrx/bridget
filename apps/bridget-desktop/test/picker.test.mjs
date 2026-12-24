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
