// Dictionnaire de prononciation de la voix française. Trois sources, par priorité :
// la correction saisie, la proposition enregistrée, puis la liste de départ.
// Kyutai ne lit pas l'alphabet phonétique : on écrit « comme ça se prononce ».
import { requireThat } from './store.mjs'

export const MAX_WORD=80
export const MAX_SPOKEN=120
const MAX_ENTRIES=5000
const BATCH=40
const RETRY_MS=600000
// Seulement des mots mal lus à l'essai (voix Sophie, retranscription du 24/12/2026) :
// « ssh » devenait « sèche », « CLI » « qui », FFmpeg perdait un F. SNCF, HTTP, URL,
// MCP ou PDF sont déjà bien lus : ne pas les ajouter.
const BUILTIN={
  FFmpeg:'èf-èf-ème-pègue',ssh:'èsse-èsse-ache',CLI:'cé elle i',CI:'cé-i',SQL:'èsse-ku-èl',SQLite:'S Q Laïte',
  JWT:'ji-doublevé-té',JSON:'djésonne',YAML:'yamèle',nginx:'ènne-jine-ixe',
  Kairn:'Kèrne',Gemini:'Gémini',neon:'néon'
}
const VOWEL=/[aeiouyàâäéèêëîïôöùûüœæ]/i
// Lettres seules, « cf », unités et numéros romains : la voix ou les autres règles s'en chargent.
const IGNORED=/^(?:[ivxlcdm]+|cf|vs|nb|mr|dr|st|svp|stp|etc|tv|hz|gb|mb|kb|tb)$/i

