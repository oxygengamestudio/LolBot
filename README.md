# LolBot

Bot Discord TypeScript de musique, bilingue FR/EN, deployable avec Docker, GitHub Actions et Pterodactyl.

`/play` accepte les recherches et liens YouTube ainsi que les liens de pistes SoundCloud publiques individuelles, y compris les liens courts `on.soundcloud.com`. La recherche SoundCloud, les profils, playlists/sets et liens privés ne sont pas pris en charge. SoundCloud réutilise le binaire `yt-dlp` existant et ne nécessite aucune variable d'environnement supplémentaire.

## Reprise et diagnostic

- Dans `/settings`, le bouton **Reprise** active une sauvegarde de la file par serveur, desactivee par defaut.
- Apres un redemarrage ou une deconnexion vocale durable, le bot propose **Reprendre** ou **Ignorer** dans le salon texte de la session. Il ne rejoint pas le vocal et ne lance aucune piste avant confirmation.
- La sauvegarde expire apres 24 heures. La piste interrompue reprend depuis le debut ; les liens YouTube et SoundCloud publics sont conserves, pas les URL temporaires de flux.
- La confirmation exige les droits actuels et la presence dans le salon vocal cible. Le compte proprietaire conserve son acces distant intentionnel. Un arret manuel, une file terminee ou la desactivation de l'option efface la sauvegarde.
- `/stats` regroupe les statistiques audio et le diagnostic : CPU, memoire, latence, cache, reprises, etat FFmpeg/yt-dlp, version Node et identifiant du build. Aucune cle ni chemin de fichier sensible n'est affiche.

## Requirements

- Node.js >= 22.12.0
- Node.js 24+ (recommended)
- npm
- FFmpeg
- yt-dlp

## Installation et vérification

Depuis une copie propre du dépôt, garder `package-lock.json` et le dossier
`compat/opus-tar/` ensemble. L’installateur du module natif Opus utilise cet
adaptateur local pour extraire les archives avec `tar` 8. Les deux étapes de
l’image Docker en ont également besoin.

```bash
npm ci
npm run audit:high
npm run typecheck
npm test
npm run build
npm run doctor
```

Les tests utilisent des identifiants fictifs et un répertoire temporaire.
Pour obtenir la couverture comme dans la CI, remplacer `npm test` par
`npm run test:coverage`. Après compilation, `doctor` vérifie Node.js, les
modules vocaux et les exécutables `ffmpeg` et `yt-dlp` accessibles dans le `PATH`.

Pour connecter le bot à Discord, créer un fichier local `.env` à partir de
`.env.example`, renseigner `DISCORD_TOKEN` et `DISCORD_CLIENT_ID`, puis lancer
`npm start`. Conserver les identifiants hors du dépôt. Le [contrôle distant et
les diagnostics](docs/remote-control.md) sont facultatifs.

## Environment Variables

Use `.env.example` as template for local and preprod runs.

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | Yes | Discord bot token (prod or preprod). |
| `DISCORD_CLIENT_ID` | Yes | Discord application client ID. |
| `DISCORD_GUILD_ID` | No | Test guild ID for instant slash command sync. |
| `DISCORD_COMMAND_SCOPE` | No | Slash registration scope: `auto` (default), `guild`, or `global`. |
| `BOT_OWNER_ID` | No | Optional Discord user ID with owner-level bypass. The legacy operator ID `189457295279783936` remains an explicitly accepted hardcoded bypass for this release. |
| `GOOGLE_API_KEY` | No | Optional Google/YouTube API key. If missing or quota-limited, the bot falls back to `yt-dlp`. |
| `GENIUS_CLIENT_ID` | No | Genius OAuth client ID. |
| `GENIUS_CLIENT_SECRET` | No | Genius OAuth client secret. |
| `DATA_DIR` | No | Base path for persistent bot data. Default: `./data` locally, `/home/container/data` in Pterodactyl. |
| `YTDLP_PATH` | No | Custom path to an installed `yt-dlp` binary. |
| `LOG_LEVEL` | No | Log verbosity (`ERROR`, `WARN`, `INFO`, `DEBUG`, `TRACE`). |
| `BOT_ENV_FILE` | Non | Fichier de configuration chargé avant `.env`. Les valeurs du processus restent prioritaires. |
| `GENIUS_ACCESS_TOKEN` | Non | Jeton d’accès au service de paroles. |
| `CACHE_DIR`, `GUILDS_DIR` | Non | Répertoires du cache audio et des paramètres des serveurs, par défaut sous `DATA_DIR`. |
| `CACHE_AHEAD`, `CACHE_MAX_MB`, `CACHE_MAX_AGE_HOURS` | Non | Nombre de pistes préparées, limite de taille et durée de conservation du cache. |
| `CACHE_DOWNLOAD_TIMEOUT_MS`, `CACHE_DOWNLOAD_CONCURRENCY` | Non | Délai par téléchargement en millisecondes et nombre de téléchargements simultanés. |
| `NOW_PLAYING_UPDATE_INTERVAL_MS` | Non | Intervalle d’actualisation de la piste en cours, en millisecondes. |
| `YTDLP_ALLOW_UNSAFE_EXTRA_ARGS` | Non | Autorise des arguments supplémentaires sensibles de yt-dlp. Garder `false` par défaut. |
| `REMOTE_CONTROL_URL` | Non | Origine HTTPS du tableau de bord de confiance. |
| `REMOTE_CONTROL_TOKEN` | Non | Secret partagé avec ce tableau de bord. Laisser vide pour désactiver la passerelle. |
| `REMOTE_CONTROL_SITE_TOKEN` | Non | Jeton de service si le site privé exige une authentification supplémentaire. |

