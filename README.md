# ed-client-worker

Internal **ÉcoleDirecte mirror API** for Lumaris. The worker has no public URL and is reached through the `ED_CLIENT` service binding declared by other Lumaris workers.

## Data flow

The website and iOS app authenticate with ÉcoleDirecte directly on the user's device. They send only filtered grades, homework and timetable feeds to `POST /api/ed/import`. This worker validates those feeds and updates the account's `school_data` D1 mirrors. It never logs in to ÉcoleDirecte and never stores a session, GTK, cookie or token.

The site and app read the mirrors through the worker. File listing, file transfer and homework completion are performed directly on the device; only useful file metadata and a minimal homework completion flag are synchronized with Lumaris.

## Internal routes

| Route | Method | Purpose |
| --- | --- | --- |
| `/import` | POST | Validate and synchronize filtered client feeds |
| `/homeworks/done` | POST | Update a mirror from `{ id, done }` |
| `/grades` | GET | Read synchronized grades |
| `/averages` | GET | Calculate averages from mirrored grades |
| `/new-grades` | GET | Read grades marked new by the latest device sync |
| `/homeworks` | GET | Read synchronized homework |
| `/timetable` | GET | Read the normalized timetable grid |
| `/subjects` | GET | Aggregate subjects from mirrored feeds |

The normalized timetable snapshot also carries `schoolBreaks`: up to the next
three months of dated entries explicitly labelled as vacances, congés, jours
fériés or school closure in the client's ED timetable feed. Older raw snapshots
are interpreted on read when possible. This metadata is derived from the
sanitized timetable feed and is not fetched by the worker.

Login, QCM, account identity and file relay routes have been removed.

## D1

The worker writes `ed_marks`, `ed_homeworks` and `ed_timetable` in `school_data`. Import and read paths filter sensitive identity and credential fields. The updater schema is maintained in `update-client-account/src/database/schema.ts` and `schema.json`.

Previous versions could leave `ed_session`, `ed_device` and `ed_imports` tables in existing databases. They are unused by this worker and can be dropped after the code update with the Wrangler commands included in the delivery.

## Deployment

`update-client-account` deploys this worker from its `CONFIGURATION`. Keep the `ED_CLIENT` service bindings in `main-client-worker` and `update-client-account`; those callers use mirror reads and do not receive ÉcoleDirecte credentials.
