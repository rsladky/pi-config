# Configuration Pi

Configuration personnelle de [Pi](https://github.com/earendil-works/pi) : `settings.json`, extensions, instructions et skills.

## Installation

```sh
git clone git@github.com:rsladky/pi-config.git ~/pi-config
mkdir -p ~/.pi/agent
ln -s ~/pi-config/settings.json ~/.pi/agent/settings.json
ln -s ~/pi-config/extensions ~/.pi/agent/extensions
ln -s ~/pi-config/AGENTS.md ~/.pi/agent/AGENTS.md
ln -s ~/pi-config/skills ~/.pi/agent/skills
cd ~/pi-config/extensions/web-fetch && npm ci
```

À faire sur une nouvelle machine, avant de créer ces fichiers ou dossiers dans `~/.pi/agent`. Adapter `shellPath` dans `settings.json` si le chemin de Bash diffère. L'identifiant `deviceId` reste local (il n'est pas copié dans le dépôt). Les identifiants (`auth.json`, notamment pour Pi et `web-search`), les sessions, l'installation de Pi et `node_modules` restent locaux et ne sont **pas publiés**. Pour `web-search`, voir `extensions/web-search/auth.example.json` ou utiliser les variables d'environnement indiquées dans l'extension.
