# Relecture indépendante du plan

La première lecture demande de lever quatre risques. Le simple renommage écraserait une version concurrente, l'édition non enregistrée pourrait être perdue sans préavis, un aperçu pourrait naviguer hors du cadre prévu, et la fenêtre native doit refuser tout accès privilégié depuis un sous-cadre. Les choix et limites figurent dans les ajustements du plan.

Autres essais demandés et retenus pour les doublons, retrait des droits, chemin hostile, limite de taille, publication au mauvais poste, schéma non fiable, réponse incertaine et conflit durant la dernière opération. Tester sur une page isolée et dans l'application signée.

## Relecture des modifications

La première lecture du code a identifié une perte si un autre programme écrit dans le nouveau fichier au moment de sa publication. Le test reproduit la perte. La version retenue conserve les deux contenus en cas de course, même lorsque le nom public a été remplacé ou le fichier modifié sans changement de nom. On retrouve les copies depuis le lecteur distant après réouverture.

La dernière lecture est favorable sous réserves. Les droits du fil et sa génération sont contrôlés au départ et avant publication. Le transfert doit attendre la fin d'une écriture locale. Les essais vérifient le refus après transfert et durant un gel, les reçus encore en cours, la conservation de frappes supplémentaires et la récupération de la copie en lecture seule. La synchronisation renforcée du fichier sur Mac est employée lorsqu'elle est disponible.

Les relectures portent sur des extraits et n'exécutent pas les essais. Les vérifications locales couvrent aussi deux postes associés, la fenêtre signée, l'absence de requête à un serveur témoin depuis l'aperçu et le contrôle visuel de sept situations. Limites explicites dans le guide du Bureau. Une application externe qui garde l'ancien fichier ouvert en écriture après le remplacement doit le rouvrir. On ne garantit ni sa coordination ni la résistance à une panne physique du volume.
