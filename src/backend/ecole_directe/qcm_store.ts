// Mémoire persistante des réponses au QCM 2FA ÉcoleDirecte — stockée dans
// school_data (D1) pour survivre à tout : une question répondue une fois est
// reconnue automatiquement par tous les clients (web, iOS, cron, refresh en
// arrière-plan). Sans elle, chaque session froide retombe sur le
// questionnaire aléatoire et bloque en attendant une réponse manuelle.

const norm = (s: any) =>
  String(s ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

let ready: Promise<void> | null = null;

function ensureTable(env): Promise<void> {
  const db = env?.SCHOOL_DATA;
  if (!db) return Promise.resolve();
  if (!ready) {
    ready = db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ed_qcm_answers (
          question_norm TEXT PRIMARY KEY,
          question TEXT NOT NULL,
          answer TEXT NOT NULL,
          answer_norm TEXT NOT NULL,
          uses INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`
      )
      .run()
      .then(() => undefined)
      .catch((e) => {
        ready = null;
        console.log("ed_qcm_answers ensure failed:", e?.message || e);
      });
  }
  return ready;
}

// Renvoie la proposition connue pour cette question, ou null. La réponse
// mémorisée doit toujours figurer parmi les propositions actuelles — ED
// peut varier les choix d'une session à l'autre.
export async function lookupQcmAnswer(env, question, propositions): Promise<string | null> {
  try {
    await ensureTable(env);
    const db = env?.SCHOOL_DATA;
    if (!db || !question) return null;
    const row = await db
      .prepare("SELECT answer, answer_norm FROM ed_qcm_answers WHERE question_norm = ?")
      .bind(norm(question))
      .first();
    if (!row?.answer) return null;
    const answerNorm = String(row.answer_norm || norm(row.answer));
    const match = (propositions || []).find((p) => norm(p) === answerNorm);
    return match || null;
  } catch {
    return null;
  }
}

// Mémorise question → réponse après une validation réussie. Best-effort :
// une erreur D1 ne doit jamais faire échouer le login.
export async function recordQcmAnswer(env, question, answer): Promise<void> {
  try {
    if (!question || !answer) return;
    await ensureTable(env);
    const db = env?.SCHOOL_DATA;
    if (!db) return;
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO ed_qcm_answers (question_norm, question, answer, answer_norm, uses, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(question_norm) DO UPDATE SET
           question = excluded.question,
           answer = excluded.answer,
           answer_norm = excluded.answer_norm,
           uses = ed_qcm_answers.uses + 1,
           updated_at = excluded.updated_at`
      )
      .bind(norm(question), String(question), String(answer), norm(answer), now, now)
      .run();
  } catch (e) {
    console.log("recordQcmAnswer failed:", e?.message || e);
  }
}
