// Les chemins envoyés par un agent ne sont que des références proposées.
// Le service répète le contrôle sous la racine du projet au moment de lire.
export function safeRelative(path){
  return typeof path==='string'&&path.length<=4096&&!/[\p{Cc}\p{Cf}\\]/u.test(path)&&
    path.split('/').every(part=>part&&!part.startsWith('.'))
}
export function locationOf(value,root){
  if(typeof value!=='string'||value.length>4096||!root)return null
  let path=value.replace(/^file:\/\/(?=\/)/,'')
  try{path=decodeURIComponent(path)}catch{return null}
  const index=path.match(/(?::(\d{1,8})(?::\d+)?|#L(\d{1,8})(?:-L?\d+)?)$/i)
  const line=index?Number(index[1]||index[2]):1
  if(index)path=path.slice(0,index.index)
  if(/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path))return null
  path=path.replace(/^\.\//,'')
  if(path.startsWith('/')){
    if(!path.startsWith(root+'/'))return null
    path=path.slice(root.length+1)
  }
  return line>0&&safeRelative(path)?{path,line}:null
}
export const isFile=word=>/^(?:(?:file:\/\/)?\/|\.\/)?(?:[\p{L}\d_@+-]+\/)*[\p{L}\d_@+.-]+\.[a-z][a-z\d]{0,10}(?::\d+(?::\d+)?|#L\d+)?$/iu.test(word)
export function excerpt(lines,a,b){
  const first=Math.min(a,b),last=Math.max(a,b)
  if(![first,last].every(Number.isSafeInteger)||first<1||last>lines.length)throw Error('Sélectionnez une plage de lignes du document.')
  return lines.slice(first-1,last).join('\n')
}
export const language=path=>path.split('.').pop().toLowerCase().replace(/^([cm]?js|jsx)$/,'js').replace(/^tsx$/,'ts')
export function quoteText({post,project,path,revision},lines,a,b){
  const text=excerpt(lines,a,b)
  if(text.length>100000)throw Error('Sélectionnez moins de lignes. La citation dépasserait la taille d’un brouillon.')
  const title=[post||'Poste local',project,path,a===b?'ligne '+a:'lignes '+Math.min(a,b)+' à '+Math.max(a,b),revision?.slice(0,10)]
    .filter(Boolean).map(x=>x.replace(/[\p{Cc}\p{Cf}]/gu,' ')).join(' · ')
  const fence='~'.repeat(Math.max(3,1+(text.match(/~+/g)||[]).reduce((max,s)=>Math.max(max,s.length),0)))
  if(fence.length>256)throw Error('Délimiteur de citation trop long. Copiez le texte sélectionné.')
  const lang=language(path)
  return title+'\n'+fence+(/^[a-z0-9]{1,14}$/.test(lang)?lang:'')+'\n'+text+'\n'+fence
}
