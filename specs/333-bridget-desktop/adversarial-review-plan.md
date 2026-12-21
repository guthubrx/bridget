# Contre-revue du plan

20 décembre 2026. Relecture indépendante de la mise en oeuvre proposée sur le Mac, fournisseur Anthropic, agent claude-mac. La question portait sur la réutilisation de la liaison, les droits et les situations de coupure ou de reprise des critères C2 et C3. Avis reçu APPROVE_WITH_CHANGES. Le lecteur a contrôlé les quatre documents et les symboles cités. Il n'avait pas contrôlé les appels d'autorisation ni les lectures de la boîte de décisions.

| Objection | Vérification réalisée | Décision |
|---|---|---|
| Fonctions inaccessibles à un autre paquet | Portée des fonctions de wrapper.rs et mcp.rs. Point d'entrée de lib.rs:26 | Retenue. Le module interne reste facultatif. Seul le démarrage est publié, les fonctions restent à portée de la bibliothèque. |
| Identité perdue ou dédoublée | store.mjs:101 et desktop_link.rs:42,52. Vérification des deux dossiers dans store.test.mjs:20 | Retenue. Racine commune, verrou, refus d'une identité attendue mais perdue. |
| Admission perdue entre émission et enregistrement | store.mjs:260, actions.mjs:206 et desktop_link.rs:75,94. Coupure dans store.test.mjs:78 | Retenue. Demande écrite, marquée émise et rapprochée par clé. En l'absence de preuve le travail reste à vérifier. |
| Confusion des droits du service avec un choix local | bridge.mjs:114 et mcp.rs:925. Refus de la modification couvert dans bridge.test.mjs | Retenue. Contraintes locales restrictives. Seul le service autorise. |
| Un nom ambigu peut viser le mauvais agent | actions.mjs:60 et desktop_link.rs:110. Relecture des paramètres avant remise | Retenue. Le destinataire est l'adresse complète enregistrée dans la demande. |
| Réponse tardive attachée au fil visible | store.test.mjs:78,107, résultat de la demande d'admission et lecture par clé | Rattachement retenu. L'identifiant de mission n'existe pas encore à la création de la demande. La clé de demande précède l'émission, le numéro de mission et le tour viennent du reçu de Bridget. |
