import { withoutRelay } from './envelope.mjs'

// Une phrase est terminée quand l'agent est passé à la suite. La dernière reste
// de côté : elle peut encore s'allonger, ou devenir la réponse finale.
const FRESH=90000
const spoken=text=>withoutRelay(String(text||'')).trim()
const readable=text=>/\p{L}/u.test(text.replace(/```[\s\S]*?(?:```|$)/g,''))

// Le journal d'une mission coupe parfois un texte en plusieurs notes, jusqu'au
// milieu d'une phrase. Sans opération entre elles, c'est un seul texte.
export function wholeNotes(events=[]){
  const rows=[]
  for(const e of events||[]){
    const last=rows.at(-1)
    if(e.type==='note'&&e.seq!=null&&last?.type==='note'&&last.seq!=null)
      rows[rows.length-1]={...last,text:last.text+(/[.!?…:]$/.test(last.text)?'\n':'')+e.text}
    else rows.push(e)
  }
  return rows
}

// Les phrases écrites pendant le travail lancé par cette demande. L'identifiant
// rendu est celui de la question : contrairement au suivi provisoire, elle ne
// disparaît pas quand la réponse arrive.
export function phrasesOf(f,key,echo){
  const j=f.jobs.find(row=>row.key===key)
  if(!j)return null
  const incoming=echo.byKey.get(key)
  const turn=incoming?.meta?.turn
  const blocks=turn?f.messages.find(m=>m.meta?.turn===turn&&m.meta.story)?.meta.story:
    // Une note sans numéro est un reçu d'intervention, pas une phrase de l'agent.
    j.ended?null:wholeNotes(j.events).filter(e=>e.type!=='note'||e.seq!=null).map(e=>({type:e.type==='note'?'say':'work',id:e.seq,text:e.text,time:e.time}))
  const question=incoming||f.messages.find(m=>m.job===key&&m.role==='user')
  if(!blocks||!question)return null
  return blocks.slice(0,-1).filter(b=>b.type==='say'&&!(b.time<j.started)).map(b=>({
    id:b.id,raw:b.text,text:spoken(b.text),time:b.time,request:key,message:question.id
  }))
}

// Rend une seule fois chaque phrase récente. Après une absence, les anciennes
// sont considérées comme passées : on reprend au présent.
export function newPhrases(f,keys,echo,seen,now=Date.now()){
  const found=[]
  for(const key of keys)for(const p of phrasesOf(f,key,echo)||[]){
    const id=key+':'+p.id
    if(seen.has(id))continue
    seen.add(id)
    if(readable(p.text)&&!(now-p.time>FRESH))found.push(p)
  }
  return found
}
