import test from 'node:test'
import assert from 'node:assert/strict'
import {localDictation,sharedSpeech} from '../main/voix-mac.mjs'

test('Voix garde la voix commune sauf choix explicite et libère la présence',async()=>{
  const calls=[]
  const reader=sharedSpeech({ouvrir(name){
    assert.equal(name,'Bridget')
    return {synthetiser:(...args)=>calls.push(args),fermer:()=>calls.push('fin')}
  }})
  assert.deepEqual(calls,[])
  await reader.speak('Bonjour','')
  await reader.speak('Bonsoir','kyutai:cosette')
  await reader.close()
  assert.deepEqual(calls,[['Bonjour',{}],['Bonsoir',{voice:'kyutai:cosette'}],'fin'])
  assert.equal(sharedSpeech(null),null)
})

test('la dictée demande le premier énoncé corrigé puis ferme la session',async()=>{
  const order=[]
  const mic=localDictation({ouvrir(name){
    assert.equal(name,'Bridget')
    return {
      async diagnostic(){order.push('stt')},
      async capturer({signal,gesteUtilisateur,surBloc}){
        assert.equal(gesteUtilisateur,true)
        await surBloc(0)
        assert.equal(signal.aborted,false)
        await surBloc(1)
        assert.equal(signal.aborted,true)
        await surBloc(2)
      },
      async envoyer(block){
        order.push(block)
        return block?[{type:'parole_fin',texte:' Bonjour. ',brut:'bonjour'}]:[{type:'parole_debut'}]
      },
      async fermer(){order.push('fin')}
    }
  }})
  await assert.rejects(mic.listen(()=>false))
  const answer=mic.listen(()=>true)
  await assert.rejects(mic.listen(()=>true))
  assert.equal(await answer,'Bonjour.')
  assert.deepEqual(order,['stt',0,1,'fin'])
})

test('annuler pendant la préparation ou la transcription ne rend aucun texte',async()=>{
  for(const phase of ['preparer','envoyer']){
    let closed=0,opened=0
    const mic=localDictation({ouvrir:()=>({
      async diagnostic(){if(phase==='preparer')mic.cancel()},
      async capturer({surBloc}){opened++;await surBloc(0)},
      async envoyer(){mic.cancel();return [{type:'parole_fin',texte:'annulé'}]},
      async fermer(){closed++}
    })})
    assert.equal(await mic.listen(()=>true),'')
    assert.equal(closed,1)
    assert.equal(opened,phase==='preparer'?0:1)
  }
})
