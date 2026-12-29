// Le nombre de points de code ne dépend ni du stockage UTF-16 du champ
// ni de la taille en octets de la trame transmise.
export const maxDraft=150000
export function characters(text){
  if(typeof text!=='string'||!text.isWellFormed())throw Error('Le texte contient un caractère incomplet. Vérifiez la saisie.')
  if(!/[\uD800-\uDBFF]/.test(text))return text.length
  let count=0
  for(let i=0;i<text.length;count++)i+=text.codePointAt(i)>0xffff?2:1
  return count
}
export function checkDraft(text){
  if(characters(text)>maxDraft)throw Error('Le brouillon dépasse 150 000 caractères. Réduisez le texte avant de l’enregistrer.')
}
// Les consignes et l'extrait sont conservés séparément. La taille du
// message complet reste contrôlée avec les capacités de sa destination.
export const maxInstructions=100000
export const maxHandoff=100000
export function checkInstructions(text){
  if(characters(text)>maxInstructions)throw Error('Les consignes dépassent 100 000 caractères. Réduisez-les avant de les enregistrer.')
  return text
}
export function checkHandoff(text){
  if(characters(text)>maxHandoff)throw Error('L’extrait dépasse 100 000 caractères. Réduisez-le avant de le transmettre.')
  return text
}
export function checkLocalContext(messages){
  if(messages.reduce((n,m)=>n+characters(m.content),0)>maxDraft)
    throw Error('Le texte, les pièces et l’historique dépassent la limite locale de 150 000 caractères. Réduisez le contexte.')
}

export const referenceLimit=100
export const referencedTextLimit=12000
export function referencePreview(text){
  const source=String(text||'')
  const excerpt=firstCharacters(source.replace(/\s+/gu,' ').trim(),160)
  return characters(source)>referencedTextLimit?{excerpt,shortened:true}:{excerpt}
}
export const quoteLimit=4000
export function firstCharacters(text,limit){
  if(text.length<=limit||!/[\uD800-\uDBFF]/.test(text))return text.slice(0,limit)
  let end=0
  for(let n=0;n<limit&&end<text.length;n++)end+=text.codePointAt(end)>0xffff?2:1
  return text.slice(0,end)
}
export function localExcerpt(text){
  let start=text.length
  for(let n=0;n<5000&&start>0;n++){
    const c=text.charCodeAt(--start)
    if(c>=0xdc00&&c<=0xdfff&&start>0&&text.codePointAt(start-1)>0xffff)start--
  }
  return start?'[début du message non recopié]\n'+text.slice(start):text
}
