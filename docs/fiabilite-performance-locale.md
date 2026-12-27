# Fiabilité et performances de LolBot

Vérifications locales du 27 décembre 2026 sur la branche `pre-prod`, à partir de `d7008d1` (1.2.4). La référence initiale passait ses 223 tests. Les scénarios ci-dessous reproduisent des défauts qui pouvaient passer inaperçus dans cette suite.

**Résultat principal.** Le premier son respecte le volume demandé. Une commande retardée par Discord ne doit plus supprimer la lecture qui vient de démarrer. Les deux lecteurs locaux ont produit toutes les trames prévues. La capacité de 5 à 20 écoutes simultanées sur Raynor reste à mesurer.

**Validation finale.** Les 514 tests ont réussi en exécution normale et avec mesure de couverture, sans échec, annulation ni test ignoré. TypeScript a validé le bot et, séparément, les fichiers de test modifiés ou ajoutés. La compilation a produit 60 fichiers JavaScript dans un dossier de sortie distinct.

## Ce qui change pour les membres

| Situation reproduite | Comportement vérifié | Tests |
|---|---|---|
| La page 2 de `/queue` ne contient plus de piste quand on clique sur Supprimer | Les dix pistes de la page 1 restent intactes. La vue se met à jour et demande une nouvelle action. | [Vues périmées](../test/queue-view-stale.test.ts) |
| Deux ajouts du même titre, double démarrage ou `/skip` pendant un second chargement | Le lecteur distingue les occurrences et ne saute que la piste visée. | [Transitions de file](../test/queue-manager-behavior.test.ts) |
| Une recherche démarre, puis un arrêt et une nouvelle recherche se croisent | Seule la demande antérieure est annulée. Les tests inversent les ordres de résolution avec et sans file existante. | [Commandes de lecture](../test/play-session.test.ts) |
| Un déplacement vocal ou un ancien bouton arrive trop tard | Un changement de salon attend la confirmation du bot par Discord. Le bouton doit encore appartenir à la bonne lecture. | [Commandes](../test/command-session.test.ts) et [boutons](../test/now-playing-behavior.test.ts) |
| Une piste en pause à 12 s ne redémarre pas à 35 s après un `/seek` | Le bot tente une fois de rétablir les 12 s et la pause. La piste suivante reste disponible. | [Lecteur vocal réel, connexion simulée](../test/voice-transitions.test.ts) |
| La piste A se termine pendant une reconnexion et B démarre | La réponse tardive de A conserve la connexion et la file de B. | [Reconnexion](../test/voice-transitions.test.ts) |
| Une reprise échoue après un redémarrage | Le bouton reste utilisable jusqu'à l'échéance initiale de 24 h. Une connexion vide déjà établie dans le bon salon peut servir. Droits, salon et session sont revérifiés. | [Sauvegardes et reprises](../test/queue-recovery-regression.test.ts) |
| La première piste d'une playlist échoue | La réponse distingue l'échec total et le démarrage confirmé d'une autre piste. | [Playlists](../test/play-session.test.ts) |
| Un serveur arrête la musique, un autre joue toujours | La présence reste active. Les envois rapprochés sont regroupés et plafonnés à cinq par fenêtre de 20 s. | [Présence](../test/presence.test.ts) |

## Travail évité

Ces nombres comptent des opérations dans les mêmes scénarios locaux. Ils ne permettent pas de déduire un pourcentage de CPU économisé sur l'hébergeur.

| Scénario | Avant | Après |
|---|---:|---:|
| 100 ajouts séparés, reprise désactivée, après la purge initiale | 100 copies, 5 050 pistes examinées | 0 copie, 0 piste examinée |
| Même scénario, sauvegarde automatique | 100 minuteurs, 1 suppression supplémentaire | 0 minuteur, 0 suppression supplémentaire |
| Deux fondus pendant un même tour de la boucle Node | 2 parcours synchrones du cache | 1 parcours différé, aucun dans le mixeur |
| 1 000 arrêts de préchargement simulés | 2 000 entrées vides conservées | 0 |
| Une piste absente lors d'un préchargement | 2 défauts de cache comptés | 1 |
| Dix demandes identiques pour le message « En lecture » | 10 éditions | 1 édition |
| Un serveur A attend Discord et B doit actualiser son message | 0 édition de B avant la libération de A | 1 édition de B avant la libération de A |

Le [nettoyage du cache](../src/services/QueueManager.ts) relit les files au moment du passage différé. Les [tests du cache](../test/media-cache-behavior.test.ts) couvrent les téléchargements partagés et les fichiers encore utilisés. Les [tests de ressources](../test/audio-resource-cleanup.test.ts) vérifient la libération après erreur. La désactivation de la reprise garde sa purge initiale et ses tentatives en cas d'erreur disque.

## Audio mesuré hors ligne

Le [contrôle audio](../scripts/check-audio-offline.mjs) lance FFmpeg sur des signaux synthétiques. Il fait jouer deux ressources en parallèle, décode leurs paquets Opus et compare les niveaux et les fréquences. Il interdit les accès réseau, vérifie la fermeture des processus et des flux puis retire ses fichiers temporaires.

