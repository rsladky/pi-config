# Pi multi-agents sous Linux

Une seule session ChatGPT fait le plan, la supervision et la revue. Les workers sont sur OpenCode Go ;
ils ont chacun une session et un brief indépendants. Les profils actifs sont dans
`~/.pi/agent/agents/` ; les instructions de la session principale sont dans `~/.pi/agent/APPEND_SYSTEM.md`.
Un projet de confiance peut surcharger un profil dans `.pi/agents/`.

| Rôle | Identifiant Pi | Thinking |
|---|---|---|
| Session principale | `openai-codex/gpt-6.2-sol` | High dans les réglages exportés ; Medium suffit pour les tâches courantes ; XHigh en première escalade |
| Dernière escalade | `openai-codex/gpt-6.2-astra` | High |
| Scout | `opencode-go/mimo-v2.6-flash` | Low |
| Researcher | `opencode-go/deepseek-v4.1-flash` | High |
| Fast Coder | `opencode-go/deepseek-v4.1-flash` | Low |
| Coder | `opencode-go/deepseek-v4.1-flash` | High |
| Complex Coder | `opencode-go/deepseek-v4.1-flash` | High |
| Debugger | `opencode-go/glm-5.4` | High |
| Tester | `opencode-go/minimax-m3.1-flash` | Medium |

DeepSeek V4.1 Flash **1017** est le nom affiché dans OpenCode Go, pas un suffixe à ajouter à
l’identifiant. `worker` est l’alias interne GLM-5.3 Low pour les plans anciens et le repli régional de
Fast Coder et Coder. `complex-coder-regional` conserve Kimi K3.1 Pro High pour les tâches complexes.
`researcher-regional` utilise MiMo Low avec les outils web seulement.

## Connecter OpenCode Go

Utilise une clé personnelle obtenue sur [OpenCode Console](https://opencode.ai/console). Pi l’enregistre
dans `auth.json` (hors dépôt) :

```sh
pi auth login opencode-go          # demande la clé sans écho
pi auth check --provider opencode-go --json
```

Pour une session unique sans écrire `auth.json`, exporte la clé à la main :

```sh
read -rsp 'Clé OpenCode Go : ' OPENCODE_API_KEY; echo; export OPENCODE_API_KEY
```

`auth check` vérifie seulement la résolution de la clé ; ce test valide aussi un appel au modèle :

```sh
pi --no-extensions --no-session --no-context-files --no-tools \
    --model opencode-go/mimo-v2.6-flash --thinking low \
    -p 'Respond exactly PI_GO_OK.'
```

Garde la clé hors du dépôt. Un `models.json` local reste possible, mais ses secrets sont liés à ta
machine : ne le copie pas d’un PC à l’autre, recrée-le.

## Économie de tokens (RTK) et vérifications Rust

- **RTK** (Rust Token Killer) est branché sur Pi par son extension officielle :
  `~/.pi/agent/extensions/rtk.ts`. Elle réécrit les commandes `bash` (`cargo`, `git`, `rg`, tests…) et
  ne change que la sortie lue par le modèle : codes de retour, erreurs et diagnostics sont préservés.
  Les sous-agents la reçoivent aussi (pane, RPC, reprise, agents imbriqués) via la liste *always-on* de
  `interactive-subagents`.
- Installe le binaire depuis les releases du projet ou avec `cargo install`, puis
  `rtk init -g --agent pi --hook-only`. Après une installation ou une mise à jour, **redémarre le
  serveur tmux** (`tmux kill-server`, puis relance ta session) : un pane hérite du `PATH` du serveur,
  pas du shell courant. Sinon Pi affiche `RTK disabled: rtk binary not found in PATH` et laisse les
  commandes brutes.
- `rtk gain` donne les statistiques locales d’économie ; `rtk recall <id>` récupère la sortie complète
  d’une commande filtrée ; `RTK_DISABLED=1` devant une commande la laisse intacte. Ne préfixe pas
  manuellement les commandes : la réécriture est automatique.
- **Rust** : pendant le développement, `cargo check` sur le crate concerné (`-p <crate>`), tests ciblés
  (`--test <nom>`), jobs plafonnés (`--jobs 4`) quand plusieurs agents compilent, jamais `cargo clean`
  ni `target/` exploré, un `target/` par worktree. La suite complète et clippy restent pour la fin de
  tâche. Détail : skill `rust-verify` (`/skill:rust-verify`). `sccache` et `cargo-nextest` ne sont pas
  installés : sur un build incrémental chaud, leur gain n’est pas démontré.

## Travailler avec les agents

- Lance Pi dans tmux (`tmux new -A -s pi 'pi'`). `/subagent scout Repère les fichiers liés à cette
  tâche` ouvre un pane et le résultat revient dans la conversation ; pas besoin de vérifier en boucle.
- `/plan`, puis `/plan approve`, affiche la complexité, le rôle et le repli régional prévus avant
  d’autoriser le travail. `/plan status` montre le détail. `/plan` exige un projet Git propre ; voir
  [le guide du workflow](extensions/project-plan/README.md).
- `.pi/project-plan.json` avec `{"allowGlobalFastCoder": false}` exclut les modèles DeepSeek concernés
  dans `/plan`. Le repli Go conserve la tâche et son worktree. L’autorisation **Global** du workspace
  élargit la région de traitement ; elle ne vaut pas autorisation de transférer du code soumis à une
  politique particulière.
- Copie `config.json.example` en `config.json` dans `extensions/interactive-subagents/`, si tu n’as pas
  déjà ce fichier : layout classique (splits ad hoc) et Tester dans un pane. `config.windows.example.json`
  ne concerne que Windows.
- `layout.managed` doit rester `false` sous Linux : le layout géré exige le serveur psmux de Windows et
  refuse le spawn quand il est absent, sans repli sur un split classique. Le placement des panes suit
  donc les règles tmux : workers à droite du parent, scouts et researchers au-dessus de leur worker.
- Les plafonds par défaut sont de 3 workers à la racine, 2 par Coder et une profondeur de 2. Aucune
  limite de durée n’est imposée par défaut : un worker qui progresse n’est jamais coupé. Pour en
  réintroduire une, mets `limits.workerTimeoutMinutes` à un nombre de minutes positif. `subagent_cancel`
  vise un worker direct ; sous Linux il envoie `SIGTERM` au processus du pane, sans garantie sur ses
  descendants. Les réglages sont dans `extensions/interactive-subagents/config.json` (local, ignoré par
  Git) ; repartir de [l’exemple](extensions/interactive-subagents/config.json.example) puis lancer
  `/reload`.
- `background.scout` et `background.researcher` activent le RPC sans pane, y compris sous Linux.
  Researcher n’expose que les outils web et ne charge pas les fichiers de contexte du projet. Laisse
  `background.tester: false` pour suivre les commandes de test dans un pane, y compris à la reprise
  d’une ancienne session RPC. Tester exige un worktree Git lié ; le brief doit lister les fichiers de
  test autorisés et le parent doit contrôler le diff avant intégration. Un worktree n’est pas un bac à
  sable. Pour autoriser une modification du code de production, confie-la au Coder.
