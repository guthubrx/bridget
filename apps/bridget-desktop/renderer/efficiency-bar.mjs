import { esc } from './escape.mjs'
import { labelOfEngine,labelOfMachine } from './metrics.mjs'

export function renderUsageModeBar({machineFilter,providerFilter,machines,providers}){
  const field=(key,label,all,selected,values,name)=>{
    const rows=[...new Set(['all',selected,...values])]
    return '<label class="ef-ctrl-lbl">'+label+' <select class="ua-select" name="'+key+'">'+rows.map(id=>
      '<option value="'+esc(id)+'"'+(selected===id?' selected':'')+'>'+esc(id==='all'?all:name(id))+'</option>'
    ).join('')+'</select></label>'
  }
  return field('machine','Machine','Toutes',machineFilter,machines,labelOfMachine)+
    field('provider','Moteur','Tous',providerFilter,providers,labelOfEngine)
}
export function wireUsageModeBarHandlers(root,ctx){
  for(const key of ['machine','provider']){
    const field=root.querySelector('select[name='+key+']')
    if(field)field.onchange=()=>ctx.filter(key,field.value)
  }
}
