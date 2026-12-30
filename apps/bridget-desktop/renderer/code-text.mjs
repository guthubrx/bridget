// Les chemins envoyés par un agent ne sont que des références proposées.
// Le service vérifie le projet ou la citation sur le poste au moment de lire.
export function safeRelative(path){
  return typeof path==='string'&&path.length<=4096&&!/[\p{Cc}\p{Cf}\\]/u.test(path)&&
    path.split('/').every(part=>part&&!part.startsWith('.'))
}
export const isOffice=path=>/\.(?:docx?|xlsx?|pptx?|odt|ods|odp|rtf)$/i.test(path)
export const isVisual=path=>isOffice(path)||/\.(?:png|jpe?g|webp|gif|pdf|html?)$/i.test(path)
export const isMarkdown=path=>/\.(?:md|markdown)$/i.test(path)
export const isDiagram=path=>/\.(?:mmd|mermaid)$/i.test(path)
export const isTable=path=>/\.(?:tsv|csv)$/i.test(path)
export const formatted=path=>isMarkdown(path)||isDiagram(path)||isTable(path)||/\.svg$/i.test(path)
export const markdownLinks=()=>/!?\[([^\]\n]{1,250})\]\((?:<([^<>\r\n]{1,2048})>|([^)\s]{1,2048}))\)/g
export const isReportText=path=>formatted(path)||/\.(?:txt|json|log|patch|diff|rs|xml|ya?ml|toml|ini|css|scss|js|mjs|jsx|tsx?|py|go|java|cpp|c|h|sql|sh|vue|svelte|rb|php|tex|rst)$/i.test(path)
// Un seul niveau de pièces liées au bilan. Le poste vérifie à nouveau
// la citation et la racine de publication à chaque ouverture.
export function reportTarget(parent,value){
  const pos=parsePath(value)
  if(!pos||pos.line!==1||!isMarkdown(parent))return null
  const path=pos.path.startsWith('/')?pos.path:parent.slice(0,parent.lastIndexOf('/')+1)+pos.path
  if(!path.startsWith('/')||!safeRelative(path.slice(1))||isMarkdown(path))return null
  return isVisual(path)||isReportText(path)?path:null
}
const lineSuffix=/(?::(\d{1,8})(?::\d+)?|#L(\d{1,8})(?:-L?\d+)?)$/i
function parsePath(value){
  if(typeof value!=='string'||value.length>4096)return null
  let path
  try{path=decodeURIComponent(value.replace(/^file:\/\/(?=\/)/,''))}catch{return null}
  const index=path.match(lineSuffix)
  const line=index?Number(index[1]||index[2]):1
  if(index)path=path.slice(0,index.index)
  path=path.replace(/^\.\//,'')
  if(!line||/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path))return null
  return {path,line}
}
function underRoot(pos,root){
  if(!pos||!root)return null
  let {path,line}=pos
  if(path.startsWith('/')){
    if(!path.startsWith(root+'/'))return null
    path=path.slice(root.length+1)
  }
  return safeRelative(path)?{path,line}:null
}
export function locationOf(value,root){
  return underRoot(parsePath(value),root)
}
export function visualPath(value,root){
  const pos=parsePath(value)
  if(!pos||pos.line!==1||!isVisual(pos.path))return null
  const local=underRoot(pos,root)
  if(local)return local.path
  return pos.path.startsWith('/')&&safeRelative(pos.path.slice(1))?pos.path:null
}
// Un chemin extérieur sert uniquement à identifier une copie choisie sur cet appareil.
export function isTextCopy(path){
  return typeof path==='string'&&path.startsWith('/')&&path.length<=4096&&safeRelative(path.slice(1))&&
    !isVisual(path)&&/\.[a-z][a-z\d]{0,10}$/i.test(path)
}
export function citedDocument(value,current,projects,thread){
  const pos=parsePath(value)
  if(!pos||!current?.root)return null
  // Les liens de lecture restent sur le poste du fil, même lorsque le
  // dossier personnel ou un second dépôt recouvre une partie du chemin.
  if(current.linkedFiles&&pos.line===1){
    const {path}=pos
    const absolute=path.startsWith('/')
    if(safeRelative(absolute?path.slice(1):path)){
      if(isVisual(path))return {id:current.id,kind:'visual',path}
      if(formatted(path)||(absolute&&!underRoot(pos,current.root)&&isReportText(path)))
        return {id:current.id,kind:'report',thread,path}
    }
  }
  // Même poste, racine exacte la plus précise. Jamais de recherche par nom.
  let owner=current
  if(pos.path.startsWith('/')){
    if(isReportText(pos.path)&&pos.line===1&&current.reportFolders?.some(root=>underRoot(pos,root)))
      return {id:current.id,kind:'report',thread,path:pos.path}
    owner=null
    for(const project of [current,...projects]){
      const root=project.root
      if(root?.startsWith('/')&&root!=='/'&&pos.path.startsWith(root+'/')&&(!owner||root.length>owner.root.length))owner=project
    }
    if(!owner){
      const {path}=pos
      if(isTextCopy(path))return {id:current.id,kind:'textCopy',thread,path}
      if(isVisual(path)&&safeRelative(path.slice(1)))return {id:current.id,kind:'visual',path}
      return null
    }
  }
  const local=underRoot(pos,owner.root)
  if(!local)return null
  if(isVisual(local.path)&&local.line===1)return {id:owner.id,kind:'visual',path:local.path}
  // Le droit d'édition d'un fil ne s'applique jamais à un autre projet.
  return {id:owner.id,kind:'file',...local,...(owner.id===current.id?{thread}:{})}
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
