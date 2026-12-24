import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SKILLS,
  cleanPastedText,
  extractComposerTokens,
  detectTrigger,
  filterSuggestions,
  applySuggestion,
  nextListContinuation,
  renderAttachmentStrip,
} from '../renderer/rich-composer.mjs'

describe('renderer/rich-composer.mjs', () => {
  it('nettoie les références t3-context:// lors du collage', () => {
    const raw = '![image.png](t3-context://v1/image/abc-123) Le sombre, c\'est T3 [notes.txt](t3-context://v1/file/def-456)'
    const cleaned = cleanPastedText(raw)
    assert.doesNotMatch(cleaned, /t3-context:\/\//)
    assert.equal(cleaned, '[image.png] Le sombre, c\'est T3 @notes.txt')
  })

  it('extrait les jetons $skill et @fichier sans doublons', () => {
    const out = extractComposerTokens('Regarde @renderer/prose.mjs avec $be-ambitious et $be-ambitious puis $audit')
    assert.deepEqual(out.skills, ['be-ambitious', 'audit'])
    assert.deepEqual(out.files, ['renderer/prose.mjs'])
  })

  it('détecte les déclencheurs $ et @ et applique la suggestion sélectionnée', () => {
    const t = detectTrigger('Je veux lancer $be-am', 21)
    assert.deepEqual(t, { kind: 'skill', symbol: '$', query: 'be-am', start: 15, end: 21 })
    const list = filterSuggestions(DEFAULT_SKILLS, t.query)
    assert.equal(list[0]?.id, 'be-ambitious')
    const applied = applySuggestion('Je veux lancer $be-am', t, 'be-ambitious')
    assert.equal(applied.text, 'Je veux lancer $be-ambitious ')
    assert.equal(applied.cursor, applied.text.length)
  })

  it('poursuit automatiquement une liste à puces ou numérotée', () => {
    assert.equal(nextListContinuation('- Premier point', 15), '\n- ')
    assert.equal(nextListContinuation('  2. Deuxième étape', 19), '\n  3. ')
    assert.equal(nextListContinuation('Texte normal', 12), null)
  })

  it('rend les images en miniatures visuelles 56x56 et les autres pièces en boutons', () => {
    const html = renderAttachmentStrip(
      [
        { id: 'img1', name: 'capture.png', mime: 'image/png' },
        { id: 'doc1', name: 'notes.txt', mime: 'text/plain' },
      ],
      f => '<div class="chip">' + f.name + '</div>',
    )
    assert.match(html, /class="composerThumb"/)
    assert.match(html, /data-img-file="img1"/)
    assert.match(html, /class="thumbDetach"/)
    assert.match(html, /<div class="chip">notes\.txt<\/div>/)
  })
})
