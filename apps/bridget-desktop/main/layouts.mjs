import { parseBoard,serializeBoard } from '../renderer/board.mjs'
import { requireThat } from './store.mjs'

// Les vues ne contiennent que des références validées. Une écriture tardive
// ne peut pas écraser la collection modifiée sur un autre appareil.
export function layouts(store,{action='list',revision,scope,label,content}={}){
  const key='dispositions'
  const state=store.pref(key,{revision:0,rows:[]})
  if(action==='list')return state
  const rows=state.rows.slice()
  requireThat(revision===state.revision,'La liste a changé sur un autre appareil. Rouvrez la mosaïque.')
  requireThat(typeof label==='string'&&label.trim()&&label.length<=60&&!/\p{Cc}/u.test(label),'Donnez un nom à cette disposition.')
  requireThat(typeof scope==='string'&&scope.length<512,'Destination manquante.')
  const found=rows.findIndex(r=>r.scope===scope&&r.label.localeCompare(label,'fr',{sensitivity:'base'})===0)
  if(action==='remove'){
    requireThat(found!==-1&&rows[found].content===content,'La disposition a changé. Vérifiez la liste.')
    rows.splice(found,1)
  }else{
    requireThat(action==='add'&&found<0,'Ce nom existe déjà. Choisissez un autre nom.')
    let source
    try{source=JSON.parse(scope)}catch{}
    const [post,type,id]=Array.isArray(source)?source:[]
    requireThat(typeof post==='string'&&source?.length===3&&typeof id==='string'&&(
      type==='label'&&store.one('SELECT id FROM labels WHERE id=?',id)||
      type==='project'&&(store.one('SELECT id FROM business_projects WHERE id=?',id)||
        store.one('SELECT id FROM projects WHERE id=?',id))),'Ce projet ou libellé n’existe plus.')
    const board=parseBoard(content)
    requireThat(board,'Disposition non reconnue.')
    requireThat(rows.length<40,'Retirez une disposition avant d’en conserver une autre.')
    rows.unshift({scope,label,content:serializeBoard(board)})
  }
  const next={revision:revision+1,rows}
  store.setPref(key,next)
  return next
}
