// Ce registre privé ne contient que les associations du Mac. Le secret
// aléatoire de liaison est indépendant du mot de passe de la base.
import { lstatSync,readFileSync,renameSync,writeFileSync,rmSync } from 'node:fs'
import { join,isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { uuidValue } from './vault-action.mjs'

const validKey=value=>typeof value==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(value)
const check=value=>{if(!value)throw Error('Vérifiez les autorisations du coffre sur le Mac.')}
export class VaultBrowsers {
  constructor(home){
    this.file=join(home,'navigateurs.json')
    const st=lstatSync(this.file,{throwIfNoEntry:false})
    this.rows=[]
    if(!st)return
    check(st.isFile()&&st.uid===process.getuid()&&st.nlink===1&&!(st.mode&0o077)&&st.size<=262144)
    const rows=JSON.parse(readFileSync(this.file,'utf8'))
    check(Array.isArray(rows)&&rows.length<=24)
    for(const r of rows){
      check(uuidValue(r.id)&&validKey(r.key)&&isAbsolute(r.file)&&typeof r.route==='string'&&
        Number.isSafeInteger(r.at)&&!this.find(r.route)&&!this.rows.some(v=>v.id===r.id))
      this.rows.push(r)
    }
  }
  find(route){return this.rows.find(v=>v.route===route)}
  write(rows){
    const tmp=this.file+'.'+randomUUID()
    try{
      const data=JSON.stringify(rows)
      check(Buffer.byteLength(data)<=262144)
      writeFileSync(tmp,data,{mode:0o600,flag:'wx',flush:true})
      renameSync(tmp,this.file)
      this.rows=rows
    }finally{rmSync(tmp,{force:true})}
  }
  add(row,file){
    check(this.rows.length<24&&row.web&&validKey(row.enroll)&&!this.find(row.route)&&isAbsolute(file))
    this.write([...this.rows,{id:row.invite,route:row.route,key:row.enroll,file,at:Date.now(),source:row.source,mark:row.mark}])
  }
  remove(route){
    if(this.find(route))this.write(this.rows.filter(v=>v.route!==route))
  }
}
