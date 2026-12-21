# Plan de réalisation

Décision du 20 décembre 2026. Cible macOS Apple Silicon. Le bureau est un client séparé. Il conserve l'expérience de la maquette de conversation, sans ses données. Pas de modification des binaires en service.

## Frontières et réalisation

1. Installer un projet JavaScript local dans apps/bridget-desktop. Le processus principal Electron possède les fichiers, la base privée, la parole et les connexions. Un préchargement sandboxé ne donne que les opérations de l'écran à la fenêtre locale. Le navigateur a une session isolée sans pont. Pas de serveur de fichiers.
2. Ajouter un exécutable Rust bridget-desktop-link construit seulement avec une fonctionnalité dédiée. La bibliothèque existante assure enregistrement de l'identité, déclaration du projet, contrôle des droits, conversation, routage, missions et reçus. Réutiliser l'identité d'une session externe est exclu. Une seule présence stable par installation et projet connecté, une instance par démarrage. La réception conserve les messages avant retour du reçu. Le bureau utilise les lectures humaines pour l'annuaire, le catalogue et les questions. Aucun protocole de délégation concurrent.
3. Enregistrer projets, groupes, profils, fils, pièces et brouillons locaux dans SQLite avec recherche et pagination. Stocker la demande exacte avant l'émission. Retrouver les missions et les événements au redémarrage. Un résultat inconnu impose une consultation, jamais une nouvelle clé automatique. Le changement de profil est réversible. L'historique reste local, la passation est explicite et bornée.
4. Monter app-shell-kit, grammaire-kit, settings-kit, theme-kit, draft-kit et notifications-kit à partir de leurs distributions privées locales verrouillées. Reprendre la géométrie, les pictogrammes et les interactions validées. Préserver la hauteur sous redimensionnement. Pas de code privé de ces paquets dans le suivi Git.
5. Implémenter les onglets et la saisie, le sélecteur filtré par les capacités, les missions, la fiche et le menu contextuel. Les droits du service sont contraignants. Aucune option absente du contrat ne peut être forcée. Montrer la source et le résultat par aide sur chaque action.
6. Raccorder le modèle local par API de boucle locale et les voix macOS. Ouvrir fichiers, terminal local, diff, navigateur et pièces. Brancher en lecture les commandes de projet Kairn et Iris, proposer un lien explicite et garder l'identifiant confirmé. L'ouverture de la console est optionnelle.
7. Tester en isolation les échecs et les reprises, puis les lectures sur le poste, le son, le rendu et le paquet. Effectuer convergence, contre-revue, audit et livraison suivant le circuit du projet.

## Garde-fous et preuve

Les contrôles ciblés comprennent tests Rust et JavaScript, lint, compilation, tests d'interface par exécutable réel, audit des quatre bandes en clair et sombre, inspection des actifs et des échanges sortants. Vérifier la réouverture et l'arrêt du client sans effet sur les missions. Le poste seul reçoit l'application. Les livraisons des autres produits et leur configuration restent intactes.

Le dépôt ne fournit pas les scripts de génération SpecKit dans cette copie. La synchronisation de la constitution a réussi. Le dossier ouvert par Iris et les documents de cette session appliquent les primitives du poste. Les chemins de développement restent dans le dossier séparé. Aucune dérogation à la publication par PR.

## Contre-revue du plan

Avis APPROVE_WITH_CHANGES du 20 décembre, fournisseur distinct. Référence de revue b1cbbd53-be07-4494-b803-0eca5d4a35fa. Les vérifications sur wrapper.rs, mcp_identity.rs, cli.rs et mcp.rs confirment les risques de visibilité, de perte de l'identité, de confusion de destinataire et de lacune entre émission et enregistrement. Le binaire vit dans bridget-daemon, sous fonctionnalité desktop-link. Un seul point d'entrée de cette bibliothèque est public sous cette fonctionnalité. La portée est contrôlée par le service. Les invariants d'identité, d'émission et de remise sont ajoutés au contrat et aux essais. L'identifiant de mission ne peut pas être fixé avant l'admission. La clé de demande précède donc l'émission et la référence attribuée la complète ensuite. Les dossiers de travail Git partagent la racine d'identité sans perdre leur chemin d'exécution.
