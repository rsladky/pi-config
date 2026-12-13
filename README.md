# Configuration Pi pour Windows

Cette branche contient la configuration Windows de [Pi](https://github.com/earendil-works/pi), les profils d’agents, les skills et les extensions locales. Elle ne contient ni identifiants, ni historique de sessions, ni réglages propres au PC source.

## Installation sur un autre PC

Installer Pi 1.8 ou plus récent avec Node.js, Git for Windows et psmux. Dans PowerShell 7, depuis le dossier où tu veux conserver le dépôt :

```powershell
git clone --branch windows https://github.com/rsladky/pi-config.git
$repo = (Resolve-Path .\pi-config).Path
$agent = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME '.pi\agent' }
$items = 'settings.json', 'AGENTS.md', 'APPEND_SYSTEM.md', 'agents', 'extensions', 'skills'

# Sur une installation neuve. Sinon, sauvegarder et fusionner ces éléments manuellement.
foreach ($item in $items) {
    if (Test-Path -LiteralPath (Join-Path $agent $item)) { throw "Existe déjà : $item" }
}
New-Item -ItemType Directory -Force -Path $agent | Out-Null
foreach ($item in $items) {
    Copy-Item -LiteralPath (Join-Path $repo $item) -Destination $agent -Recurse
}
Copy-Item -LiteralPath (Join-Path $repo 'extensions\interactive-subagents\config.windows.example.json') `
    -Destination (Join-Path $agent 'extensions\interactive-subagents\config.json')
npm ci --prefix (Join-Path $agent 'extensions\web-fetch')
```

Puis :

- Lancer Pi et se reconnecter à ChatGPT (`openai-codex`) via `/login`. Configurer OpenCode Go d’après [le guide Windows](MULTI-AGENTS.md). Les identifiants et le `models.json` du PC source ne sont pas nécessaires.
- Pi détecte généralement Git Bash. Si nécessaire, renseigner `shellPath` dans le `settings.json` **local** avec le chemin du nouveau PC.
- Pour `/notes`, installer Neovim (`nvim` dans le `PATH`). Windows Terminal permet d’ouvrir les notes dans une fenêtre séparée.
- Pour RTK, installer le binaire puis exécuter `rtk init -g --agent pi --hook-only` : RTK installe lui-même son extension. Redémarrer le terminal et psmux après un changement du `PATH`.
- Les extensions externes non incluses sont à réinstaller séparément. Pour `web-search`, voir `extensions/web-search/auth.example.json` ; ne pas versionner le vrai `auth.json`.

### Notifications téléphone (facultatif)

Pour réactiver les notifications, copier `local/phone-alerts.ts` dans le sous-dossier `local` du dossier Pi, puis créer `phone-alerts-topic.txt` à la racine du dossier Pi avec un canal ntfy difficile à deviner. Garder ce fichier hors du dépôt. S’abonner au canal sur le téléphone, ajouter `./local/phone-alerts.ts` au tableau `packages` du `settings.json` local, puis lancer `/reload` et `/phone-alert-test`. Les notifications envoient uniquement l’état de la tâche à `ntfy.sh`, pas son contenu.

Ces fichiers sont copiés : pour appliquer une mise à jour, récupérer la branche `windows`, puis fusionner les fichiers voulus dans le dossier Pi sans écraser les préférences locales.
