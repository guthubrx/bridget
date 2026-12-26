import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { Store } from '../main/store.mjs'
import { windowTest,dir,profile } from './window.mjs'
import { example,watchPage } from './browser-journey.mjs'

let sample,session
try{
  const s=new Store(join(profile,'desktop.db'))
  sample=await example(s,dir)
  s.close()
  session=await windowTest()
  await watchPage(session.page,sample)
  assert.deepEqual(session.errors,[])
  console.log('Fenêtre native, navigateur, citation et capture vérifiés.')
}finally{
  await session?.app.close()
  await sample?.app.close()
  rmSync(dir,{recursive:true,force:true})
}
