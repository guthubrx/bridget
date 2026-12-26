# Checklist des exigences : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

- [x] Cadrage Phase 0 présent avec demande reformulée, apports et vocabulaire utile
- [x] Aucune dépendance ni écriture ajoutée vers le pont T3 (`archive.mjs` / `t3code_agent_tracking.rs`)
- [x] Compatibilité ascendante complète des appels MCP `tools/call` et de `api.context({ id })`
- [x] Aucun agent gelé (`dormant = 1`) ne peut être réveillé sans action humaine explicite
- [x] Audit de réutilisation `reuse-audit.md` complet et en statut `PASS`
- [x] Zéro tiret cadratin ou demi-cadratin dans les artefacts et l'interface
