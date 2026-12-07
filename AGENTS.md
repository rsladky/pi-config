# Sorties de commandes et économie de contexte

- Quand un résumé suffit, évite de transmettre au modèle la sortie complète des commandes volumineuses (tests, compilation, lint, recherche, logs). Utilise les modes concis disponibles (`cargo test --quiet`, par exemple) ou redirige la sortie vers un fichier temporaire, puis affiche seulement le statut, un court résumé et les avertissements ou échecs pertinents.
- Préserve toujours le code de retour réel de la commande et les détails nécessaires au diagnostic. En cas d'échec, consulte davantage du journal de façon ciblée ; n'escamote jamais les erreurs ni les avertissements utiles.
- Affiche la sortie complète si l'utilisateur la demande ou si elle est indispensable pour comprendre ou résoudre le problème.

# Modifications et vérifications

- Vérifie l'état Git avant de modifier un projet. Préserve les changements préexistants et ne réinitialise ni n'écrase le travail de l'utilisateur.
- Reste dans le périmètre demandé ; signale les problèmes connexes plutôt que de les corriger sans accord si cela élargit sensiblement le chantier.
- Lance d'abord les vérifications ciblées, puis la suite complète si la portée du changement le justifie. Signale les vérifications non effectuées et les échecs restants.
- Demande confirmation avant une action irréversible ou externe (suppression de données, migration destructive, reset Git, publication ou push).
- Termine par un bilan bref : changements réalisés, vérifications et limites éventuelles.
