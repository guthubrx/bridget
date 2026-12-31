# Durée de vie du fil partagé

Décision retenue le 31 décembre 2026. Complète la décision 030.

Le terminal et le Bureau accèdent au même serveur privé. Sa dépendance à la fenêtre provoquait un arrêt lors de la perte du terminal. Le processus qui le supervise démarre désormais dans sa propre session système. La perte de la fenêtre détache uniquement cette vue. Une sortie explicite de l’interface commande l’arrêt. Les décisions interactives restent humaines.

Le verrou du fil appartient au superviseur. Un second verrou évite deux interfaces terminal concurrentes. Les verrous sont libérés par le système en cas de panne. Le serveur ne survit ni à l’arrêt du poste ni à une panne du fournisseur.
