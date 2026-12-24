# Plan et vérifications

1. Vérifier les réponses de démarrage avant le premier tour. Réutiliser la vérification Codex, isoler la reprise Claude du redémarrage ordinaire et conditionner session/load à loadSession selon le [protocole ACP](https://agentclientprotocol.com/protocol/v1/session-setup). Écarter les anciennes notifications de chargement.
2. Conserver les identifiants privés sur l'hôte d'exécution. Séparer le contexte privé du message journalisé et le lier à la première mission.
3. Vérifier propriétaire, conversation, route, arrêt et dossier sous le verrou d'admission. Sur worker, contrôler le dossier et la session avant création. Garder les canons historiques et le contrôle des droits courant.
4. Tester avec les moteurs simulés, les reçus de rejeu, la concurrence et les refus. Vérifier le format et les diagnostics Rust.

Le parcours existant de réparation de dossier contrôle déjà le fil rendu par Codex. L'activation du journal Claude peut changer sa racine sur worker. La purge ordinaire des tâches après sept jours empêcherait une reprise après plusieurs semaines.
