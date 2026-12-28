import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Store} from '../main/store.mjs'
import {Actions} from '../main/actions.mjs'
import {keepOutboxDraft,stageOutbox,changeOutbox} from '../renderer/outbox.mjs'
import {sample} from './vault-witness.mjs'

test('le serveur et la file hors ligne refusent une valeur brute avant tout accès au stockage',async()=>{
  const text='Authorization: Bearer '+sample(),blocked=/\/secret/
  const noStorage=new Proxy({},{get(){throw Error('Stockage déjà atteint')}})
  assert.throws(()=>Store.prototype.draft.call(noStorage,1,1,{text}),blocked)
  await assert.rejects(Actions.prototype.send.call(noStorage,{text}),blocked)
  await assert.rejects(Actions.prototype.interruptHeld.call(noStorage,{text}),blocked)
  await assert.rejects(Actions.prototype.queueOffline.call(noStorage,{text}),blocked)
  for(const args of [{text},{answer:text}])await assert.rejects(Actions.prototype.intervene.call(noStorage,'x','guide',args),blocked)
  assert.throws(()=>keepOutboxDraft({id:'f'},text),blocked)
  await assert.rejects(stageOutbox({},text),blocked)
  await assert.rejects(changeOutbox(1,2,text),blocked)
})
test('clé, en-tête, jetons, bloc privé et valeurs répétées restent hors du texte ordinaire',async()=>{
  const {scanSecrets,guardText,marker}=await import('../renderer/secret-text.mjs')
  const short=sample().slice(0,12)
  const long='Aa7'+sample()
  const key=['s','k-',sample()].join('')
  // Le contenu témoin est aléatoire et n'est jamais une clé du poste.
  const delimiter=side=>'-----'+side+' PRIVATE KEY-----'
  const block=[delimiter('BEGIN'),long,delimiter('END')].join('\n')
  for(const [text,values]of [
    ['Voici '+key+'.',[key]],['API_KEY="'+short+'" et aussi '+short,[short]],
    ['{"password": "un exemple à espaces", "mode":"lecture"}',['un exemple à espaces']],
    ['https://moi:'+short+'@example.org/b',[short]],
    ['mot de passe : '+short,[short]],['client_secret='+short+'&suite=1',[short]],
    ['Authorization: Bearer '+long,[long]],['Token: '+short+'\n'+key,[short,key]],
    [long,[long]],[block,[block]],
  ]){
    const masked=scanSecrets(text)
    assert.equal(masked.values.length,values.length)
    for(const v of values)assert.ok(masked.values.includes(v)&&!masked.text.includes(v))
    assert.ok(masked.text.includes(marker))
    assert.doesNotThrow(()=>guardText(masked.text))
  }
  for(const value of ['Ce mot de passe est à modifier.',randomUUID(),'f'.repeat(64),'a1'.repeat(32),'scripts/commencer-une-nouvelle-session-2026.md','Découpe les fichiers, puis cite les lignes 20 à 40.']){
    assert.equal(scanSecrets(value).text,value)
  }
})

test('diffusion, détails privés et accents ne passent pas avec le texte ordinaire',async()=>{
  const {publicText}=await import('../renderer/public-text.mjs')
  const muted='Contenu masqué'
  for(const item of ['La clé existe','Garde cette clé privée','Son numéro est connu','clé','clés',
    'cle\u0301 masquée','L’identifiant du service','première ligne '+sample()+'@example.org','Tarif 9 €',
    'https://test.example/','Je travaille avec Élodie','J’ai joint ~/rapport.md','Fichier C:\\temp\\test.txt','Quota 10 %']){
    assert.equal(publicText(item,['Élodie']),muted)
  }
  assert.equal(publicText('La vérification est terminée.\nLe compte du client est prêt.'),'La vérification est terminée.\n'+muted)
  assert.equal(publicText('Nous attendons le retour du service.'),'Nous attendons le retour du service.')
})
