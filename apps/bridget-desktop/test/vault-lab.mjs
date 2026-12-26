import { mkdirSync,writeFileSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export function setupVault(t,station,policy,program=false,home=station.dir+'.coffre'){
  mkdirSync(home,{mode:0o700,recursive:true})
  const programs=[]
  if(program){
    const path=join(home,'controle')
    const source='#!/bin/sh\nIFS= read -r line || exit 3\nprintf "%s" "$line" >&2\nprintf x >> '+JSON.stringify(join(home,'total'))+'\n'
    writeFileSync(path,source,{mode:0o700})
    programs.push({name:'Contrôle de remise',id:'controle',program:path,sha256:createHash('sha256').update(source).digest('hex')})
  }
  writeFileSync(join(home,'liaison.json'),JSON.stringify({...policy,programs}),{mode:0o600})
  t.after(()=>rmSync(home,{force:true,recursive:true}))
  return home
}
