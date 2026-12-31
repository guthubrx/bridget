# Spec 370 : Vague 1 (Vitesse pure et résilience réseau 4G)

## Objectif

Éliminer les derniers pics de latence mesurés par Rayon X sur `monordinateur` (`rpcP95 = 899 ms` : `subagents` 5,2 s, `storageMaintenance` 2,5 s, `directory` 1,8 s, polling présence 5 s) et rendre la reprise réseau 4G, le flux de texte et le clic sur agent quasi instantanés sans affaiblir aucune garantie de sécurité ou de remise.

## Changements livrés

1. **Caches courts et déduplication en vol (`main/bridge.mjs`, `main/service.mjs`, `main/retention.mjs`)** :
   - Déduplication en vol de `rosterRows` (`agents --global --json`) et cache TTL 5 s pour les lectures UI `directory`.
   - Cache 3 s + déduplication en vol pour la liste `subagents`, réutilisant `directory(..., 10000)`.
   - Cache 45 s des compteurs SQLite lourds dans `storageStatus` sur les bases >= 32 Mio, invalidé immédiatement après `runRetention` et `optimizeFts`.
2. **Reprise WebSocket sans trou par numéro de séquence (`main/ws-transport.mjs`, `renderer/ws-client.mjs`, `renderer/client.mjs`, `renderer/app.mjs`)** :
   - Tampon circulaire serveur des 200 derniers événements numérotés (`seq`) par poste.
   - Reconnexion `?sinceSeq=N` rejouant les événements manqués en 1 trame `{ t: 'replay', gap: false, events }` sans recharger l'arbre ni le fil.
3. **Streaming incrémental, présence adaptative, préchargement maîtrisé et envoi honnête (`renderer/read-cache.mjs`, `renderer/conversation.mjs`, `renderer/navigation.mjs`)** :
   - Découpage Markdown en blocs stables (`splitStableMarkdownBlocks`) pour ne re-parser que le dernier paragraphe en cours de flux.
   - Sonde de présence adaptative (30 s quand le flux temps réel est actif, 10 s en repli, 0 en arrière-plan).
   - Préchargement au survol Desktop (souris uniquement, 120 ms d'intention, annulé à la sortie, désactivé sur `saveData`/`2g`, max 1 en vol).
   - Libellé explicite « En cours d'acheminement… » avant confirmation serveur.
4. **Démarrage V8 et détecteur de gel serveur (`main/server.mjs`, `main/tracer.mjs`, `renderer/app.mjs`)** :
   - Activation du cache de compilation V8 (`enableCompileCache`).
   - Surveillant de boucle d'événements (dérive >= 750 ms) consigné dans `diagnostics.summary.lastStall` et notifié au plus une fois par minute (`host-stall`).
