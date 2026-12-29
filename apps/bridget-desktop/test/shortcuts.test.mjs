import test from 'node:test'
import assert from 'node:assert/strict'
import {keyboardAction,shortcuts,shortcutHint,immediateGesture} from '../renderer/shortcuts.mjs'
import {submissionEnvelope} from '../renderer/envelope.mjs'

test('Entrée garde la file, Commande + Entrée interrompt, la saisie garde ses touches',()=>{
  const send={key:'Enter'},now={...send,metaKey:true}
  assert.equal(keyboardAction(send),'send')
  assert.equal(keyboardAction(now),'sendNow')
  for(const e of [{...send,shiftKey:true},{...now,isComposing:true},{...now,keyCode:229},
    {...now,ctrlKey:true},{...now,altKey:true},{...now,defaultPrevented:true},{...now,key:'a'}])
    assert.equal(keyboardAction(e),undefined)
  assert.equal(keyboardAction(now,{sendNow:'off'}),undefined)
  assert.equal(keyboardAction({...send,ctrlKey:true},{sendNow:'ctrl'}),'sendNow')
  assert.equal(shortcutHint('sendNow',{sendNow:'off'}),'')
  assert.throws(()=>shortcuts({sendNow:'enter'}),/différent/)
  assert.throws(()=>shortcuts({send:'autre'}),/différent/)
})

test('Un envoi normal ne peut pas valoir preuve d’une interruption',()=>{
  const ordinary={key:'k',text:'Question'}
  const priority={...ordinary,immediate:{control:'a',stopMission:true}}
  assert.notEqual(submissionEnvelope('send',ordinary),submissionEnvelope('send',priority))
  assert.equal(immediateGesture('send',ordinary),false)
  assert.equal(immediateGesture('send',priority),true)
  assert.equal(immediateGesture('held',{operation:'interrupt',expected:{control:'a'}}),true)
  assert.equal(immediateGesture('held',{operation:'remove'}),false)
})
