# Contre-revue adverse post-implementation : Spec 323

- **Date** : 2026-12-06
- **Modele / Fournisseur orthogonal** : `claude-sonnet-5-5-medium` via `account-antigravity-gmail-monordinateur` (task `4a25d4ab-9cd7-459b-adce-542de6a72ef5`, duree 60 s, acquittee).
- **Verdict global** : **AUCUN BLOQUANT** sur les 4 lignes rouges. 4 objections majeures et plusieurs mineures remontees, toutes verifiees dans le code et corrigees avant livraison lorsque fondees.

| # | Severite | Objection | Verification dans le code | Retenue | Action appliquee |
|---|---|---|---|---|---|
| 1 | MAJEUR | `is_allowed_kairn_base_url` et `RoadmapRef::validate` acceptent `http://127.0.0.1:80@evil.com` (userinfo `@` / `\\` dans l'autorite) | Confirmee dans `kairn_bridge.rs` et `protocol.rs` | Oui | Parsing strict de l'autorite (rejet `@`, `\\`, `?`, `#`, port numerique uniquement) dans `kairn_bridge.rs`, `protocol.rs`, `activity.js` + tests unitaires |
| 2 | MAJEUR | `minreq` suit les redirections 302 par defaut (risque de fuite `Authorization: Bearer`) | Confirmee (`minreq` suit jusqu'a 100 redirections par defaut) | Oui | Ajout de `.with_max_redirects(0)` sur `POST /api/presence` et `GET /api/taxonomy/global` |
| 3 | MAJEUR | `KairnPresenceEvent` utilise des `String` libres sans garde a l'emission | Confirmee dans `presence_worker_loop` | Oui | Controle strict avant envoi : `state` dans la liste fermee des 5 etats, longueurs bornees (`phase <= 64`, `agent_id/graph_id/task_id <= 128`), `console_url` validee |
| 4 | MAJEUR | Reponse `GET /api/taxonomy/global` non bornee en taille avant parsing JSON | Confirmee dans `fetch_taxonomy_into` | Oui | Plafond `MAX_TAXONOMY_BYTES = 512 KiB` applique avant `serde_json::from_slice` |
| 5 | MINEUR | `refresh_in_flight` reste a `true` si le thread taxonomie panique | Confirmee dans `snapshot_nonblocking` | Oui | Garde RAII `ResetOnDrop` dans le thread worker |
| 6 | MINEUR | `kairn-cost-report.py` : URI SQLite non echappee, jointure sur `item_id` seul, `0` masque par `or '?'` | Confirmee dans `scripts/kairn-cost-report.py` | Oui | `urllib.parse.quote`, cle `(project, item)` avec repli mono-projet, test explicite `is not None` |
| 7 | MINEUR | `spec.md` toujours en statut `Draft` | Confirmee | Oui | Statut mis a jour en `Implemente et verifie` |
| 8 | MINEUR | `finished` perdu sous circuit ouvert ou dedup par `(project, item)` | Verifie contre contrat Kairn | Non | Kairn indexe `/api/presence` par `(project_id, item_id)` avec TTL RAM de 5 min qui expire automatiquement toute presence orpheline |
| 9 | MINEUR | Controle permissions 0600 sur `client.json` | Verifie | Non | Fichier gere par la CLI Kairn `roadmap` ; Bridget reste consommateur lecture seule non intrusif |
