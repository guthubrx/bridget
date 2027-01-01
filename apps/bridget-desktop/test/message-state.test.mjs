import test from 'node:test'
import assert from 'node:assert/strict'
import {heldCaption,localCaption,messageCaption,messageLabel,statusNames} from '../renderer/message-state.mjs'

test('les douze phases donnent quatre états, sans confondre remise et exécution',()=>{
  const expected={
    Envoi:['prepared','emitted','accepted','delivered'],
    'En cours':['working'],Terminé:['finished','cancelled'],
    Bloqué:['unknown','decision','paused','failed','refused']
  }
  assert.deepEqual(Object.keys(statusNames).sort(),Object.values(expected).flat().sort())
  for(const [label,phases] of Object.entries(expected))for(const phase of phases){
    const j=Object.freeze({phase,details:Object.freeze({})})
    assert.equal(messageLabel(j),label)
    assert.equal(messageCaption(j).split(' · ')[0],label)
  }
  assert.equal(messageCaption({phase:'cancelled'}),'Terminé · Annulé')
  assert.equal(messageCaption({phase:'delivered',details:{receipt:'stored'}}),'Terminé · Conservé sans réveiller l’agent')
  assert.equal(messageCaption({phase:'delivered'}),'Envoi · Réponse attendue')
  assert.equal(messageCaption({phase:'accepted',details:{mode:'queued_next'}}),'Envoi · En file')
  assert.equal(messageCaption({phase:'unknown',details:{notWritten:true}}),'Bloqué · Message non transmis')
  assert.equal(messageCaption({phase:'autre'}),'Bloqué · État à vérifier')
  assert.match(messageCaption({phase:'unknown'}),/^Bloqué · Vérifiez/)
  assert.match(messageCaption({phase:'paused',details:{quotaWait:true}}),/Quota/)
})

test('la file, l’arrêt demandé et les incertitudes locales gardent une explication',()=>{
  const row={state:'held',next_choice:{after:'a'}}
  assert.equal(heldCaption(row),'Envoi · En file')
  const pending={...row,next_choice:{pendingTask:'t'}}
  assert.match(heldCaption(pending),/Envoi automatique/)
  assert.match(heldCaption({...pending,note:'À vérifier'}),/Bloqué/)
  assert.match(heldCaption({...pending,state:'sending'}),/Vérification/)
  assert.equal(heldCaption(row,{id:'a',mission:true}),'Envoi · Nouveau modèle après la réponse')
  assert.equal(heldCaption(row,{id:'a',requested:true}),'Envoi · Arrêt demandé')
  assert.equal(heldCaption({state:'unknown'}),'Bloqué · Remise à vérifier')
  assert.equal(heldCaption({...row,note:'Pièce absente'}),'Bloqué · Pièce absente')
  assert.equal(localCaption({}),'Envoi · Hors connexion')
  assert.equal(localCaption({attempted:true}),'Bloqué · Remise à vérifier')
  assert.equal(localCaption({review:true}),'Bloqué · Vérifiez le destinataire')
})

test('une mission acceptée sans démarrage observé ne prétend pas travailler',()=>{
  const j={kind:'mission',phase:'working',details:{steps:0,next:1881},events:[]}
  assert.equal(messageCaption(j),'Démarrage à confirmer')
  j.details.journalUnavailable=true
  assert.equal(messageCaption(j),'Suivi indisponible')
  j.details.journalUnavailable=false
  j.details.turnObserved=true
  assert.equal(messageCaption(j),'En cours')
  j.details.turnObserved=false
  j.details.steps=1
  assert.equal(messageCaption(j),'En cours')
  j.phase='finished'
  assert.equal(messageCaption(j),'Terminé')
})

test('la prise en charge et le départ de la mission ont des états distincts',()=>{
  assert.equal(messageCaption({kind:'mission',phase:'accepted'}),'Démarrage en attente')
  assert.equal(messageCaption({kind:'mission',phase:'cancelled'}),'Arrêt confirmé')
  assert.equal(messageCaption({kind:'mission',phase:'working',details:{turnObserved:true}}),'En cours')
})

test('continuité 380 : le motif d’attente et les dates confirmées restent visibles',()=>{
  const job={phase:'paused',details:{quotaWait:true,resumesAt:Math.floor(Date.now()/1000)+3600}}
  assert.match(messageCaption(job),/Reprise prévue/)
  job.details.resumesAt=0
  assert.doesNotMatch(messageCaption(job),/Reprise prévue/)
  assert.match(heldCaption({agentMail:{}},{queueOnly:true}),/fin du tour/)
  assert.match(heldCaption({agentMail:{},steer_id:'tentative'},{}),/Rappel non transmis/)
})

test('Une mission peut attendre ses sous-agents ou seulement le rapport du poste',()=>{
  const j={kind:'mission',phase:'working',details:{waiting:true,receipt:'waiting_for_children'}}
  assert.equal(messageLabel(j),'Sous-agents en cours')
  j.details.receipt='result_available'
  assert.equal(messageLabel(j),'Finalisation de la mission')
  j.phase='finished'
  assert.equal(messageLabel(j),'Terminé')
})

test('Le dialogue direct distingue remise, activité, fin du tour et réception de la réponse',()=>{
  const j={kind:'message',phase:'delivered',details:{receipt:'recu'}}
  assert.equal(messageCaption(j),'Remis · Réponse attendue')
  j.details.turnObserved=true
  assert.equal(messageCaption(j),'En cours')
  j.details.turnEnded=true
  assert.equal(messageCaption(j),'Tour terminé · Réponse attendue')
  j.phase='finished'
  assert.equal(messageCaption(j),'Terminé')
  assert.equal(messageCaption({...j,phase:'delivered',details:{receipt:'stored',turnObserved:true}}),'Terminé · Conservé sans réveiller l’agent')
  assert.equal(messageCaption({...j,phase:'accepted',details:{steps:3}}),'En cours')
  assert.equal(messageCaption({...j,phase:'accepted',details:{},events:[{type:'note',text:'Information du poste'}]}),'Envoi')
})

test('Le compteur des missions sépare activité, attente et historique',async()=>{
  const {branchSummary}=await import('../renderer/contact-history.mjs')
  const rows=Array.from({length:37},(_,i)=>({phase:i<4?'working':i<27?'finished':i<36?'cancelled':'failed'}))
  assert.equal(branchSummary(rows),'Sous-agents · 4 missions en cours · 33 dans l’historique')
  assert.equal(branchSummary(rows.slice(4)),'Sous-agents · 33 missions dans l’historique')
  assert.equal(branchSummary([{phase:'working'},{phase:'accepted'},{phase:'paused'},{phase:'unknown'}]),
    'Sous-agents · 1 mission en cours · 1 en attente · 1 en pause · 1 à vérifier')
})
