# Contrôle distant et diagnostic

Le bot fonctionne sans tableau de bord. La passerelle est désactivée par
défaut. Son activation nécessite un service HTTPS distinct, géré par une
personne de confiance. Ce dépôt contient la partie bot.

## Avant d’activer la passerelle

Le bot envoie au service l’état des serveurs Discord auxquels il appartient.
Cet état inclut les identifiants et noms des serveurs et salons, la file de
lecture, les titres et les demandeurs, certains réglages, la latence et des
métriques d’exécution. Restreindre l’accès au tableau de bord et à ses données.
Le service authentifie la personne qui commande le bot et fournit son identité
Discord. Le bot vérifie ensuite les droits actuels de ce membre, le salon et
la session de lecture.

## Configuration du bot

Définir les valeurs suivantes dans l’environnement privé du processus.

| Variable | Valeur attendue |
| --- | --- |
| `REMOTE_CONTROL_URL` | Origine HTTPS seule, par exemple `https://admin.example.invalid`, sans chemin, identifiants, paramètres ni fragment. |
| `REMOTE_CONTROL_TOKEN` | Secret partagé avec le service, distinct du jeton Discord. |
| `REMOTE_CONTROL_SITE_TOKEN` | Jeton de service supplémentaire si le site privé le demande. |

Si le panneau Pterodactyl ne propose pas ces variables, le bot peut lire
`remote-control.json` dans le répertoire privé `DATA_DIR` (8 Kio maximum).
Exemple fictif à compléter sur le serveur uniquement.

```json
{
  "url": "https://admin.example.invalid",
  "token": "",
  "siteToken": ""
}
```

Chaque variable définie dans le processus, même vide, est prioritaire sur le
champ correspondant du fichier. Pour désactiver la passerelle, vider le jeton
partagé dans la configuration effective et redémarrer le bot.

## Échanges avec le tableau de bord

Le bot ouvre uniquement des connexions sortantes. Il envoie son état à
`POST /api/bridge/poll` et transmet les résultats à `POST /api/bridge/result`.
Les redirections sont refusées. Le site doit rattacher chaque commande à
l’instance courante du bot, conserver son identifiant jusqu’à l’accusé de
réception ou à l’expiration et ne jamais la transférer à une nouvelle instance.
Le bot rejette une commande expirée ou dont la durée de validité dépasse
60 secondes.

Le tableau de bord peut demander une lecture, une pause, une reprise, un
changement de piste, de position ou de volume, un arrêt, le vidage de la file
ou le départ du salon vocal. Les réglages restent modifiables via `/settings`.

Pour le tableau de bord utilisant Discord OAuth, réserver au serveur du site
`REMOTE_CONTROL_BOT_ID`, `DISCORD_OAUTH_CLIENT_ID` et
`DISCORD_OAUTH_CLIENT_SECRET`. Enregistrer l’URL de retour correspondant à
l’origine du site, par exemple `https://admin.example.invalid/api/auth/discord/callback`.

## Diagnostic depuis la console du bot

Ces commandes fonctionnent indépendamment de la passerelle. Les saisir dans
la console du processus, par exemple celle de Pterodactyl.

```text
lolbot:log-level TRACE 300
lolbot:diagnose-network
```

La première commande active les journaux détaillés puis restaure le niveau
précédent. La durée va de 1 à 3 600 secondes, avec 300 secondes par défaut.
La seconde vérifie la résolution DNS de `discord.com` et `gateway.discord.gg`
et l’accès HTTPS à la passerelle publique de Discord. Chaque vérification
dispose de cinq secondes. Attendre au moins trente secondes entre deux lancements.
