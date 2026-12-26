import test from 'node:test'
import assert from 'node:assert/strict'
import { single,leaves,place,activate,remove,selection,parseBoard,neighbour,resize,serializeBoard,replaceCurrent } from '../renderer/board.mjs'

const a={post:'mac',id:'f1'},b={post:'mac',id:'f2'},c={post:'serveur',id:'f1'},d={post:'mac',id:'f4'}
test('mêmes identifiants sur deux postes, quatre zones, navigation et refus sans mutation',()=>{
  let board=single(a)
  board=place(board,b,0,'right')
  board=place(board,c,0,'bottom')
  board=place(board,d,2,'bottom')
  assert.deepEqual(leaves(board).map(selection),[a,c,b,d])
  assert.equal(neighbour(board,'left'),1)
  assert.equal(neighbour(board,'up'),2)
  assert.equal(neighbour(board,'right'),3)
  assert.throws(()=>place(board,{post:'mac',id:'f5'},1,'bottom'),/quatre/)
  assert.deepEqual(leaves(board).map(selection),[a,c,b,d])
  assert.deepEqual(parseBoard(serializeBoard(board)),board)
  const updated=resize(board,'',90)
  assert.equal(updated.root.ratio,75)
  assert.equal(board.root.ratio,50)
})
test('un dépôt au centre déplace un onglet et la fermeture ramène le bon fil',()=>{
  let x=place(single(a),b,0,'right')
  x=place(x,c,1,'center')
  assert.equal(x.focus,1)
  assert.deepEqual(selection(leaves(x)[1]),c)
  x=place(x,b,0,'center')
  assert.deepEqual(leaves(x).map(l=>l.tabs),[[a,b],[c]])
  x=activate(x,0,0)
  x=place(x,c,0,'left')
  assert.deepEqual(leaves(x).map(l=>l.tabs),[[c],[a,b]])
  x=remove(x,0,0)
  assert.equal(leaves(x).length,1)
  x=remove(x,0,0)
  assert.deepEqual(x,single(b))
  assert.throws(()=>remove(x,0,0),/dernier/)
})
test('un clic simple recentre le fil ouvert au lieu de le dupliquer',()=>{
  const x=place(single(a),b,0,'top')
  assert.deepEqual(replaceCurrent(x,a),activate(x,1))
  assert.deepEqual(leaves(replaceCurrent(x,c)).map(selection),[c,a])
  assert.deepEqual(place(x,b,0,'right'),x)
})
test('les dispositions ne conservent ni texte ni modèle et refusent les structures altérées',()=>{
  assert.equal(serializeBoard(single({...a,draft:'privé'})).includes('privé'),false)
  for(const x of ['{}','null','[',JSON.stringify({focus:0,root:{tabs:[a,a],index:0}}),JSON.stringify({focus:4,root:{tabs:[a],index:0}})]){
    assert.equal(parseBoard(x),null)
  }
  assert.equal(parseBoard('x'.repeat(65000)),null)
})
