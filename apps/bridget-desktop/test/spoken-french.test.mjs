import test from 'node:test'
import assert from 'node:assert/strict'
import { numberWords, spokenFrench } from '../main/spoken-french.mjs'
import { pronunciationRules } from '../main/pronunciation.mjs'

test('les nombres suivent l’orthographe française',()=>{
  for(const [n,words] of Object.entries({0:'zéro',16:'seize',21:'vingt et un',70:'soixante-dix',71:'soixante et onze',80:'quatre-vingts',81:'quatre-vingt-un',91:'quatre-vingt-onze',99:'quatre-vingt-dix-neuf',100:'cent',200:'deux cents',201:'deux cent un',512:'cinq cent douze',1024:'mille vingt-quatre',2026:'deux mille vingt-six',80000:'quatre-vingt mille',200000:'deux cent mille',1000000:'un million',3500001:'trois millions cinq cent mille un'}))assert.equal(numberWords(n),words)
})

test('aucun chiffre ni symbole n’arrive à la voix',()=>{
  const cases={
    'En service depuis environ 15 h 57.':'En service depuis environ quinze heures cinquante-sept.',
    'On se retrouve bloqué dans une rue à 19 endroits.':'On se retrouve bloqué dans une rue à dix-neuf endroits.',
    'À 9 h 05, 14h, 16:05 et 1 h.':'À neuf heures cinq, quatorze heures, seize heures cinq et une heure.',
    'Le 23/12/2026, puis le 01/11':'Le vingt-trois décembre deux mille vingt-six, puis le premier novembre.',
    'Demain 24/12 vers 08 h 03':'Demain vingt-quatre décembre vers huit heures trois.',
    '6/6 machines, 97 % restants':'six sur six machines, quatre-vingt-dix-sept pour cent restants.',
    'Version 1.4.12, 0,56 s et 12 Go':'Version un point quatre point douze, zéro virgule cinquante-six secondes et douze gigaoctets.',
    'La liste passe de 512 à 1 024 lignes':'La liste passe de cinq cent douze à mille vingt-quatre lignes.',
    '`gemini-4-neon` sur T3 et M1':'Gémini quatre néon sur T trois et M un.',
    'La 1re, le 1er et la 19e':'La première, le premier et la dix-neuvième.',
    'Livré (c378c595ca6a) partout':'Livré, partout.',
    'Incident inc-20261223-e0a429dd clos':'Incident inc clos.',
  }
  for(const [raw,spoken] of Object.entries(cases)){
    const read=spokenFrench(raw,pronunciationRules())
    assert.equal(read,spoken)
    assert.doesNotMatch(read,/[\d`%*|_#]/)
  }
})

test('un tableau et une liste deviennent des phrases séparées',()=>{
  assert.equal(spokenFrench('PR, État\n---, ---\n73, Fusionnée\nTitre sans point'),'PR, État.\nsoixante-treize, Fusionnée.\nTitre sans point.')
})

test('les mots ordinaires ne changent pas',()=>{
  const plain="C'est peut-être lui : dix-neuf amis, s'il vient, et l'Est."
  assert.equal(spokenFrench(plain),plain)
  assert.equal(spokenFrench(''),'')
})
