// Exiger la preuve de chaque étape. Une valeur absente ne vaut jamais zéro.
import assert from 'node:assert/strict'

export function checkDelays(summary,limits,expected){
  for(const [stage,limit] of Object.entries(limits)){
    const row=summary?.[stage]
    assert.ok(Number.isSafeInteger(row?.count)&&row.count>0,stage+' sans mesure')
    if(expected!==undefined)assert.equal(row.count,expected,stage+' incomplet')
    assert.equal(row.failed,0,stage+' en échec')
    assert.ok(Number.isFinite(row.p95Ms)&&row.p95Ms>=0&&Number.isFinite(row.p99Ms)&&row.p99Ms>=row.p95Ms,
      stage+' sans centiles valides')
    if(limit!=null)assert.ok(row.p95Ms<=limit,stage+' à 95 % en '+row.p95Ms+' ms, maximum '+limit+' ms')
  }
}
export const screenLimits=Object.freeze({reaction:50,visual:250,open:200,online:3000})
