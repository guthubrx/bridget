# Guide de vérification rapide : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

## 1. Tests Rust (`bridget-transport` et `bridget-daemon`)
À la racine du dépôt, exécuter les contrôles suivants.

```bash
python3 scripts/build.py cargo test -p bridget-transport claude_idle_compact
python3 scripts/build.py cargo test -p bridget-daemon spec347_
```

Points vérifiés :
- Réduction > 80 % de `tools/list` par défaut et restitution exacte via `bridget_tool_schema`.
- Extinction immédiate à 0 jeton des programmations `bridget_wake` dès `native-result` ou `bridget_task_ack`.
- Nettoyage des `AgentPidMarker` et `DelegatedPidMarker` morts sur worker sans toucher aux PID vivants.
- Compaction préventive `/compact` unique entre 210 s et 270 s au repos sur session Claude chargée.
- Saturation et bascule automatique sur `concurrency_pools` et `max_concurrent_missions`.

## 2. Tests et vérification visuelle Bridget Desktop (`1.4.66`)
Dans `apps/bridget-desktop`, vérifier les commandes et les écrans de test.

```bash
npm run lint
npm test
python3 "$AUDIT_ECRAN" --config ../../docs/grammaire-ui.json --url "$PAGE_DE_TEST" --out-dir "$RAPPORT"
```
