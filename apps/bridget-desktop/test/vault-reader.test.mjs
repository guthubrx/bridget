import test from 'node:test'
import assert from 'node:assert/strict'
import { symlinkSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { present,witness,sample } from './vault-witness.mjs'
import { Keeper } from '../main/vault-reader.mjs'

test('Coffre temporaire, lecture réutilisée, ajout consenti et conflit avec un autre éditeur',{skip:!present},async t=>{
  const w=witness()
  const open=()=>new Keeper(w.root)
  const keeper=open()
  t.after(async()=>{await keeper.close();w.clean()})
  await keeper.open(w.file,w.password)
  assert.deepEqual(keeper.names,['Test libre/Compte exemple'])
  const read=async (name,s)=>{
    const bytes=await keeper.read(name)
    try{assert.ok(bytes.equals(Buffer.from(s)))}finally{bytes.fill(0)}
  }
  await read(keeper.names[0],w.key)
  await read(keeper.names[0],w.key)
  for(const name of ['Compte exemple','Autre\nquit','-p','"abc"','A\\B'])await assert.rejects(keeper.read(name))
  const initial=readFileSync(w.file)
  for(const name of ['-Z','Test libre/Compte exemple','A\nquit','Test libre','..','invalide"'])await assert.rejects(keeper.add(name,w.other))
  await assert.rejects(keeper.add('Ne pas ajouter','a\nquit'))
  assert.ok(initial.equals(readFileSync(w.file)))
  await keeper.add('Deuxième compte',w.other)
  await read('Deuxième compte',w.other)
  assert.ok(!initial.equals(readFileSync(w.file)))
  await assert.rejects(keeper.add('Deuxième compte',sample()))
  w.clear(w.root)
  w.edit('Création concurrente')
  const changed=readFileSync(w.file)
  await assert.rejects(keeper.add('Jamais écrit',w.key),/changé/)
  assert.ok(changed.equals(readFileSync(w.file)))
  await assert.rejects(keeper.read(keeper.names[0]))
  await keeper.close()
  const next=open()
  try{
    await next.open(w.file,w.password)
    assert.ok(next.names.includes('Deuxième compte'))
    assert.ok(!next.names.includes('Jamais écrit'))
  }finally{await next.close()}
  assert.ok(!readdirSync(w.root).some(n=>n.startsWith('session-')))
  w.clear(w.root)
})
test('Coffre, mauvais mot de passe, lien symbolique et commandes multiples refusés',{skip:!present},async t=>{
  const w=witness()
  t.after(w.clean)
  const link=join(w.root,'lien.kdbx')
  symlinkSync(w.file,link)
  for(const [file,password] of [[link,w.password],[w.file,w.password+'\nquit'],[w.file,sample()]]){
    const reader=new Keeper(w.root)
    try{
      await assert.rejects(reader.open(file,password),e=>!e.message.includes(password)&&!e.message.includes(w.root))
      assert.equal(reader.names.length,0)
    }finally{await reader.close()}
  }
  w.clear(w.root)
})

test('un lecteur interrompu ne laisse pas sa copie, une session vivante et les fichiers inconnus restent intacts',{skip:!present},async t=>{
  const w=witness()
  const {mkdirSync,writeFileSync,copyFileSync,existsSync}=await import('node:fs')
  const keeper=new Keeper(w.root),second=new Keeper(w.root)
  t.after(async()=>{await keeper.close();await second.close();w.clean()})
  await keeper.open(w.file,w.password)
  const [live]=readdirSync(w.root).filter(n=>n.startsWith('session-'))
  const clone=join(w.root,'session-12345678')
  const unknown=join(w.root,'session-conserver')
  for(const path of [clone,unknown])mkdirSync(path,{mode:0o700})
  const name='f'.repeat(32)+'.kdbx'
  copyFileSync(w.file,join(clone,name))
  writeFileSync(join(clone,'.bridget-session'),'bridget-v1\n'+name,{mode:0o600})
  writeFileSync(join(unknown,'conserver'),'indépendant')
  await second.open(w.file,w.password)
  assert.ok(existsSync(join(w.root,live)))
  assert.ok(existsSync(join(unknown,'conserver')))
  assert.ok(!existsSync(clone))
  const value=await keeper.read(keeper.names[0])
  try{assert.ok(value.equals(Buffer.from(w.key)))}finally{value.fill(0)}
})
test('un verrouillage avant accord de publication conserve le fichier chiffré intact',{skip:!present},async t=>{
  const w=witness(),keeper=new Keeper(w.root)
  t.after(async()=>{await keeper.close();w.clean()})
  await keeper.open(w.file,w.password)
  const before=readFileSync(w.file)
  await assert.rejects(keeper.add('Interrompu',w.other,()=>false))
  await keeper.close()
  assert.ok(readFileSync(w.file).equals(before))
})
