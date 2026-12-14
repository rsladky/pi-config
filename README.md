# Configuration Pi pour Linux

Configuration personnelle de [Pi](https://github.com/earendil-works/pi) pour Linux : `settings.json`,
profils d'agents, skills et extensions locales. Elle reprend la configuration de la branche `windows`
du dépôt, adaptée à Linux : `tmux` au lieu de psmux, chemins POSIX et scripts shell. Elle ne contient
ni identifiants, ni historique de sessions, ni réglages propres à un PC.

## Prérequis

- Pi 1.8 ou plus récent, avec Node.js et Git.
- `tmux` : les sous-agents s'ouvrent dans des panes tmux (`sudo apt install tmux`, `sudo pacman -S tmux`).
- Neovim (`nvim` dans le `PATH`) pour `/notes`.
- Facultatif : RTK pour la compression des sorties `bash`, Rust pour le skill `rust-verify`.

## Installation sur une autre machine

Depuis le dossier où tu veux conserver le dépôt :

```sh
git clone git@github.com:rsladky/pi-config.git ~/pi-config
cd ~/pi-config
agent="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$agent"

# Liens symboliques : un `git pull` suffit ensuite à mettre à jour la configuration.
for item in settings.json AGENTS.md APPEND_SYSTEM.md agents extensions skills; do
  ln -sfn "$PWD/$item" "$agent/$item"
done

# Réglages locaux des sous-agents (fichier ignoré par Git).
cp extensions/interactive-subagents/config.json.example \
   extensions/interactive-subagents/config.json

npm ci --prefix extensions/web-fetch
```

Sur une installation neuve, vérifie d'abord qu'aucun de ces éléments n'existe déjà dans `$agent` :
`ln -sfn` remplace un fichier réel par un lien. Sauvegarde-le ou fusionne-le à la main avant de lancer
la boucle. Si `PI_CODING_AGENT_DIR` n'est pas défini, Pi utilise `~/.pi/agent`.

Puis :

- Lancer `pi` et se connecter à ChatGPT (`openai-codex`) via `/login`. `settings.json` utilise
  `openai-codex/gpt-6.2-sol` en thinking `high`, avec `gpt-6.2-astra` réservé aux escalades.
- Configurer OpenCode Go pour les workers d'après [le guide multi-agents](MULTI-AGENTS.md).
- Lancer Pi **dans tmux** : `tmux new -A -s pi 'pi'`. Sans multiplexeur, les subagents ne peuvent pas
  ouvrir de pane et le placement des agents reste indisponible.
- Pour `/notes`, installer Neovim : la note s'ouvre dans une fenêtre tmux dédiée.
- Pour RTK, installer le binaire puis exécuter `rtk init -g --agent pi --hook-only` : RTK installe
  lui-même son extension dans le dossier Pi. Redémarrer le serveur tmux après un changement du `PATH`
  (`tmux kill-server`, puis relancer la session), sinon les panes gardent l'ancien `PATH`.
- Les identifiants (`auth.json`), les sessions, `models.json` et les `node_modules` restent locaux et
  ne sont **pas** publiés. Pour `web-search`, voir `extensions/web-search/auth.example.json`.

### Notifications téléphone (facultatif)

Copier `local/phone-alerts.ts` dans `$agent/local/`, puis créer `phone-alerts-topic.txt` à la racine
de `$agent` avec un canal ntfy difficile à deviner ; garder ce fichier hors du dépôt. S'abonner au
canal sur le téléphone, ajouter `./local/phone-alerts.ts` au tableau `packages` du `settings.json`,
puis lancer `/reload` et `/phone-alert-test`. Les notifications n'envoient que l'état de la tâche à
`ntfy.sh`, jamais son contenu.

## Mise à jour

```sh
git -C ~/pi-config pull --ff-only
```

Les liens symboliques rendent les changements immédiats : relancer `/reload` dans Pi, et redémarrer le
serveur tmux si `PATH` ou les extensions changent. `config.json`, `auth.json` et les sessions ne sont
jamais écrasés.

## Différences avec la branche `windows`

| Élément | Windows | Linux (cette branche) |
| --- | --- | --- |
| Multiplexeur | psmux + alias `tmux` | tmux |
| Config sous-agents | `config.windows.example.json` (RPC actif, layout géré) | `config.json.example` (layout classique) |
| `layout.managed` | `true` possible | doit rester `false` : le layout géré exige psmux et refuse de démarrer sinon |
| Placement | psmux corrige les splits verticaux | tmux les place directement, sans correction |
| `subagent_cancel` | arrêt de l'arbre de processus au mieux | `SIGTERM` au processus du pane uniquement |
| `shellPath` | Git Bash éventuellement | inutile, `bash` est le shell par défaut |
