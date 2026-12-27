import assert from 'node:assert/strict'
import { test } from 'node:test'
import { single,parseBoard,serializeBoard,place,leaves,activeRef,remove,lookup,openThread } from '../renderer/board.mjs'
import { locationOf,excerpt,quoteText } from '../renderer/code-text.mjs'
import { prose } from '../renderer/prose.mjs'

test('un fichier ne masque pas un fil homonyme et ne conserve ni source ni HTML',()=>{
  const t={post:'atelier',id:'essai'}
  const file={...t,kind:'file',path:'exemple/a.js',line:9,text:'à ne pas conserver'}
  const board=place(single(t),file,0,'right')
  assert.equal(leaves(board).length,2)
  assert.equal(activeRef(board).kind,'file')
  assert.equal(lookup(board,{...file,line:88}).index,1)
  assert.ok(!serializeBoard(board).includes('conserver'))
  assert.deepEqual(parseBoard(serializeBoard(board)),board)
  assert.throws(()=>remove(board,0,0))
  assert.throws(()=>place(single(t),{...file,kind:'inconnu'},0,'left'))
  assert.throws(()=>place(single(t),{...file,path:'../ailleurs'},0,'left'))
})
test('un lien dans un message ne donne pas de droit sur un autre projet',()=>{
  assert.deepEqual(locationOf('file:///test/A%20B/sources/f.ts#L17','/test/A B'),{path:'sources/f.ts',line:17})
  assert.deepEqual(locationOf('./lib/e.js:8:12','/local'),{path:'lib/e.js',line:8})
  assert.deepEqual(locationOf('/local/mon code.js:2','/local'),{path:'mon code.js',line:2})
  assert.equal(locationOf('https://host/name.js','/local'),null)
  for(const name of ['file://machine/local/test','/local2/a','/local/../c','a%2f..%2fb','d\\q','//hôte/f','a/.env','/local/%2eh/cle','f\u202etxt']){
    assert.equal(locationOf(name,'/local'),null,name)
  }
  assert.match(prose('[source](lib/e.js:8)'),/data-act="sourcePath"/)
  assert.match(prose('['+'source](</local/avec espace.js:3>)'),/data-act="sourcePath"/)
  assert.match(prose(String.fromCharCode(96)+'lib/index.mjs:4'+String.fromCharCode(96)),/data-act="sourcePath"/)
  assert.doesNotMatch(prose('du texte seul ou un nombre 4.12'),/sourcePath/)
  assert.match(prose('~~~mermaid\nflowchart LR\nA-->B\n~~~'),/data-render="mermaid"/)
  assert.doesNotMatch(prose('~~~html\n<button>Test'),/data-render="html"/)
})
test('la citation borne le texte sans tronquer une ligne ou laisser fermer son bloc',()=>{
  const lines=['source','a','    b  ','c','suite']
  assert.equal(excerpt(lines,3,2),'a\n    b  ')
  assert.throws(()=>excerpt(lines,1,7))
  const meta={post:'atelier',project:'Guide',path:'page.js',revision:'ac97447ad11a'}
  const q=quoteText(meta,lines,2,3)
  for(const p of ['atelier','Guide','page.js','ac97447a','2 à 3','a\n    b  '])assert.ok(q.includes(p))
  assert.throws(()=>quoteText(meta,['x'.repeat(160000)],1,1))
  assert.match(quoteText(meta,['~'.repeat(5)],1,1),/\n~{6,}/)
})

test('la colonne de gauche rouvre le bon fil sans fermer un fichier sélectionné',()=>{
  const a={post:'atelier',id:'a'},b={...a,id:'b'},c={...a,id:'c'}
  const file={...a,kind:'file',thread:b.id,path:'studio.mjs',line:1}
  const board=place(place(single(a),b,0,'right'),file,1,'bottom')
  assert.deepEqual(activeRef(openThread(board,a,b)),a)
  assert.deepEqual(activeRef(openThread(board,b,b,true)),file)
  const next=openThread(board,c,b)
  assert.deepEqual(activeRef(next),c)
  assert.ok(lookup(next,a)&&lookup(next,file)&&!lookup(next,b))
  assert.equal(activeRef(parseBoard(serializeBoard(board))).thread,b.id)
  const away=openThread(place(single({...a,post:'autre'}),file,0,'right'),c,b)
  assert.ok(lookup(away,file)&&lookup(away,c))
})

test('images et pages citées sont consultables, sans navigation native',()=>{
  const text=prose('[Image 1](</dossier avec espaces/plan.png>) · [Page](file:///exemple.html)')
  assert.equal((text.match(/data-act="sourcePath"/g)||[]).length,2)
  assert.doesNotMatch(text,/href=|fichier local/)
})

test('un aperçu garde la référence du visuel et refuse les chemins ambigus',async()=>{
  const {visualPath}=await import('../renderer/code-text.mjs')
  const t={post:'atelier',id:'essai'}
  assert.equal(visualPath('file:///projet/nom%20court.png','/projet'),'nom court.png')
  assert.equal(visualPath('/images/maquette.html','/projet'),'/images/maquette.html')
  for(const path of ['/projet/../plan.png','//autre/exemple.html','/secrets/.cache/a.png','https://site/a.jpg','/hors/secret.txt']){
    assert.equal(visualPath(path,'/projet'),null)
    assert.throws(()=>place(single(t),{...t,kind:'visual',path},0,'right'))
  }
  const b=place(single(t),{...t,kind:'visual',path:'/images/a.png',text:'privé'},0,'right')
  assert.deepEqual(parseBoard(serializeBoard(b)),b)
  assert.ok(!serializeBoard(b).includes('privé'))
})
