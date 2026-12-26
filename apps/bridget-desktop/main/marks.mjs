import { glyphs,tones } from '../renderer/identity.mjs'
import { requireThat } from './store.mjs'

const owners={bp:'business_projects',project:'projects',agent:'agents',group:'groups_local',label:'labels'}
const png='data:image/png;base64,'
function owner(s,key){
  const [kind,id,extra]=typeof key==='string'?key.split(':'):[]
  requireThat(Object.hasOwn(owners,kind)&&id&&extra===undefined&&id.length<=180&&
    s.one('SELECT 1 FROM '+owners[kind]+' WHERE id=?',id),'Élément du projet introuvable. Actualisez la liste.')
}
// Le client transforme tout logo en PNG. Ne jamais servir le fichier d'origine.
function validPicture(src){
  if(typeof src!=='string'||!src.startsWith(png)||src.length>58000)return false
  const b=Buffer.from(src.slice(png.length),'base64')
  if(src!==png+b.toString('base64')||b.length<57||b.subarray(0,16).toString('hex')!=='89504e470d0a1a0a0000000d49484452')return false
  const w=b.readUInt32BE(16),h=b.readUInt32BE(20)
  return w>0&&h>0&&w<=96&&h<=96&&b.subarray(-12).toString('hex')==='0000000049454e44ae426082'
}
function validate(mark){
  const {kind,value,tone='auto'}=mark||{}
  requireThat(typeof value==='string'&&tones.includes(tone),'Choix de marque invalide.')
  if(kind==='logo'){
    requireThat(validPicture(value),'Choisissez une miniature PNG de 96 pixels au maximum.')
    return {kind,tone}
  }
  const glyph=kind==='glyph'&&glyphs.includes(value)
  const mono=kind==='mono'&&/^[\p{Letter}\p{Number}]{1,2}$/u.test(value)
  const emoji=kind==='emoji'&&value.length<=36&&/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u200D]+$/u.test(value)&&
    /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(value)&&[...new Intl.Segmenter('fr').segment(value)].length===1
  requireThat(glyph||mono||emoji,'Choisissez un pictogramme, une ou deux lettres ou un emoji.')
  return {kind,value,tone}
}
export const readMarks=s=>Object.fromEntries(s.all("SELECT key,settings FROM prefs WHERE key GLOB 'mark:*'").map(p=>[p.key.slice(5),p.settings]))
export function updateMark(s,{key,mark,revision}){
  return s.transaction(()=>{
    owner(s,key)
    const previous=s.pref('mark:'+key,null)
    requireThat(revision===(previous?.revision??0),'Marque modifiée sur un autre appareil. Actualisez le projet avant de choisir à nouveau.')
    const entry={revision:revision+1,mark:mark===null?null:validate(mark)}
    if(entry.mark?.kind==='logo')s.setPref('picture:'+key,{src:mark.value})
    else s.run('DELETE FROM prefs WHERE key=?','picture:'+key)
    return s.setPref('mark:'+key,entry)
  })
}
export function markPicture(s,{key,revision}){
  owner(s,key)
  const saved=s.pref('mark:'+key)
  requireThat(saved.mark?.kind==='logo'&&saved.revision===revision,'Le logo a changé. Actualisez la liste.')
  return s.pref('picture:'+key).src
}
