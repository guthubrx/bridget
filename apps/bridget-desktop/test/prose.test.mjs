import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { prose, userProse, highlightCode, stripT3ContextMarkers } from '../renderer/prose.mjs'

describe('renderer/prose.mjs', () => {
  it('rend le vrai message de capture sans syntaxe brute résiduelle', () => {
    const sample = [
      '2. **Le piège silencieux des 548 fils « Non classés » (fait établi dans `statev2.sqlite`) :**',
      '  - *Objection :* Tu as **548 fils sans groupe** et `⌘K`.',
      '  - *Changement retenu :* Section **repliée par défaut**.',
      '',
      '---',
      '',
      '### Risques restants et prochaine étape proposée',
    ].join('\n')
    const html = prose(sample)
    assert.match(html, /<ol start="2">/)
    assert.match(html, /<strong>Le piège silencieux.*<code>statev2\.sqlite<\/code>.*<\/strong>/)
    assert.match(html, /<ul><li><em>Objection :<\/em>/)
    assert.match(html, /<hr>/)
    assert.match(html, /<h3>Risques restants et prochaine étape proposée<\/h3>/)
    assert.doesNotMatch(html, /\*Objection :\*/)
    assert.doesNotMatch(html, /`statev2\.sqlite`/)
  })

  it('rend les tableaux GFM, citations, cases à cocher et titres H1-H6', () => {
    const md = [
      '# Titre 1',
      '## Titre 2',
      '> Une citation avec ~~barré~~',
      '',
      '| Machine | État |',
      '|---|---|',
      '| Cartae | **Actif** |',
      '',
      '- [x] Fait',
      '- [ ] À faire',
    ].join('\n')
    const html = prose(md)
    assert.match(html, /<h1>Titre 1<\/h1>/)
    assert.match(html, /<h2>Titre 2<\/h2>/)
    assert.match(html, /<blockquote><p>Une citation avec <del>barré<\/del><\/p><\/blockquote>/)
    assert.match(html, /<div class="gk-table-wrap"><table><thead><tr><th>Machine<\/th><th>État<\/th><\/tr><\/thead>/)
    assert.match(html, /<li class="gk-task"><input type="checkbox" disabled checked/)
    assert.match(html, /<li class="gk-task"><input type="checkbox" disabled aria-label/)
  })

  it('colore les blocs de code et gère un bloc ouvert pendant le streaming', () => {
    const md = '```js\n// note\nexport function demo(x) { return "ok" }\n```'
    const html = prose(md)
    assert.match(html, /class="gk-codeblock"/)
    assert.match(html, /data-code-copy="true"/)
    assert.match(html, /data-code-wrap="true"/)
    assert.match(html, /class="gk-syn-kw">export<\/span>/)
    assert.match(html, /class="gk-syn-fn">demo<\/span>/)
    assert.match(html, /class="gk-syn-str">&quot;ok&quot;<\/span>/)

    const streaming = prose('```rust\nlet x = 42;')
    assert.match(streaming, /class="gk-syn-kw">let<\/span>/)
    assert.match(streaming, /class="gk-syn-num">42<\/span>/)
  })

  it('transforme les mentions $skill en badges et nettoie t3-context://', () => {
    const withFiles = userProse('![image.png](t3-context://v1/image/img-1) Le sombre, c\'est T3 $be-ambitious', [{ id: '1', name: 'image.png', mime: 'image/png' }])
    assert.doesNotMatch(withFiles, /t3-context:\/\//)
    assert.match(withFiles, /class="gk-chip-skill".*be-ambitious/)
    assert.equal(stripT3ContextMarkers('![a.png](t3-context://v1/image/1) salut', { hasFiles: true }), 'salut')

    const orphan = prose('Voir ![cap.png](t3-context://v1/image/1) et $my-specify-all')
    assert.doesNotMatch(orphan, /t3-context:\/\//)
    assert.match(orphan, /class="gk-chip-file".*cap\.png/)
    assert.match(orphan, /class="gk-chip-skill".*my-specify-all/)
  })

  it('neutralise toute tentative XSS et liens non http(s)', () => {
    const html = prose('<script>alert(1)</script> [clic](javascript:alert(1)) **<img src=x onerror=alert(1)>**')
    assert.doesNotMatch(html, /<script>/)
    assert.doesNotMatch(html, /<a\b|<button\b|href=/)
    assert.doesNotMatch(html, /<img /)
    assert.match(html, /&lt;script&gt;/)
    assert.equal(highlightCode('<tag>', 'js'), '&lt;tag&gt;')
  })
})

it('présente un chemin entre chevrons avec espaces sans le rendre exécutable',()=>{
  const text=prose('[Résultats](</dossier avec espaces/essai "rapport".zip>)')
  assert.match(text,/Résultats · fichier local/)
  assert.match(text,/&quot;rapport&quot;/)
  assert.doesNotMatch(text,/data-act|href=|\]\(</)
})
