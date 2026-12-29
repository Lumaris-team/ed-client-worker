const PEDAGOGICAL_NAME_CONTEXT = new Set(["matiere", "subject", "discipline", "module", "classe", "salle", "room"]);
const PRIVATE_KEY = /(?:token|cookie|password|motdepasse|authorization|^gtk$|^fa$|^cn$|^cv$|^login$|username|email|^mail$|telephone|phone|adresse|address|^commentaires$|^comments?$|^eleve$|^etudiant$|^student$|^account$|^accounts$|^compte$|^personne$|^utilisateur$|^user$|enseignant|professeur|^prof$|teacher|formateur|personnel|intervenant|responsable|auteur|author|created[_-]?by|id[_-]?(?:auteur|author|prof|teacher|enseignant|intervenant|eleve|etudiant|student|utilisateur|account|compte|personne)|(?:nom|prenom|name|firstname|lastname)[_-]?(?:eleve|etudiant|student|personne|utilisateur|user|account|compte|prof|professeur|enseignant|teacher|intervenant))/i;

/** Remove ED credentials and identity fields while retaining curriculum names. */
export function sanitizeEdImport(value: any, parents: string[] = []): any {
  if (Array.isArray(value)) return value.map((item) => sanitizeEdImport(item, parents));
  if (!value || typeof value !== "object") return value;

  const out: any = Object.create(null);
  for (const [key, child] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (PRIVATE_KEY.test(key)) continue;
    if (["nom", "prenom", "name", "firstname", "lastname"].includes(lower) &&
        !parents.some((parent) => PEDAGOGICAL_NAME_CONTEXT.has(parent.toLowerCase()))) continue;
    out[key] = sanitizeEdImport(child, [...parents.slice(-3), key]);
  }
  return out;
}
