export const families={web:'Sites web',html:'Pages HTML',image:'Images',pdf:'PDF',text:'Fichiers texte'}
export function linkType(value){
  if(/^https?:\/\//i.test(value))return 'web'
  if(/\.html?$/i.test(value))return 'html'
  if(/\.pdf$/i.test(value))return 'pdf'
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
