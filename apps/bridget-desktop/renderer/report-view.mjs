import {esc} from './escape.mjs'
import {prose,highlightCode} from './prose.mjs'
import {isMarkdown,isDiagram,isTable,reportTarget} from './code-text.mjs'
import {playFrame} from './preview-frame.mjs'

// Les séparateurs et les sauts de ligne entre guillemets font partie du champ.
export function tableRows(text,tsv){
  const first=text.split(/\r?\n/,1)[0].replace(/"(?:[^"]|"")*"/g,'')
  const separator=tsv?'\t':first.split(';').length>first.split(',').length?';':','
  const rows=[]
  let row=[],value='',quoted=false,fields=0
  for(let i=0;i<text.length;i++){
    const c=text[i]
    if(c==='"'&&(quoted||!value)){
      if(quoted&&text[i+1]==='"'){value+='"';i++}
      else quoted=!quoted
    }else if(!quoted&&(c===separator||c==='\n'||c==='\r')){
      if(++fields>100000)return null
      row.push(value)
      value=''
      if(c!==separator){
        if(c==='\r'&&text[i+1]==='\n')i++
        rows.push(row)
        row=[]
      }
    }else value+=c
  }
  if(value||row.length)rows.push([...row,value])
  return quoted?null:rows
}

function diagram(text,dark){
  // La bibliothèque fonctionne uniquement dans le cadre isolé du Bureau.
  // Le résultat reste une image, sans insertion du SVG dans la fenêtre.
  return new Promise(resolve=>{
    const area=document.createElement('div')
    area.className='diagramMeasure'
    document.body.append(area)
    const close=playFrame(area,text,document.createElement('span'),true,dark,svg=>{
      close()
      area.remove()
      resolve(svg)
    })
  })
}
function vector(svg,label){
  const img=document.createElement('img')
  img.alt=label
  img.className='reportVector'
  img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)
  return img
}
async function graph(node,source,dark){
  const svg=await diagram(source,dark)
  if(svg)node.replaceWith(vector(svg,'Diagramme'))
  else node.textContent='Ce diagramme ne peut pas être dessiné. Vérifiez la syntaxe Mermaid.'
}

export async function readReport(area,path,text,dark){
  const article=document.createElement('article')
  article.className='gk-prose reportBody'
  article.dataset.gkProse='true'
  area.replaceChildren(article)
  if(isDiagram(path)){
    const section=document.createElement('div')
    section.textContent='Dessin du diagramme…'
    article.append(section)
    return graph(section,text,dark)
  }
  if(/\.svg$/i.test(path)){
    article.append(vector(text,path.split('/').pop()))
    return
  }
  if(isTable(path)){
    const rows=tableRows(text,/\.tsv$/i.test(path))
    if(rows?.length){
      const cells=(row,tag)=>'<tr>'+row.map(v=>'<'+tag+'>'+esc(v)+'</'+tag+'>').join('')+'</tr>'
      article.classList.add('reportData')
      article.innerHTML='<table><thead>'+cells(rows[0],'th')+'</thead><tbody>'+rows.slice(1).map(row=>cells(row,'td')).join('')+'</tbody></table>'
      return
    }
  }
  if(!isMarkdown(path)){
    article.innerHTML='<pre><code>'+highlightCode(text,path.split('.').pop())+'</code></pre>'
    return
  }
  article.innerHTML=prose(text)
  const diagrams=[]
  for(const el of article.querySelectorAll('[data-act]')){
    if(el.dataset.act==='link'||el.dataset.act==='sourcePath'&&reportTarget(path.startsWith('/')?path:'/'+path,el.dataset.id))continue
    if(el.dataset.render==='mermaid'){
      const block=el.closest('.gk-codeblock')
      const source=block.querySelector('code').textContent
      block.textContent='Dessin du diagramme…'
      diagrams.push([block,source])
    }else if(el.dataset.render)el.remove()
    else el.replaceWith(el.textContent+' ('+(el.dataset.url||el.dataset.id)+')')
  }
  for(const [block,source] of diagrams)await graph(block,source,dark)
}

export async function externalReport(path,text){
  const area=document.createElement('div')
  await readReport(area,path,text,false)
  for(const el of area.querySelectorAll('button')){
    if(el.dataset.id)el.replaceWith(el.textContent+' ('+el.dataset.id+')')
    else el.remove()
  }
  return '<!doctype html><meta charset="utf-8"><style>'+
    'body{background:#fff;color:#20232b;font:16px/1.6 system-ui;margin:0}article{max-width:76ch;padding:28px;margin:auto;overflow-wrap:anywhere}h1,h2,h3{line-height:1.28}img{max-width:100%;height:auto}pre,.gk-table-wrap{overflow:auto}article.reportData{max-width:none}table{border-collapse:collapse;font-size:14px}td,th{border:1px solid #d5d9de;text-align:left;padding:6px 12px}th{background:#eef1f6}code{font-size:.92em}</style>'+area.innerHTML
}
