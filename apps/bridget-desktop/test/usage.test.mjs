import { test } from 'node:test'
import assert from 'node:assert/strict'
import { series,totals,split,filtered,pointKey,peak } from '../renderer/stats.mjs'

const now=Date.parse('2026-01-01T04:20:00Z')/1000
const one={id:1,project:'Atelier',provider:'codex',task:'m1',model:'Un',machine:'mac',input:24,write:4,read:22,output:18,cost:.0061,at:now-86400}
const two={...one,id:2,machine:'linux',task:'m2',input:37,read:10,at:now-7200,cost:.0062}
const three={...one,id:3,project:'Études',task:null,model:'Deux',provider:'claude',at:now,cost:null}
const four={...three,id:4,task:'m3',input:1,at:now,cost:0}
const data={now,days:1,totalCost:.012,priced:true,samples:[one,two,three,four],
  byId:new Map([['m1',{link:{agent:'a',message:4}}],['m2',{link:{agent:'a'},parent:'m1'}],['m3',{link:null}]])}

test('la somme garde les mesures seules et sépare un prix nul d’un tarif inconnu',()=>{
  const all=totals(data.samples,data)
  assert.equal(all.tokens,250)
  assert.equal(all.cost,.012)
  assert.equal(all.unpriced,68)
  assert.equal(all.count,4)
  assert.equal(totals([one,two]).cost,.0061+.0062)
  assert.equal(totals([three]).cost,null)
  assert.equal(totals([three],{samples:[three],totalCost:0,priced:true}).cost,null)
  assert.equal(totals([four]).cost,0)
  assert.equal(totals([]).cost,null)
  assert.equal(totals([{...one,n:7}]).count,7)
})
test('un affichage par agent ne répartit jamais une référence incertaine',()=>{
  assert.deepEqual(filtered(data,{agent:'a'}),[one,two])
  assert.deepEqual(filtered(data,{agent:'a',excludeChildren:true}),[one])
  assert.deepEqual(filtered(data,{agent:'a',machine:'linux',project:'Atelier',provider:'codex',model:'Un'}),[two])
  assert.deepEqual(filtered(data,{agent:'a',project:'Études'}),[])
  assert.deepEqual(filtered(data,{unlinked:true}),[two,three,four])
  assert.deepEqual(filtered(data,{tasks:['m2','m2','m1']}),[one,two])
  for(const key of ['agent','provider','model','project','day','task']){
    const rows=split(data,data.samples,key)
    assert.equal(rows.reduce((n,r)=>n+r.tokens,0),250)
  }
  assert.equal(split(data,data.samples,'agent').find(r=>!r.key).tokens,113)
})
test('fenêtre glissante UTC au changement d’année, tri du pic et jours sans relevé',()=>{
  const g=series(data,data.samples)
  assert.equal(g.points.length,25)
  assert.equal(g.points[0].key,'2025-12-31T04')
  assert.equal(g.points.at(-1).key,'2026-01-01T04')
  assert.equal(g.points[1].count,0)
  assert.equal(peak(g.points,false).tokens,113)
  assert.equal(peak(g.points,true).tokens,69)
  assert.equal(peak(series(data,[three]).points,true),undefined)
  assert.deepEqual(filtered(data,{day:'2025-12-31T04'}),[one])
  assert.equal(pointKey({...data,days:7},one),'2025-12-31')
  assert.equal(series({...data,days:90},data.samples).points.length,91)
  const limited={...data,limited:true}
  assert.equal(series(limited,data.samples).points.length,2)
  assert.equal(pointKey(limited,one),'2025-12-31')
})
