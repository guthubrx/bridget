// Écrit en toutes lettres ce que la voix locale ne sait pas lire : heures, dates,
// nombres, versions, unités, identifiants et symboles. Kyutai lit le texte tel quel ;
// « 15 h 57 » devenait « un pète ouvert ». Aucun accès réseau.
const UNITS=['zéro','un','deux','trois','quatre','cinq','six','sept','huit','neuf','dix','onze','douze','treize','quatorze','quinze','seize','dix-sept','dix-huit','dix-neuf']
const TENS=['','','vingt','trente','quarante','cinquante','soixante','soixante','quatre-vingt','quatre-vingt']
const MONTHS=['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre']
const MEASURES={ms:'millisecondes',s:'secondes',min:'minutes',Go:'gigaoctets',Gio:'gigaoctets',Mo:'mégaoctets',Mio:'mégaoctets',Ko:'kilooctets',ko:'kilooctets',Kio:'kilooctets',To:'téraoctets',Tio:'téraoctets',km:'kilomètres',cm:'centimètres',mm:'millimètres',m:'mètres',kg:'kilos',GHz:'gigahertz',MHz:'mégahertz',Hz:'hertz',px:'pixels'}
const ORDINALS={cinq:'cinquième',neuf:'neuvième'}
// Ajustements phonétiques ciblés pour la voix française locale (Kyutai).
const PRONUNCIATIONS=[
  [/\bgemini\b/gi,'Gémini'],
  [/\bneon\b/gi,'néon'],
]

function below100(n){
  if(n<20)return UNITS[n]
  const ten=Math.floor(n/10),rest=n%10
  if(ten===7||ten===9)return TENS[ten]+(n===71?' et onze':'-'+UNITS[10+rest])
  if(!rest)return n===80?'quatre-vingts':TENS[ten]
  return TENS[ten]+(rest===1&&ten!==8?' et un':'-'+UNITS[rest])
}
function below1000(n){
  const hundred=Math.floor(n/100),rest=n%100
  if(!hundred)return below100(rest)
  const head=hundred===1?'cent':UNITS[hundred]+' cent'+(rest?'':'s')
  return rest?head+' '+below100(rest):head
}
export function numberWords(value){
  let n=Number(value)
  if(!Number.isSafeInteger(n)||n<0||n>999999999)return String(value).split('').map(d=>UNITS[Number(d)]??d).join(' ')
  if(!n)return UNITS[0]
  const parts=[]
  const millions=Math.floor(n/1000000)
  if(millions)parts.push(below1000(millions)+(millions>1?' millions':' million'))
  n%=1000000
  const thousands=Math.floor(n/1000)
  // « quatre-vingt mille », « deux cent mille » : pas de s devant mille.
  if(thousands)parts.push(thousands===1?'mille':below1000(thousands).replace(/(vingt|cent)s$/,'$1')+' mille')
  if(n%1000)parts.push(below1000(n%1000))
  return parts.join(' ')
}
// Un zéro initial se prononce : « 05 » dans une version ou après une virgule.
const digits=text=>{const zeros=text.match(/^0+(?=\d)/)?.[0].length||0;return 'zéro '.repeat(zeros)+numberWords(text.slice(zeros))}
const feminine=text=>text.replace(/\bun$/,'une')
const clock=(h,m)=>feminine(numberWords(h))+(Number(h)>1?' heures':' heure')+(Number(m)?' '+feminine(numberWords(m)):'')
const day=n=>Number(n)===1?'premier':numberWords(n)
const date=(d,m,y)=>day(d)+' '+MONTHS[m-1]+(y?' '+numberWords(y):'')
function ordinal(n,suffix){
  if(Number(n)===1)return /^r?e$/.test(suffix)&&suffix!=='er'?'première':'premier'
  const words=numberWords(n),last=words.match(/[^\s-]+$/)[0]
  return words.slice(0,-last.length)+(ORDINALS[last]||(last==='un'?'unième':last.replace(/(e|s)$/,'')+'ième'))
}

