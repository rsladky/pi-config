# Pi multi-agents sous Windows

Une seule session ChatGPT fait le plan, la supervision et la revue. Les workers sont sur OpenCode Go ; ils ont chacun une session et un brief indépendants. Les profils actifs sont dans `~/.pi/agent/agents/` ; les instructions de la session principale sont dans `~/.pi/agent/APPEND_SYSTEM.md`. Un projet de confiance peut surcharger un profil dans `.pi/agents/`.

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

DeepSeek V4.1 Flash **1017** est le nom affiché dans OpenCode Go, pas un suffixe à ajouter à l’identifiant. `worker` est l’alias interne GLM-5.3 Low pour les plans anciens et le repli régional de Fast Coder et Coder. `complex-coder-regional` conserve Kimi K3.1 Pro High pour les tâches complexes. `researcher-regional` utilise MiMo Low avec les outils web seulement.

## Connecter OpenCode Go

Utilise une clé personnelle obtenue sur [OpenCode Console](https://opencode.ai/console). Pour une session PowerShell, saisis-la sans affichage avant de lancer Pi et de démarrer le serveur psmux :

```powershell
$env:OPENCODE_API_KEY = Read-Host 'Clé OpenCode Go' -MaskInput
pi.cmd auth check --provider opencode-go --json
```

Garde la clé hors du dépôt. Si tu utilises plutôt un `models.json` local qui lit un fichier `Export-Clixml` chiffré, recrée ce fichier sur le PC cible : il est lié au compte et à la machine. `auth check` vérifie la résolution de la clé ; ce test valide aussi un appel au modèle :

```powershell
pi.cmd --no-extensions --no-session --no-context-files --no-tools `
    --model opencode-go/mimo-v2.6-flash --thinking low `
    -p 'Respond exactly PI_GO_OK.'
```

## Économie de tokens (RTK) et vérifications Rust

- **RTK** (Rust Token Killer) est installé via winget et branché sur Pi par son extension officielle : `~/.pi/agent/extensions/rtk.ts`. Elle réécrit les commandes `bash` (`cargo`, `git`, `rg`, tests…) et ne change que la sortie lue par le modèle : codes de retour, erreurs et diagnostics sont préservés. Les sous-agents la reçoivent aussi (pane, RPC, reprise, agents imbriqués) via la liste *always-on* de `interactive-subagents`.
- Après une installation ou une mise à jour, **redémarre le terminal et le serveur psmux** : un pane hérite du `PATH` du serveur, pas du registre. Sinon Pi affiche `RTK disabled: rtk binary not found in PATH` et laisse les commandes brutes.
- `rtk gain` donne les statistiques locales d’économie ; `rtk recall <id>` récupère la sortie complète d’une commande filtrée ; `RTK_DISABLED=1` devant une commande la laisse intacte. Ne préfixe pas manuellement les commandes : la réécriture est automatique.
- **Rust** : pendant le développement, `cargo check` sur le crate concerné (`-p <crate>`), tests ciblés (`--test <nom>`), jobs plafonnés (`--jobs 4`) quand plusieurs agents compilent, jamais `cargo clean` ni `target/` exploré, un `target/` par worktree. La suite complète et clippy restent pour la fin de tâche. Détail : skill `rust-verify` (`/skill:rust-verify`). `sccache` et `cargo-nextest` ne sont pas installés : sur un build incrémental chaud (1,4–1,6 s par crate mesurés ici), leur gain n’est pas démontré.

## Travailler avec les agents

- Dans psmux, `/subagent scout Repère les fichiers liés à cette tâche` lance une exploration. Le résultat revient dans la conversation ; pas besoin de vérifier en boucle.
- `/plan`, puis `/plan approve`, affiche la complexité, le rôle et le repli régional prévus avant d’autoriser le travail. `/plan status` montre le détail. `/plan` exige un projet Git propre ; voir [le guide du workflow](extensions/project-plan/README.md).
- `.pi/project-plan.json` avec `{"allowGlobalFastCoder": false}` exclut les modèles DeepSeek concernés dans `/plan`. Le repli Go conserve la tâche et son worktree. L’autorisation **Global** du workspace élargit la région de traitement ; elle ne vaut pas autorisation de transférer du code soumis à une politique particulière.
- Pour reprendre les préférences Windows, copie `config.windows.example.json` en `config.json` dans le dossier Pi `extensions/interactive-subagents/`, si tu n’as pas déjà ce fichier. Il active le RPC pour Scout et Researcher et laisse Tester dans un pane psmux.
- Les plafonds par défaut sont de 3 workers à la racine, 2 par Coder et une profondeur de 2. Aucune limite de durée n’est imposée par défaut : un worker qui progresse n’est jamais coupé. Pour en réintroduire une, mets `limits.workerTimeoutMinutes` à un nombre de minutes positif. `subagent_cancel` vise un worker direct ; il ne promet pas d’arrêter des descendants sous Windows. Les réglages sont dans `extensions/interactive-subagents/config.json` (local, ignoré par Git) ; repartir de [l’exemple](extensions/interactive-subagents/config.json.example) puis lancer `/reload`.
- `background.scout` et `background.researcher` activent le RPC sans pane. Researcher n’expose que les outils web et ne charge pas les fichiers de contexte du projet. Laisse `background.tester: false` pour suivre les commandes de test dans un pane, y compris à la reprise d’une ancienne session RPC. Tester exige un worktree Git lié ; le brief doit lister les fichiers de test autorisés et le parent doit contrôler le diff avant intégration. Un worktree n’est pas un sandbox Windows. Pour autoriser une modification du code de production, confie-la au Coder.
- Avec `layout.managed: true`, Pi occupe toute la largeur tant qu’aucun agent visible ne tourne. Dès le premier pane agent, Pi garde la moitié gauche et empile les Coders, Debuggers et Testers à droite, y compris les agents imbriqués. Le dernier pane agent fermé, Pi reprend toute la largeur. Lance `/reload` dans psmux, de préférence sans agent visible ; si l’ancien pane d’attente est identifié sans ambiguïté, Pi le retire. Les panes manuels ne sont pas redisposés. Avant d’annuler un worker, laisse le focus sur Pi.
