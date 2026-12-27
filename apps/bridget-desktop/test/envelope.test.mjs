import test from 'node:test'
import assert from 'node:assert/strict'
import { publicationNotice,readEnvelope,relayTarget,withoutNotice,withoutRelay } from '../renderer/envelope.mjs'

const id='11111111-2222-4333-8444-555555555555'
const technical=/accusé de réception|Réponds dans ce tour|bridget_thread|relayée par Bridget|reply=no/

test('la consigne destinée à l’agent disparaît, quelle que soit sa formulation',()=>{
  for(const notice of ['Pas d\'accusé de réception (« bien reçu »). Agis si demandé. Pour répondre à l\'expéditeur, fais un nouvel envoi Bridget.',
    'Pas d’accusé de réception : une formulation future.']){
    const e=readEnvelope('💬 Message Bridget de Pilote DOT ('+id+') (id x-1, reply=no) :\n\nLe plan est prêt.\n\n'+notice)
    assert.deepEqual(e,{type:'message',title:'Pilote DOT',kind:'Message',text:'Le plan est prêt.'})
  }
})

test('une phrase semblable au milieu du texte reste visible',()=>{
  const body='Pas d\'accusé de réception hier.\n\nPeux-tu vérifier ?'
  assert.equal(withoutNotice(body),body)
})

test('la réponse d’un autre agent perd son en-tête de relais',()=>{
  const reply='↪ Réponse à '+id+' (relayée par Bridget) :\n\n**Oui**, tu peux livrer.'
  const e=readEnvelope('💬 Message Bridget de voice ('+id+') (id t3-1, reply=no) :\n\n'+reply+'\n\nPas d\'accusé de réception (« bien reçu »).')
  assert.equal(e.text,'**Oui**, tu peux livrer.')
  assert.equal(relayTarget(reply),id)
  assert.equal(relayTarget('Une réponse ordinaire'),null)
  assert.equal(withoutRelay(reply),'**Oui**, tu peux livrer.')
})

test('fil partagé, réveil et lot deviennent lisibles',()=>{
  const thread=readEnvelope('🧵 Sollicitation Bridget dans le fil '+id+' (nouveautés jusqu\'à 12, id n:1) :\n\nTitre du fil Bridget : "D3D | Ville \\"physique\\""\n\nSollicitation dans le fil '+id+', nouveautés jusqu\'à 12. Lis avec bridget_thread.\n\nConsulte ce fil avec l\'outil bridget_thread (read, puis ack).')
  assert.equal(thread.title,'D3D | Ville "physique"')
  const wake=readEnvelope('💬 Message Bridget de bridget (id wake:a:1, reply=no) :\n\nRéveil programmé par '+id+' (contrôle)\nRelire la file.\n\nPas d\'accusé de réception (« bien reçu »).')
  assert.deepEqual([wake.title,wake.text],['Réveil programmé','Relire la file.'])
  const batch=readEnvelope('📥 2 messages Bridget groupés dans ce tour (reply=no) :\n\n── 1/2 — de ★ Pilote ('+id+') (id a) ──\nUn\n\n── 2/2 — de Sol ('+id+') (id b) ──\n↪ Réponse à '+id+' (relayée par Bridget) :\n\nDeux\n\nPas d\'accusé de réception (« bien reçu »).')
  assert.deepEqual(batch.members,[{title:'Pilote',text:'Un'},{title:'Sol',text:'Deux'}])
  for(const e of [thread,wake,batch])assert.doesNotMatch(e.text+e.title,technical)
})

test('un texte inconnu n’est jamais réinterprété',()=>{
  assert.equal(readEnvelope('Bonjour, message Bridget de rien'),null)
  assert.equal(readEnvelope('📥 3 messages Bridget groupés dans ce tour (reply=no) :\n\nincomplet'),null)
})

test('seule une notification de suivi GitHub issue du serveur prend le libellé de suivi',()=>{
  const body='Update on pull request #82 (https://github.com/guthubrx/bridget/pull/82), which T3 Code is watching for you:\n- All 8 checks passed on 97924eb.'
  const m={role:'agent',meta:{source:'server',origin:'t3'},body}
  assert.deepEqual(publicationNotice(m),{title:'Suivi GitHub',summary:'bridget · PR nº 82 · Contrôles réussis'})
  for(const changed of [{role:'user'},{meta:{source:'desktop'}},{body:'Citation '+body},{body:body.replace('/82)','/83)')}])
    assert.equal(publicationNotice({...m,...changed}),null)
  assert.doesNotMatch(publicationNotice({...m,body:body.split('\n')[0]}).summary,/réussis/)
})
