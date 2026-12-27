import { describe,it } from 'node:test'
import assert from 'node:assert/strict'
import { echoes } from '../renderer/echoes.mjs'
import { newPhrases,phrasesOf } from '../renderer/narration.mjs'

const now=Date.now(),start=now-60000
const say=(id,text,time=now-1000)=>({type:'say',id,text,time})
const work=id=>({type:'work',id,n:1,counts:{command:1}})
function synced(story){
  return {id:'fil',messages:[
    {id:1,role:'user',job:'cle',body:'Question',time:start,meta:{}},
    {id:2,role:'integration',body:'💬 Message Bridget de Bureau (id cle)\nQuestion',time:start+500,meta:{turn:'tour'}},
    {id:3,role:'event',body:'',time:start+500,meta:{turn:'tour',status:'running',steps:4,story}}
  ],jobs:[{key:'cle',kind:'message',phase:'delivered',started:start,events:[],details:{}}]}
}
const texts=rows=>rows.map(p=>p.text)

describe('phrases lues pendant le travail',()=>{
  it('attend la fin de chaque phrase, puis ne la rend qu’une fois',()=>{
    const f=synced([say(10,'Je regarde la page.')]),seen=new Set()
    const read=story=>{f.messages[2].meta.story=story;return texts(newPhrases(f,['cle'],echoes(f),seen,now))}
    assert.deepEqual(read([say(10,'Je regarde la')]),[])
    assert.deepEqual(read([say(10,'Je regarde la page.'),work(11)]),['Je regarde la page.'])
    assert.deepEqual(read([say(10,'Je regarde la page.'),work(11),say(12,'Elle est arrêtée.')]),[])
    assert.deepEqual(read([say(10,'Je regarde la page.'),work(11),say(12,'Elle est arrêtée.'),work(13)]),['Elle est arrêtée.'])
  })
  it('se rattache à la question, qui reste quand le suivi provisoire disparaît',()=>{
    const f=synced([say(10,'Une phrase.'),work(11)])
    assert.equal(phrasesOf(f,'cle',echoes(f))[0].message,2)
  })
  it('ignore ce qui précède la demande, les anciennes phrases et le code seul',()=>{
    const f=synced([say(8,'Travail précédent.',start-5000),say(9,'Phrase ancienne.',start+1),say(10,'```sh\nls\n```'),say(11,'Phrase récente.'),work(12)])
    assert.deepEqual(texts(newPhrases(f,['cle'],echoes(f),new Set(),start+95000)),['Phrase récente.'])
    assert.deepEqual(newPhrases(f,['autre'],echoes(f),new Set(),now),[])
  })
  it('lit aussi le journal des missions, sans les reçus d’intervention',()=>{
    const events=[{type:'note',seq:1,time:now,text:'Je commence.'},{type:'tool',seq:2,time:now,text:'Read'},
      {type:'note',time:now,text:'Précision transmise.'},{type:'note',seq:3,time:now,text:'Réponse finale probable.'}]
    const f={id:'fil',messages:[{id:7,role:'user',job:'m',body:'Question',meta:{}}],jobs:[{key:'m',kind:'mission',phase:'working',started:start,events,details:{}}]}
    assert.deepEqual(texts(newPhrases(f,['m'],echoes(f),new Set(),now)),['Je commence.'])
    // Le journal réel coupe un texte en deux : ni demi-phrase lue, ni réponse finale entamée.
    f.jobs[0].events=[{type:'note',seq:1,time:now,text:'La commande est finie et `'},{type:'note',seq:4,time:now,text:'date` a répondu.'},{type:'tool',seq:5,time:now,text:'Bash'},
      {type:'note',seq:6,time:now,text:'Début du bilan.'},{type:'note',seq:9,time:now,text:'Suite du bilan.'}]
    assert.deepEqual(texts(newPhrases(f,['m'],echoes(f),new Set(),now)),['La commande est finie et `date` a répondu.'])
    f.jobs[0].ended=now
    assert.deepEqual(newPhrases(f,['m'],echoes(f),new Set(),now),[])
  })
})

it('la lecture vocale se poursuit après une consigne sans répéter la phrase précédente',()=>{
  const f=synced([say(10,'Première phrase.'),work(11)]),seen=new Set()
  const read=()=>texts(newPhrases(f,['cle'],echoes(f),seen,now))
  assert.deepEqual(read(),['Première phrase.'])
  f.messages[1].meta.story=f.messages[2].meta.story
  f.messages[2].meta.story=[say(12,'Phrase suivante.'),work(13)]
  assert.deepEqual(read(),['Phrase suivante.'])
  assert.deepEqual(read(),[])
})