const clean=(value,max)=>String(value??'').normalize('NFC').replace(/\s+/g,' ').trim().slice(0,max+1)
export function checkWord(value){
  const word=clean(value,MAX_WORD)
  requireThat(word&&word.length<=MAX_WORD&&/[\p{L}\p{N}]/u.test(word),'Écrivez le mot à corriger, en 80 caractères au plus.')
  return word
}
export function checkSpoken(value){
  const spoken=clean(value,MAX_SPOKEN)
  requireThat(spoken&&spoken.length<=MAX_SPOKEN,'Écrivez ce que la voix doit dire, en 120 caractères au plus.')
  requireThat(/^[\p{L}\p{M} '’-]+$/u.test(spoken)&&/\p{L}/u.test(spoken),
    'Écrivez la prononciation avec des lettres, des espaces, des apostrophes ou des tirets. Exemple : èf-èf-ème-pègue.')
  return spoken
}
// « EST » ou « OR » en majuscules ne doivent pas changer « est » et « or ». Un sigle
// sans voyelle (SQL) n'est jamais un mot français : la casse n'y compte pas.
const exactCase=word=>word===word.toUpperCase()&&word!==word.toLowerCase()&&VOWEL.test(word)
export const keyOf=word=>exactCase(word)?word:word.toLowerCase()

export function pronunciationRules(entries){
  const spoken=new Map(Object.entries(BUILTIN).map(([word,text])=>[keyOf(word),text]))
  for(const row of entries||[])spoken.set(keyOf(row.word),row.spoken)
  // Le plus long d'abord : « Claude Code » avant « Claude ».
  const words=[...spoken.keys()].filter(w=>spoken.get(w)).sort((a,b)=>b.length-a.length)
  if(!words.length)return text=>text
  const pattern=new RegExp('(?<![\\p{L}\\p{N}])(?:'+words.map(w=>w.replace(/[.*+?^${}()|[\]\\/-]/g,'\\$&')).join('|')+')(?![\\p{L}\\p{N}])','giu')
  return text=>String(text||'').replace(pattern,found=>spoken.get(keyOf(found))||spoken.get(found.toLowerCase())||found)
}

// Mots qu'une voix française risque de mal lire. Le modèle tranche ensuite :
// il répond « rien à changer » pour ceux qui passent bien.
export function doubtfulWords(text,entries){
  const known=new Set([...Object.keys(BUILTIN).map(keyOf),...(entries||[]).map(row=>keyOf(row.word))])
  const found=new Map()
  for(const [word] of String(text||'').matchAll(/(?<![\p{L}\p{N}])\p{L}[\p{L}]*(?:\.(?:js|io|ts|py|ai))?(?![\p{L}\p{N}])/gu)){
    if(word.length<2||word.length>40||IGNORED.test(word)||known.has(keyOf(word))||known.has(word.toLowerCase())||found.has(keyOf(word)))continue
    // Un sigle sans voyelle est épelé juste par la voix (GLM, HTTP). Le modèle l'abîmait.
    if(!VOWEL.test(word))continue
    const acronym=word===word.toUpperCase()&&word.length<=6
    const mixed=/\p{Ll}\p{Lu}|\p{Lu}{2}\p{Ll}/u.test(word)
    // Graphies rares en français, courantes en anglais technique.
    const foreign=/w|k|sh|ee|oo|th(?!é|è|e|i|o|y|r)|ght|(?<!^)y(?=$)|ing$|ck/i.test(word)||word.includes('.')
    if(acronym||mixed||foreign)found.set(keyOf(word),word)
  }
  return [...found.values()].slice(0,BATCH)
}

export class Pronunciations {
  constructor({ask}={}){
    this.ask=ask
    this.inflight=new Map()
    this.retryAt=0
  }
  list(store){
    return {
      entries:store.pronunciations().filter(row=>row.spoken).map(row=>({word:row.word,spoken:row.spoken,source:row.source,updated:row.updated})),
      builtin:Object.entries(BUILTIN).map(([word,spoken])=>({word,spoken})),
      reason:this.reason||''
    }
  }
  save(store,{word,spoken}){
    const entry={word:checkWord(word),spoken:checkSpoken(spoken),source:'manual'}
    requireThat(store.pronunciations().length<MAX_ENTRIES,'Le dictionnaire est plein. Retirez des mots avant d’en ajouter.')
    return store.savePronunciation(keyOf(entry.word),entry)
  }
  remove(store,{word}){
    const cleaned=checkWord(word)
    requireThat(store.removePronunciation(keyOf(cleaned)),'« '+cleaned+' » n’est pas dans le dictionnaire.')
    return {word:cleaned}
  }
  rules(store){return typeof store.pronunciations==='function'?pronunciationRules(store.pronunciations()):pronunciationRules([])}
  // Une demande par mot nouveau, jamais deux fois. Un échec se retente plus tard
  // et laisse la lecture continuer avec les règles connues.
  async learn(store,text,model='auto'){
    if(!this.ask||typeof store.pronunciations!=='function')return
    const rows=store.pronunciations()
    const doubtful=rows.length<MAX_ENTRIES?doubtfulWords(text,rows):[]
    const fresh=doubtful.filter(word=>!this.inflight.has(keyOf(word)))
    if(fresh.length&&Date.now()>=this.retryAt){
      const job=this.propose(store,fresh,model).finally(()=>{for(const word of fresh)this.inflight.delete(keyOf(word))})
      for(const word of fresh)this.inflight.set(keyOf(word),job)
    }
    await Promise.all(new Set(doubtful.map(word=>this.inflight.get(keyOf(word)))))
  }
  async propose(store,words,model){
    try{
      const reply=await this.ask(words,model)
      this.reason=reply.ok?'':reply.reason
      if(!reply.ok){this.retryAt=Date.now()+RETRY_MS;return}
      for(const word of words){
        const proposal=reply.words[word]
        if(typeof proposal!=='string')continue
        let spoken=''
        try{if(proposal.trim())spoken=checkSpoken(proposal)}catch{continue}
        if(spoken.toLowerCase()===word.toLowerCase())spoken=''
        // N'écrase jamais une correction saisie pendant l'appel.
        store.proposePronunciation(keyOf(word),{word,spoken})
      }
    }catch{this.retryAt=Date.now()+RETRY_MS}
  }
}
