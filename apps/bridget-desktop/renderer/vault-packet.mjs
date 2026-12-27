// Une fenêtre, une clé éphémère. Le relais d'un navigateur ne reçoit que
// l'identifiant de la fenêtre, le numéro du message et son enveloppe.
const encoder=new TextEncoder()
const tag=ctx=>encoder.encode('Bridget Bureau 1 '+ctx)
export const rsa={name:'RSA-OAEP',hash:'SHA-256'}
const encode=bytes=>{
  const data=new Uint8Array(bytes)
  let s=''
  for(let i=0;i<data.length;i+=8192)s+=String.fromCharCode(...data.subarray(i,i+8192))
  return btoa(s)
}
export const unpack=b64=>Uint8Array.from(atob(b64),c=>c.charCodeAt(0))
export async function windowKey(bytes,id){
  const key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt'])
  const data=new Uint8Array([...bytes,...tag(id)])
  try{
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',data))
    const mark=Array.from(hash.subarray(0,6),n=>n.toString(16).padStart(2,'0')).join('').match(/.{4}/g).join(' ').toUpperCase()
    return {key,mark,binding:encode(hash)}
  }finally{data.fill(0)}
}
export async function seal(key,scope,value){
  const iv=crypto.getRandomValues(new Uint8Array(12))
  const bytes=encoder.encode(JSON.stringify(value))
  try{
    const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:tag(scope)},key,bytes)
    return {iv:encode(iv),data:encode(data)}
  }finally{bytes.fill(0)}
}
export async function unseal(key,scope,packet){
  const {iv,data}=packet
  if(typeof iv!=='string'||iv.length!==16||typeof data!=='string'||data.length>196608)throw Error('Enveloppe illisible.')
  const buf=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:unpack(iv),additionalData:tag(scope)},key,unpack(data)))
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf))}finally{buf.fill(0)}
}
export async function exchange(request){
  const {id,publicKey}=await request({op:'begin'})
  const publicPart=await crypto.subtle.importKey('spki',unpack(publicKey),rsa,false,['encrypt'])
  const raw=crypto.getRandomValues(new Uint8Array(32))
  let key,mark,boxed,binding
  try{
    ;({key,mark,binding}=await windowKey(raw,id))
    boxed=encode(await crypto.subtle.encrypt({name:rsa.name,label:tag(id)},publicPart,raw))
  }finally{raw.fill(0)}
  const first=await request({op:'receive',id,boxed})
  const welcome=await unseal(key,id+'/accepted',first)
  if(welcome.mark!==mark)throw Error('Les codes de la fenêtre et du poste diffèrent.')
  let seq=0,tail=Promise.resolve(),version=0
  const send=async (message,pick=false)=>{
    const n=++seq,scope=id+'/'+n
    const box=await seal(key,scope+'/request',message)
    const result=await request({id,op:'call',seq:n,box},pick)
    const body=await unseal(key,scope+'/response',result)
    if(!body.ok)throw Error(body.hint||'Accès au coffre suspendu.')
    return body.value
  }
  return {mark,binding,local:welcome.local,ask(message,pick){
    if(message.op==='lock'){version++;return send(message)}
    const current=version
    const pending=tail.then(()=>{
      if(current!==version)throw Error('Ouverture annulée par le verrouillage.')
      return send(message,pick)
    })
    tail=pending.catch(()=>{})
    return pending
  }}
}
export async function receiveKey(privateKey,id,boxed){
  if(typeof boxed!=='string'||boxed.length>768)throw Error('Enveloppe incorrecte.')
  const clear=new Uint8Array(await crypto.subtle.decrypt({name:rsa.name,label:tag(id)},privateKey,unpack(boxed)))
  try{
    if(clear.length!==32)throw Error('Enveloppe incorrecte.')
    return await windowKey(clear,id)
  }finally{clear.fill(0)}
}

// Lier les deux preuves au condensat complet de la clé fraîche et de la
// fenêtre, avec des usages distincts. Le code court reste réservé à l’écran.
export async function importBrowserKey(value){
  const bytes=unpack(value)
  try{
    if(bytes.length!==32)throw Error('Autorisation incorrecte.')
    return await crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,['sign','verify'])
  }finally{bytes.fill(0)}
}
const proofData=(role,binding)=>tag('KeePassXC/'+role+'/'+binding)
export async function browserProof(key,role,binding){
  return encode(await crypto.subtle.sign('HMAC',key,proofData(role,binding)))
}
export async function verifyBrowser(key,role,binding,proof){
  return typeof proof==='string'&&proof.length===44&&crypto.subtle.verify('HMAC',key,unpack(proof),proofData(role,binding))
}
