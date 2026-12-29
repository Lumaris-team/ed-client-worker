import test from "node:test";
import assert from "node:assert/strict";
import "./resolve.mjs";

const { EDsubjectsFromMirrors } = await import("../src/backend/ecole_directe/subjects.ts");

test("ED subject picker includes mirrors and three-month timetable summaries without creating Lumaris subjects", async () => {
  const timetable = JSON.stringify({
    coursesNext3Months: [{ subject: "Histoire" }],
    semaineA: { lundi: [{ horaireDebut: "08:00", horaireFin: "09:00", libelleCourt: "Physique" }] },
    semaineB: { lundi: [] },
  });
  const homework = JSON.stringify({ aFaire: { matiere: { id: 101, code: "MAT", libelle: "Mathématiques" } } });
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      return {
        bind() { return this; },
        async run() { return { success: true, meta: { changes: 0 } }; },
        async first() {
          return sql.includes("SELECT payload FROM ed_timetable") ? { payload: timetable } : null;
        },
        async all() {
          if (sql.includes("SELECT raw FROM ed_homeworks")) return { results: [{ raw: homework }] };
          if (sql.includes("SELECT DISTINCT matiere FROM ed_marks")) return { results: [{ matiere: "Philosophie" }] };
          return { results: [] };
        },
      };
    },
  };

  const result = await EDsubjectsFromMirrors({ SCHOOL_DATA: db });
  assert.equal(result.ok, true);
  assert.deepEqual(result.subjects.map((subject) => subject.name), ["Histoire", "Mathématiques", "Physique", "Philosophie"].sort((a, b) => a.localeCompare(b, "fr")));
  const maths = result.subjects.find((subject) => subject.name === "Mathématiques");
  assert.equal(maths.id, 101);
  assert.equal(maths.code, "MAT");
  assert.ok(queries.every((sql) => !/^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql)));
});
