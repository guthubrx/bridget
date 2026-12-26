import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { Store } from '../main/store.mjs'
import { windowTest,dir,profile } from './window.mjs'
import { witness,prepareCode,visitCode } from './code-journey.mjs'

const guard=await witness()
let session
try{
  const s=new Store(join(profile,'desktop.db'))
  const sample=prepareCode(s,dir,guard.url)
  s.close()
  session=await windowTest()
  await visitCode(session.page,sample,guard)
  assert.deepEqual(session.errors,[])
  console.log('Fenêtre native, conflit, citation, schéma, page interactive sans accès au Bureau ni requête au témoin.')
}finally{
  guard.close()
  await session?.app.close()
  rmSync(dir,{recursive:true,force:true})
}
