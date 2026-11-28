# Spec 320 : retirer un serveur de la fédération depuis la console

**Statut** : implémentée le 28/11/2026 · **Demande** : François, 28/11/2026 (« donne-moi la possibilité de supprimer un serveur de la fédération ; ne le supprime pas toi »).

## Besoin

L'utilisateur veut retirer lui-même un serveur de la fédération Bridget depuis la vue « Machines & Clients CLI ». Le cas déclencheur est `sysle2`, injoignable. Aujourd'hui, rien ne le permet : il faut éditer le registre maître à la main.

## Comportement attendu

1. Chaque serveur distant de la fédération affiche un bouton « Retirer de la fédération ». Le maître (`cartae`) et la machine locale n'en ont pas.
2. Le bouton ouvre un aperçu : connexions de routage, définitions d'agents exclusives, politique de travail lourd, liaison SSH de fédération. Rien n'est modifié à ce stade.
3. L'utilisateur confirme en tapant le nom exact du serveur. Bridget applique alors, sur le maître :
   - le registre : fiche `machines.<id>`, connexions du serveur, leurs catalogues de modèles, sa politique de machine, les définitions d'agents qui ne servent qu'à lui ; révision de la politique incrémentée ; sauvegarde du registre avant écriture ;
   - la politique de travail lourd : entrée du serveur retirée ;
   - la liaison SSH de fédération : retirée par `bridget federate remove --label <id>`. Si le serveur ne répond pas, le tunnel est arrêté et ses fichiers restent ; le bilan le dit.
4. Le bilan donne chaque étape, son état et le chemin de la sauvegarde.

## Gardes

- Écriture sur le maître seulement (`require_local_master_authority`). Depuis un autre poste, la console passe par SSH vers le maître.
- Refus du maître et de la machine qui exécute la commande.
- Empreinte SHA-256 du registre liée à l'aperçu : un registre modifié entre-temps est refusé (`registry_changed`).
- Confirmation exacte du nom exigée.
- Refus si une connexion retirée reste citée ailleurs dans le registre (`connection_still_referenced`).
- Aucune tâche, aucun résultat, aucun fichier du serveur n'est effacé.

## Hors périmètre

- Désinstaller Bridget sur le serveur retiré.
- Modifier `~/.ssh/config` : l'hôte reste visible comme « hors fédération ».
- Le registre worker du Mac (`worker-monordinateur-agents.json`), préservé par consigne.
- Réintégration automatique : refaire le raccordement ou restaurer la sauvegarde.