export function spokenFrench(raw){
  let text=String(raw||'').replace(/[\u00a0\u202f\u2009]/g,' ').replace(/[’]/g,"'")
  // Lignes de séparation d'un tableau et traits.
  text=text.replace(/^[\s:,|_=*-]*-{2,}[\s:,|_=*-]*$/gm,'')
  // Identifiants techniques : personne ne les écoute.
  text=text.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,'')
  text=text.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi,'')
  text=text.replace(/\b([a-z]+)-\d{8}(?:-[\w-]*)?/gi,'$1')
  // Dates, puis heures.
  text=text.replace(/\b(\d{4})-(\d{2})-(\d{2})(?:T(?=\d)|\b)/g,(all,y,m,d)=>m>=1&&m<=12&&d>=1&&d<=31?date(+d,+m,+y)+' ':all)
  text=text.replace(/\b(\d{1,2})\/(\d{2})\/(\d{4})\b/g,(all,d,m,y)=>m>=1&&m<=12&&d>=1&&d<=31?date(+d,+m,+y):all)
  text=text.replace(/\b(le|du|au|depuis le|avant le|demain|hier|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche) (\d{1,2})\/(\d{2})\b/gi,(all,p,d,m)=>m>=1&&m<=12&&d>=1&&d<=31?p+' '+date(+d,+m):all)
  text=text.replace(/\b([01]?\d|2[0-3]) ?[hH] ?([0-5]\d)(?!\d)/g,(all,h,m)=>clock(h,m))
  text=text.replace(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?Z?\b/g,(all,h,m)=>clock(h,m))
  text=text.replace(/\b(\d{1,3}) ?h\b/g,(all,h)=>clock(h,0))
  // Nombres : milliers séparés, ordinaux, versions, décimales, rapports, unités.
  text=text.replace(/\b\d{1,3}(?: \d{3})+\b/g,all=>all.replace(/ /g,''))
  text=text.replace(/\bn° ?(?=\d)/gi,'numéro ')
  text=text.replace(/\b(\d+)(er|re|ère|e|ème)\b/g,(all,n,s)=>ordinal(n,s==='ère'?'re':s))
  text=text.replace(/(\d) ?(ms|min|s|Gio|Go|Mio|Mo|Kio|Ko|ko|Tio|To|km|cm|mm|kg|GHz|MHz|Hz|px|m)(?![\p{L}\d'])/gu,(all,p,u)=>p+' '+MEASURES[u])
  text=text.replace(/\bv?(\d+(?:\.\d+){1,4})\b/g,(all,v)=>' '+v.split('.').map(digits).join(' point ')+' ')
  text=text.replace(/(\d+),(\d+)/g,(all,a,b)=>digits(a)+' virgule '+digits(b)+' ')
  text=text.replace(/(\d+) ?\/ ?(\d+)/g,'$1 sur $2')
  text=text.replace(/ ?%/g,' pour cent').replace(/ ?€/g,' euros').replace(/\$ ?(\d+)|(\d+) ?\$/g,(all,a,b)=>(a||b)+' dollars')
  text=text.replace(/(^|[\s(])-(?=\d)/g,'$1moins ').replace(/(^|[\s(])\+(?=\d)/g,'$1plus ')
  // Noms composés et symboles.
  text=text.replace(/(?<=[\p{L}\d])_(?=[\p{L}\d])/gu,' ')
  text=text.replace(/(?<=\d)-(?=\p{L})|(?<=\p{L})-(?=\d)|(?<=\d)-(?=\d)/gu,' ')
  text=text.replace(/(\p{L})(?=\d)|(\d)(?=\p{L})/gu,'$1$2 ')
  text=text.replace(/(?<=\p{L})\/(?=\p{L})/gu,' ')
  text=text.replace(/\d+/g,all=>digits(all))
  text=text.replace(/ ?(?:→|->|=>|⇒) ?/g,', ').replace(/≥/g,' au moins ').replace(/≤/g,' au plus ').replace(/≈|~/g,' environ ').replace(/×/g,' fois ').replace(/&/g,' et ').replace(/ = /g,' égale ')
  text=text.replace(/[()[\]{}]/g,', ').replace(/[«»"“”`*#|<>\\^_]/g,' ').replace(/[\p{Extended_Pictographic}\ufe0f\u200d]/gu,'')
  for(const [pattern,spoken] of PRONUNCIATIONS)text=text.replace(pattern,spoken)
  // Chaque ligne devient une phrase : sans point, les titres et les listes se collent.
  return text.split('\n').map(line=>{
    const clean=line.replace(/\s+/g,' ').replace(/ ([,.…])/g,'$1').replace(/(?:,\s*)+(?=[,.;:!?…])/g,'').replace(/(?:, ?){2,}/g,', ').replace(/^[\s,.;:-]+|[\s,;:-]+$/g,'').trim()
    return clean&&!/[.!?…]$/.test(clean)?clean+'.':clean
  }).filter(Boolean).join('\n')
}
