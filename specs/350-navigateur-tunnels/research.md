# Sources techniques et vérifications à faire

Le service de chaque poste vérifie déjà le certificat de ses pairs. Le portail connaît la session de l'appareil. La mosaïque sait afficher du texte, des schémas et des pages sans interface native. La fenêtre dispose d'un navigateur isolé local dans un volet. Celui-ci n'est pas utilisable depuis un autre appareil.

- [Confinement des cadres](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe). Garder l'origine opaque et exclure l'autorisation de même origine dans le mode direct.
- [Canal de messages du navigateur](https://developer.mozilla.org/en-US/docs/Web/API/MessagePort). Donner un canal limité à chaque vue, sans répartiteur global de commandes.
- [Sessions de navigateur](https://playwright.dev/docs/api/class-browsercontext) et [protocole de la page](https://playwright.dev/docs/api/class-cdpsession). Un contexte isolé et un seul propriétaire du contrôle sur la session privée.
- [Surveillance des demandes réseau](https://playwright.dev/docs/network). Empêcher les services en arrière-plan de contourner le filtrage des demandes du contexte.

Les sources expliquent les primitives. Seuls les contrôles du Bureau peuvent qualifier le relais, ses limites et sa latence.
