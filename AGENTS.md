# Sorties de commandes et économie de contexte

RTK compresse automatiquement les sorties `bash` (builds, tests, git, recherche) via son extension Pi globale. Garde les codes de retour et les diagnostics : le filtre les préserve. Quand une sortie dit `[full output: rtk recall <id>]`, utilise ce rappel si le résumé ne suffit pas ; `RTK_DISABLED=1` devant une commande la lance sans filtre. Ne préfixe jamais la commande par `rtk` toi-même : la réécriture est automatique.

- Quand un résumé suffit, évite de transmettre au modèle la sortie complète des commandes volumineuses (tests, compilation, lint, recherche, logs). Utilise les modes concis disponibles (`cargo test --quiet`, par exemple) ou redirige la sortie vers un fichier temporaire, puis affiche seulement le statut, un court résumé et les avertissements ou échecs pertinents.
- Préserve toujours le code de retour réel de la commande et les détails nécessaires au diagnostic. En cas d'échec, consulte davantage du journal de façon ciblée ; n'escamote jamais les erreurs ni les avertissements utiles.
- Affiche la sortie complète si l'utilisateur la demande ou si elle est indispensable pour comprendre ou résoudre le problème.

# Modification et vérification

- Vérifie l'état Git avant de modifier un projet. Préserve les changements préexistants et ne réinitialise ni n'écrase le travail de l'utilisateur.
- Reste dans le périmètre demandé ; signale les problèmes connexes plutôt que de les corriger sans accord si cela élargit sensiblement le chantier.
- Lance d'abord les vérifications ciblées, puis la suite complète si la portée du changement le justifie. Signale les vérifications non effectuées et les échecs restants.
- Demande confirmation avant une action irréversible ou externe (suppression de données, migration destructive, reset Git, publication ou push).
- Termine par un bilan bref : changements réalisés, vérifications et limites éventuelles.

# Rust
- Pendant le développement : `cargo check` ; dans un workspace, cible le crate (`-p <crate>`) et le test concernés. Garde la suite complète (`--workspace`, clippy `--all-targets`, `fmt --check`) pour la fin de tâche et l'intégration.
- Jamais `cargo clean`, ni suppression de `target/`, ni build `--release` sans raison explicite : le cache incrémental est ce qui rend Rust rapide.
- N'explore jamais `target/` (recherches avec `--glob '!target'`).
- Garde un `target/` par worktree ; ne partage pas `CARGO_TARGET_DIR` entre agents.
- Plusieurs agents qui compilent en parallèle : plafonne les jobs (`--jobs 4`) pour éviter la saturation CPU/RAM et les attentes sur le verrou Cargo.
- `cargo clippy -p <crate>` remplace `cargo check` : leurs caches sont séparés, les enchaîner compile deux fois.
- Tests ciblés : `cargo test -p <crate> -- --test-threads=2`.
- Pour le détail, charge le skill `rust-verify`.
