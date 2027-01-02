// Ce repérage travaille avant le brouillon. Une valeur quelconque sans indice
// de forme ou de contexte doit être saisie directement dans le coffre.
export const marker='[secret masqué]'
const clue=/\b(?:x[-_]api[-_]key|(?:api|access|auth|refresh|private|session|secret|client|personal)[_ -]?(?:token|key|secret)|password|passwd|mot de passe|token|secret|jeton)["']?\s*[:=]\s*(?!\[secret masqué\])(?:"((?:\\.|[^"\\\r\n])+)"|'([^'\r\n]+)'|([^\s,;&#"'<>(){}[\]]{4,}))/giu
const header=/\b(?:bearer|basic|token)[ \t]+(?!\[secret masqué\])([a-z0-9._~+/=-]{10,})/gi
const known=/\b(?:(?:sk-(?:live-|proj-|ant-)?|rk_live_|sk_live_|gh[pousr]_|github_pat_|glpat-|hf_|xox[baprs]-|AIza|npm_|AKIA|ASIA)[a-zA-Z0-9_=-]{14,}|eyJ[a-zA-Z0-9_-]{5,}\.[a-zA-Z0-9_-]{6,}\.[a-zA-Z0-9_-]{8,})/g
const login=/\b[a-z][a-z0-9.+-]{1,14}:\/\/[^/\s@:]+:([^/\s@]+)@/gi
const pem=/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g
function opaque(raw){
  return !/^[0-9a-f-]+$/i.test(raw)&&/[a-z]/.test(raw)&&/[A-Z]/.test(raw)&&/\d/.test(raw)&&new Set(raw).size>=14
}
export function scanSecrets(text,{terminalJournal=false}={}){
  if(typeof text!=='string'||text.length<4)return {text,values:[]}
  const spans=[]
  for(const re of [pem,known,clue,header,login,/[a-zA-Z0-9_+-]{32,}={0,2}/g]){
    for(const m of text.matchAll(re)){
      const raw=m[1]||m[2]||m[3]||m[0]
      if(raw===marker||raw.includes(marker)||(![pem,known,clue,header,login].includes(re)&&!opaque(raw)))continue
      // Dans le journal du terminal, un dossier de travail daté avec un suffixe
      // temporaire peut ressembler à une clé. Ne lever que ce faux positif
      // de l’heuristique, jamais un format connu ni un secret nommé.
      if(terminalJournal&&![pem,known,clue,header,login].includes(re)&&
        (/^[a-z][a-z0-9]{1,23}(?:[-_][a-z0-9]{1,24}){1,7}[-_]20[0-9]{6}[-_][a-zA-Z0-9]{6,12}$/.test(raw)||
          text[m.index-1]==='/'&&text[m.index+raw.length]==='.'&&/^\d+-[A-Z]\d+-20\d\d-\d\d-\d\d-[a-z]+-[a-f0-9]{8}$/.test(raw)))continue
      const start=m.index+m[0].lastIndexOf(raw)
      spans.push({start,end:start+raw.length})
      if(spans.length>128)return {text:marker,values:[],many:true}
    }
  }
  if(!spans.length)return {text,values:[]}
  spans.sort((a,b)=>a.start-b.start)
  const merged=[]
  for(const span of spans){
    const prev=merged.at(-1)
    if(prev&&span.start<prev.end)prev.end=Math.max(prev.end,span.end)
    else merged.push(span)
  }
  const values=Array.from(new Set(merged.map(({start,end})=>text.slice(start,end))))
  let result=text
  for(const v of values.sort((a,b)=>b.length-a.length))result=result.replaceAll(v,marker)
  return {text:result,values}
}
export function guardText(text){
  if(typeof text==='string'&&scanSecrets(text).text!==text)
    throw Error('Valeur confidentielle détectée. Retirez-la du texte et utilisez /secret pour la remettre séparément.')
}