Legacy compatibility is kept temporarily:

- `CLIENT_ID` still works as fallback for `DISCORD_CLIENT_ID`
- `GUILD_ID` still works as fallback for `DISCORD_GUILD_ID`
- `YOUTUBE_API_KEY` still works as fallback for `GOOGLE_API_KEY`

Scope behavior:

- `DISCORD_COMMAND_SCOPE=auto`: if `DISCORD_GUILD_ID` is set, register guild commands and clear global commands; otherwise register global commands.
- `DISCORD_COMMAND_SCOPE=guild`: register guild commands only and clear global commands (requires `DISCORD_GUILD_ID`).
- `DISCORD_COMMAND_SCOPE=global`: register global commands and clear guild commands if `DISCORD_GUILD_ID` is set.

When a fallback is used, the app logs a deprecation warning.

## Local Preprod on Windows

Create `.env.preprod.local` from `.env.example`, fill the preprod Discord values locally, then run:

```bat
run-local-preprod.bat
```

The script checks Node.js/npm, installs dependencies when `node_modules` is missing, sets `BOT_ENV_FILE=.env.preprod.local`, and chooses the best startup command from `package.json`.

## Preprod Start (without GitHub)

Use VSCode Remote-SSH on your preprod host, then:

```bash
cp .env.example .env
# fill .env with preprod values (especially DISCORD_TOKEN)
npm ci
npm run typecheck
npm test
npm run dev
```

Optional slash command registration:

```bash
npm run register
```

## GitHub Deployment

The deployment split is branch-based:

- Push to `main`: build the prod image, push `ghcr.io/oxygengamestudio/lolbot:prod` and `:latest`, then restart the prod Pterodactyl server.
- Push to `pre-prod`: build the preprod image, push `ghcr.io/oxygengamestudio/lolbot:preprod`, then restart the preprod Pterodactyl server.

Operational policy: push to `pre-prod` only unless production is explicitly requested. Preprod builds use a shared Docker cache and do not cancel an in-progress deployment. Tests, dependency audit, image security scan, and the exact-build Discord readiness check must succeed.

### GitHub repository configuration

Repository secrets:

- `PTERO_URL`
- `PTERO_CLIENT_API_KEY`
- `PTERO_PROD_SERVER_ID` for prod
- `PTERO_PREPROD_SERVER_ID` for preprod

The old `PTERO_SERVER_ID` secret is no longer used and can be deleted once `PTERO_PREPROD_SERVER_ID` exists.

## Pterodactyl

Inject secrets and config through environment variables in the panel. Do not store secrets in files committed to git.

This repository now ships a dedicated image and egg for panel deployment:

- Prod Docker image: `ghcr.io/oxygengamestudio/lolbot:prod`
- Preprod Docker image: `ghcr.io/oxygengamestudio/lolbot:preprod`
- Egg export to use for both servers: `pterodactyl/egg-lolbot.json`
- Startup command: `mkdir -p "$DATA_DIR" && node /opt/lolbot/dist/index.js`

See `PTERODACTYL.md` for the prod/preprod workflows, GitHub Secrets, and restart API setup.

The bot code is bundled inside the image under `/opt/lolbot`, while persistent runtime data goes through `DATA_DIR` (default `/home/container/data` in the egg). The image runs as a non-root user and does not copy `.env` into the build context.

Deployment readiness uses a fresh one-use challenge, the exact image build SHA, and the live Discord Ready state. If a Pterodactyl node does not expose its Wings WebSocket to GitHub, preproduction resolves `${DATA_DIR}/runtime-readiness.json` through the panel APIs and checks the private atomic 15-second receipt; no attestation secret is used.

The egg intentionally exposes only runtime-safe variables. `YTDLP_EXTRA_ARGS` stays blocked by default and requires `YTDLP_ALLOW_UNSAFE_EXTRA_ARGS=true` if you explicitly choose to allow arbitrary yt-dlp flags.
`DISCORD_TOKEN`, `GOOGLE_API_KEY`, and `GENIUS_CLIENT_SECRET` are hidden and read-only for panel sub-users.

## Stress Test (Single Instance, Multi Guild)

Use this to estimate how many concurrent guild voice sessions one bot process can sustain.

1. Copy `scripts/stress-single-instance.example.env` and fill values.
2. Export env vars in your shell.
3. Run:

```bash
npm run stress:single
```

Main inputs:

- `STRESS_TARGETS=guildId:voiceChannelId:textChannelId,...`
- `STRESS_URLS=url1,url2,...`
- `STRESS_DURATION_SEC`
- `STRESS_RAMP_STEP_SEC`

Outputs:

- CSV metrics in `data/stress/`:
  - active targets/queues
  - CPU%
  - RSS/heap
  - event loop delay
  - p95 track start latency
- Summary text file with max active targets reached and error count.

## Security Reminder

- Never commit any token, API key, private key or `.env` file.
- Keep secrets only in environment variables (local `.env`, Docker/Compose env, Pterodactyl panel, GitHub Secrets).
- Rotate tokens immediately if a leak is suspected.
