# 286. Synchronisation à sens unique des conversations

Statut adopté le 21 décembre 2026.

Les messages publiés après une migration manuelle manquent au bureau. La personne veut conserver son accès au fil dans les deux interfaces pendant son changement de client.

Le service du poste qui détient la source peut suivre ses conversations. La lecture est facultative, unidirectionnelle et locale. Les clés des fils et des messages sont stables. Un rattachement existant prime sur le dossier ou le titre de la source. Les droits d’écriture, le classement, les demandes locales et la propriété des agents restent distincts.

Le poste peut être momentanément en retard. Une copie arrêtée reste consultable. La présence d’un fil ne vaut ni admission d’une commande ni reprise d’une session extérieure. Une suppression extérieure ne détruit pas les données déjà conservées.
