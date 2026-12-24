export const billing={codex:'https://chatgpt.com/#settings/Subscription',claude:'https://claude.ai/settings/billing',
  antigravity:'https://one.google.com/',cursor:'https://www.cursor.com/settings'}
const hosts={codex:['chatgpt.com','auth.openai.com','platform.openai.com'],claude:['claude.ai','console.anthropic.com','platform.claude.com'],
  antigravity:['accounts.google.com','one.google.com','antigravity.google'],cursor:['www.cursor.com','cursor.com']}
export function providerURL(engine,value){
  try{
    const u=new URL(value)
    if(value.length<=8192&&u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&hosts[engine]?.includes(u.hostname))return u.href
  }catch{ /* Une adresse inconnue ne doit pas ouvrir une fenêtre. */ }
  return ''
}