- À 50 % demandé, les huit premières trames de 20 ms sortaient à plein niveau. Le gain mesuré sur ces 160 ms vaut désormais **0,503**, comme entre 1,4 et 1,7 s. La mesure porte sur l'amplitude efficace du signal.
- Le fondu de 600 ms entre 500 Hz et 1 500 Hz conserve les deux sources au milieu, sans fuite vers l'autre lecteur. Les 150 et 120 trames utiles sont présentes, avec cinq trames de silence terminales par lecteur.
- Avec Opus natif, les intervalles maximaux entre trames ont été de 23,5 et 25,3 ms pour les deux lecteurs. Lors d'un essai précédent avec le codec de secours sur le même Mac très chargé, ils ont atteint 81,3 et 100,0 ms malgré une moyenne proche de 50 trames par seconde. La charge différait entre ces essais. Ils ne permettent donc pas de comparer les performances des codecs.
- Un changement de volume sur un flux Opus transmis directement peut nécessiter une nouvelle préparation. Le bot suspend alors brièvement ce flux à la position courante pour éviter de rejouer les dernières secondes. Une application impossible est signalée au membre.

Pour la version 1.2.5, les 514 tests et le contrôle audio ont réussi sous macOS avec Node 24.22.2 et FFmpeg dans deux installations séparées. La première utilisait `opusscript` et la seconde `@discordjs/opus` compilé sur le Mac. Les deux ont produit les 270 trames attendues. Les connexions vocales, les recherches distantes et les téléchargements sont simulés.

## Plusieurs serveurs

Les [essais à 5 et 20 serveurs simulés](../test/play-session.test.ts) lancent une demande du même titre partout. Sur un seul serveur, un membre arrête la recherche et lance un autre titre. Les réponses aux recherches initiales arrivent ensuite dans l'ordre inverse. Chaque file conserve le bon titre, y compris celle qui a redémarré. Le compteur de lectures actives revient à sa valeur initiale après les départs.

Les tests de 10 et 25 files indépendantes et les 20 démarrages du test de présence complètent cette vérification. Ils mesurent l'isolation logique. La capacité réelle dépend aussi du réseau, du codec, des effets, des processus multimédias et de la charge des autres services.

## Retrouver un incident

`/stats` présente les latences de recherche, de connexion, de préparation audio, de démarrage interne et de la commande `/play` lorsqu'une piste de cette commande démarre immédiatement. Pour chaque étape, le p95 porte sur les 200 dernières mesures au maximum. Le nombre d'échantillons accompagne le résultat. Une connexion réutilisée n'ajoute pas un faux délai de 0 ms. Les étapes réellement effectuées restent mesurées si la lecture échoue.

Une ligne `runtime_metrics` regroupe quatre relevés espacés de 15 s. Elle conserve les pics, les compteurs cumulés et les latences de la minute. Pour une minute dépassant 200 mesures sur une étape, le p95 utilise les 200 dernières et le total est indiqué. Une lecture active nécessite une piste, un lecteur en lecture et une connexion prête. Cette mesure ne compte pas les auditeurs.

Le [journal local](../src/services/IncidentJournal.ts) écrit dans `DATA_DIR/incidents/*.jsonl`. Pour examiner une coupure, retrouver son heure UTC puis regrouper les lignes portant le même `operationId`. Vérifier la dernière issue, notamment après un redémarrage de flux suivi d'une nouvelle coupure. L'enregistrement contient la version du code, l'étape, l'issue et un motif prédéfini. Il exclut les titres, recherches, URL, messages d'erreur libres et identifiants Discord. Les fichiers de reprise sont distincts et contiennent les informations nécessaires pour reconstruire les pistes.

La rotation s'effectue à l'heure ou à 1 Mio par segment. Les segments les plus anciens sont retirés au premier seuil atteint de 7 jours ou 20 Mio par instance. La file d'écriture accepte 256 événements en attente. `droppedIncidents` indique combien d'événements n'ont pas pu être confirmés depuis le démarrage. Une écriture partielle peut faire compter le lot entier comme perdu. Une panne du disque peut donc laisser des trous dans l'historique.

## Rejouer les vérifications

Dans une copie du dépôt avec les dépendances verrouillées déjà installées, utiliser Node 24 et FFmpeg accessible via le `PATH`. Le test audio est plus lisible lorsqu'il est exécuté seul. Les commandes de test travaillent dans des dossiers temporaires avec des identifiants factices.

```sh
npm run typecheck
npm test
npm run test:coverage
npm run build
npm run test:audio
```

Le rapport de couverture retient les sources TypeScript chargées par les tests. Il donne 86,54 % des lignes, 80,01 % des branches et 78,78 % des fonctions sur ce périmètre. Les tests et les programmes qui simulent FFmpeg ou yt-dlp en sont exclus. La commande de compilation locale peut recevoir un répertoire de sortie distinct via `-- --outDir` afin de préserver une compilation existante.

## Validation différée

Aucune nouvelle guilde, connexion à Discord ou mise en production ne fait partie de ces essais. Lors d'une future campagne, commencer par une écoute de référence, puis augmenter progressivement à 5, 10, 15 et 20 lectures. Contrôler les interruptions audibles, les retards de la boucle Node, les temps de démarrage et les reprises à chaque palier. Mesurer séparément le coût des fondus. Préserver les lectures en cours avant d'envisager un seuil d'admission pour de nouvelles sessions.
