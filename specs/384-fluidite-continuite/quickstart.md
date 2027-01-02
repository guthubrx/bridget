# Vérification

Depuis apps/bridget-desktop exécuter npm run assets, npm run lint, puis node --test test/permanent*.test.mjs test/terminal-reload.test.mjs test/contact-history.test.mjs test/transfer.test.mjs. Avec deux fenêtres, ouvrir le même agent, envoyer dans chaque sens, interrompre un tour, vérifier les enfants et la reprise après coupure. Révoquer les droits pendant la lecture. Comparer les demandes, les octets et les délais avec la même charge. N’utiliser que des sessions d’essai.
