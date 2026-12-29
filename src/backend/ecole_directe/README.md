# ÉcoleDirecte — flux envoyés par le client

`ed-client-worker` ne se connecte pas à ÉcoleDirecte et ne reçoit ni identifiants, ni GTK, ni cookie, ni jeton de session. Le site et l’app iOS appellent ÉcoleDirecte depuis l’appareil, retirent les champs privés des flux, puis envoient les notes, devoirs et emplois du temps nécessaires aux miroirs Lumaris.

## Routes internes

Le worker est appelé par liaison de service depuis `main-client-worker`.

| Route | Méthode | Usage |
| --- | --- | --- |
| `/import` | `POST` | Valide et synchronise `{ payloads: { grades?, homeworks?, timetable? } }` |
| `/homeworks/done` | `POST` | Confirme une modification faite sur l’appareil et actualise le miroir |
| `/homeworks/queue-done` | `POST` | Enregistre l’état demandé quand aucun appareil ne peut joindre ED directement |
| `/homeworks/pending` | `GET` | Renvoie les changements à appliquer au prochain accès ED de l’iPhone |
| `/grades` | `GET` | Renvoie les notes synchronisées |
| `/averages` | `GET` | Calcule les moyennes depuis le miroir |
| `/new-grades` | `GET` | Renvoie les notes signalées comme nouvelles |
| `/homeworks` | `GET` | Renvoie les devoirs synchronisés |
| `/timetable` | `GET` | Renvoie la grille synchronisée |
| `/subjects` | `GET` | Agrège les matières à partir des flux stockés |

Les anciennes routes de connexion, de QCM et de fichiers n’existent plus. Les fichiers restent sur ÉcoleDirecte ; leur contenu est téléchargé directement par le site ou l’app. Lumaris ne reçoit que les métadonnées nécessaires au rattachement des fichiers.

## Données conservées

Le worker écrit uniquement les tables `ed_marks`, `ed_homeworks`, `ed_homework_sync_queue` et `ed_timetable` de `school_data`. La file contient seulement l’identifiant du devoir, son état demandé et la date de mise en file. Avant toute écriture des flux, le worker retire récursivement les jetons, cookies, identifiants personnels et champs de nom liés aux élèves ou au personnel, tout en préservant les noms de matières et les dates utiles. Les endpoints de lecture appliquent aussi le filtre aux anciennes lignes.

L’import est limité à 4 Mo et doit contenir au moins un flux exploitable. Le parseur accepte aussi les champs `data` qu’ÉcoleDirecte sérialise parfois en chaîne JSON, notamment pour l’emploi du temps. Les traitements de devoirs et notifications restent exécutés après l’écriture des miroirs, sans accès à une session ÉcoleDirecte.

## Anciennes tables

Les anciennes versions ont pu créer `ed_session` (GTK, cookies, jeton et réponse de login), `ed_device` et `ed_imports`. Le code courant ne les lit et ne les écrit plus. Après validation, elles peuvent être supprimées de la D1 `school_data` avec les commandes Wrangler indiquées dans la livraison.
