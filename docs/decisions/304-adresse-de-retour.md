# 304. Adresse de retour entre agents

Décision retenue. Un préfixe peut désigner un autre agent après un changement d’annuaire. Une nouvelle table de correspondance imposerait des lectures et une durée de vie aux références. Bridget encode donc les 128 bits de l’adresse en chiffres, plus économiques pour le découpage en jetons utilisé ici, avec deux chiffres de contrôle. Le contrôle détecte les erreurs de saisie simples. Seul le circuit habituel autorise la remise. Les identifiants de transport, de preuve et de stockage restent inchangés.
