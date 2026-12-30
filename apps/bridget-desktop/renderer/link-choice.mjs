import {isOffice} from './code-text.mjs'
export const families={web:'Sites web',html:'Pages HTML',image:'Images',pdf:'PDF',text:'Fichiers texte'}
// Les octets encodés et la réponse doivent tenir dans les 18 Mio du relais.
export const documentLimit=type=>(type==='image'||type==='pdf'||type==='html'?12:4)*1024*1024
export function linkType(value){
  if(/^https?:\/\//i.test(value))return 'web'
  if(/\.html?$/i.test(value))return 'html'
  if(/\.pdf$/i.test(value)||isOffice(value))return 'pdf'
  if(/\.(?:png|jpe?g|gif|webp)$/i.test(value))return 'image'
  return 'text'
}
export function preferred(storage,type,legacy){
  const value=storage('liens.'+type).lire()
  if(value==='system'||value==='pane')return value
  return type==='web'&&legacy?'system':'pane'
}
export function rememberLink(storage,type,choice){
  storage('liens.'+type).ecrire(choice)
}
