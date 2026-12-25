import { edFetch } from "./net.js";

// ÉcoleDirecte Cloud + espaces de travail — mirrors the official app routes
// (see ecoledirecte-api-docs / wrapdirecte):
//   student cloud : /v3/cloud/E/{eleveId}.awp        (mutable)
//   workspace cloud: /v3/cloud/W/{workspaceId}.awp   (read-only for us)
//   workspaces     : /v3/E/{eleveId}/espacestravail*.awp
//   upload         : /v3/televersement.awp?verbe=post&mode=CLOUD&dest={dir}
//   download       : /v3/telechargement.awp?verbe=get (urlencoded fields)
// Nodes are identified by their UNC path (\{RNE}\E\{id}\… / \{RNE}\W\{id}\…).

const ED_VERSION = "6.15.1";

export function sessionParts(informations) {
  const source = informations?.resp ?? informations?.json ?? informations ?? {};
  const login = source?.originalLogin ?? source;
  const token = informations?.token ?? source?.token ?? login?.token ?? null;
  const eleveId = informations?.eleveId ?? source?.eleveId ?? login?.data?.accounts?.[0]?.id ?? null;
  const rawCookies = informations?.cookies ?? source?.cookies;
  const cookieHeader = Array.isArray(rawCookies) ? rawCookies.map(c => String(c).split(";")[0]).join("; ") : String(rawCookies || "");
  return { token, eleveId, cookieHeader };
}

function checkResponse(res, json) {
  const code = Number(json?.code ?? res.status);
  if ([401,403,520,525].includes(code) || [401,403].includes(res.status))
    throw new Error("Session ÉcoleDirecte expirée.");
  if (!res.ok || !json || typeof json !== "object" || code !== 200 || json.error || json.success === false)
    throw new Error("Réponse ÉcoleDirecte invalide.");
}

function checkPath(path, s, scope = "E", allowRoot = true) {
  if (typeof path !== "string" || (!allowRoot && !path.trim()) || /[\u0000-\u001f/]/.test(path))
    throw new Error("Chemin invalide.");
  const parts = path.split("\\").filter(Boolean);
  if (parts.some(p => [".",".."].includes(p.trim()))) throw new Error("Chemin invalide.");
  if (path.includes("\\") && parts.length) {
    const [entity, id] = scope === "E" ? ["E", String(s.eleveId)] : scope.split(":");
    if (parts[1] !== entity || parts[2] !== id || (!allowRoot && parts.length < 4))
      throw new Error("Chemin hors de cet espace.");
  }
}

function fileName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name === "." || name === ".." || /[\u0000-\u001f\\/]/.test(name))
    throw new Error("Nom de fichier invalide.");
  return name;
}

// Standard ED call: POST <url>?verbe=<verb>&… with body data=<json>.
async function edCall(env, url, { token, cookieHeader }, verb, payload, extraParams = {}) {
  const u = new URL(url);
  u.searchParams.set("verbe", verb);
  u.searchParams.set("v", ED_VERSION);
  for (const [k, val] of Object.entries(extraParams)) {
    if (val !== undefined && val !== null && val !== "") u.searchParams.set(k, String(val));
  }
  const res = await edFetch(env, u.toString(), {
    method: "POST",
    headers: {
      "Accept": "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": env.USER_AGENT || "EDMOBILE",
      "X-Token": token || "",
      "X-Version": ED_VERSION,
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    body: `data=${encodeURIComponent(JSON.stringify(payload ?? {}))}`,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary or empty */ }
  checkResponse(res, json);
  return { status: res.status, json, text, headers: res.headers };
}

function edData(result) {
  const d = result?.json?.data;
  return d === undefined ? result?.json : d;
}

function requireSession(informations) {
  const { token, eleveId, cookieHeader } = sessionParts(informations);
  if (!token || !eleveId) {
    throw new Error("Session ÉcoleDirecte incomplète — token ou eleveId manquant.");
  }
  return { token, eleveId, cookieHeader };
}

// ---------- Espaces de travail ----------

export async function EDworkspaces(env, informations) {
  const s = requireSession(informations);
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/E/${s.eleveId}/espacestravail.awp`,
    s, "get", {});
  const data = edData(res);
  const list = Array.isArray(data) ? data : data?.espacesTravail ?? data?.workspaces;
  if (!Array.isArray(list)) throw new Error("Liste des espaces invalide.");
  return {
    workspaces: list.filter(w => w?.id && w.cloud && (w.estMembre !== false || w.estAdmin)).map((w) => ({
      id: w.id,
      titre: w.titre || "",
      description: w.description || "",
      resume: w.resume || "",
      cloud: !!w.cloud,
      discussion: !!w.discussion,
      agenda: !!w.agenda,
      public: !!w.public,
      ouvert: !!w.ouvert,
      estMembre: !!w.estMembre,
      estAdmin: !!w.estAdmin,
      salleDesProfs: !!w.salleDesProfs,
      creePar: w.creePar || "",
      nbMembres: w.nbMembres ?? null,
      couleur: w.couleurEvenementAgenda || "",
      creeLe: w.creeLe || "",
    })),
  };
}

// ---------- Cloud listing ----------

function normalizeNode(n) {
  if (!n || typeof n !== "object") return null;
  const isFolder = n.type === "folder";
  return {
    id: String(n.id || ""),               // UNC path — the deep file reference
    name: String(n.libelle || ""),
    folder: isFolder,
    size: Number(n.taille) || 0,
    date: n.date || "",
    readonly: !!n.readonly,
    loaded: n.isLoaded !== false,        // folders deeper than the depth are lazy
    link: /^https:\/\//i.test(n.url) ? n.url : null,                 // link nodes carry their URL
    owner: n.proprietaire ? `${n.proprietaire.prenom || ""} ${n.proprietaire.nom || ""}`.trim() : "",
  };
}

// scope: "E" (student cloud, mutable) or "W:{workspaceId}" (read-only).
// idfolder: UNC path of the folder to list (empty = cloud root).
export async function EDcloudList(env, informations, scope, idfolder = "") {
  const s = requireSession(informations);
  let cloudPath;
  if (scope === "E") {
    cloudPath = `/v3/cloud/E/${s.eleveId}.awp`;
  } else if (scope.startsWith("W:")) {
    const wsId = scope.slice(2);
    if (!/^\d+$/.test(wsId)) throw new Error("workspace id invalide");
    cloudPath = `/v3/cloud/W/${wsId}.awp`;
  } else {
    throw new Error(`scope cloud invalide: ${scope}`);
  }

  checkPath(idfolder, s, scope);
  const res = await edCall(env, `https://api.ecoledirecte.com${cloudPath}`,
    s, "get", { profondeur: 3 },
    idfolder ? { idfolder } : {});

  const data = edData(res);
  const nodes = Array.isArray(data) ? data : data?.children;
  if (!Array.isArray(nodes)) throw new Error("Dossier invalide.");
  const folders = [];
  const files = [];
  for (const raw of nodes) {
    const n = normalizeNode(raw);
    if (!n || !n.id || n.name === "/") continue;
    (n.folder ? folders : files).push(n);
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { scope, path: idfolder || "", folders, files, readonly: scope !== "E" };
}

// ---------- Cloud mutations (student cloud only — workspaces are read-only) ----------

export async function EDcloudMkdir(env, informations, { parent, name }) {
  const s = requireSession(informations);
  checkPath(parent ?? "", s);
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/cloud/E/${s.eleveId}.awp`,
    s, "post", {
      parentNode: { id: parent, type: "folder" },
      libelle: fileName(name),
      typeRessource: "folder",
    });
  return { ok: true, node: normalizeNode(edData(res)) };
}

// node = the full node object returned by the listing (its `id` UNC is what
// ED needs, extra fields are ignored).
export async function EDcloudRename(env, informations, { node, newLibelle }) {
  const s = requireSession(informations);
  checkPath(node?.id, s, "E", false);
  if (node.readonly) throw new Error("Lecture seule.");
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/cloud/E/${s.eleveId}.awp`,
    s, "put", { node, newLibelle: fileName(newLibelle) });
  return { ok: true, result: edData(res) };
}

export async function EDcloudDelete(env, informations, { nodes }) {
  const s = requireSession(informations);
  const list = Array.isArray(nodes) ? nodes : [nodes];
  for (const node of list) {
    checkPath(node?.id, s, "E", false);
    if (node.readonly) throw new Error("Lecture seule.");
  }
  if (!list.length) throw new Error("Aucun élément à supprimer.");
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/cloud/E/${s.eleveId}/visibility.awp`,
    s, "delete", { tabNodes: list });
  return { ok: true };
}

// Upload into the student cloud — televersement.awp takes raw multipart, the
// client file is forwarded under the "file" field like the official app.
export async function EDcloudUpload(env, informations, formData, dest) {
  const s = requireSession(informations);
  const file = formData?.get?.("file");
  if (!file) throw new Error("Fichier manquant dans la requête.");

  checkPath(dest ?? "", s);
  fileName(file.name);
  const u = new URL("https://api.ecoledirecte.com/v3/televersement.awp");
  u.searchParams.set("verbe", "post");
  u.searchParams.set("mode", "CLOUD");
  u.searchParams.set("dest", String(dest || ""));
  u.searchParams.set("v", ED_VERSION);

  const fd = new FormData();
  fd.append("file", file, file.name || "fichier");
  const res = await edFetch(env, u.toString(), {
    method: "POST",
    headers: {
      "User-Agent": env.USER_AGENT || "EDMOBILE",
      "X-Token": s.token || "",
      "X-Version": ED_VERSION,
      ...(s.cookieHeader ? { Cookie: s.cookieHeader } : {}),
    },
    body: fd,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  checkResponse(res, json);
  return { ok: true, node: normalizeNode(edData({ json })) };
}

// ---------- Download (raw bytes — bypasses the JSON wrapper) ----------

// UNC → owning entity for the `data` field: \{RNE}\E\{id}\… or \{RNE}\W\{id}\…
function entityFromUnc(unc, eleveId) {
  const parts = String(unc || "").split("\\").filter(Boolean);
  if (parts[1] === "W" && /^\d+$/.test(parts[2] || "")) {
    return { idEntity: Number(parts[2]), typeEntity: "W" };
  }
  return { idEntity: eleveId, typeEntity: "E" };
}

// Returns a raw fetch Response — index.ts streams it back to the caller.
export async function EDfileDownload(env, informations, unc) {
  const s = requireSession(informations);
  if (!unc) throw new Error("Chemin de fichier manquant.");

  const entity = entityFromUnc(unc, s.eleveId);
  checkPath(unc, s, entity.typeEntity === "W" ? "W:" + entity.idEntity : "E", false);
  const body = new URLSearchParams();
  body.set("leTypeDeFichier", "CLOUD");
  body.set("fichierId", unc);
  body.set("token", s.token || "");
  body.set("data", JSON.stringify(entity));

  const res = await edFetch(env,
    "https://api.ecoledirecte.com/v3/telechargement.awp?verbe=get&v=" + ED_VERSION, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": env.USER_AGENT || "EDMOBILE",
        "X-Token": s.token || "",
        "X-Version": ED_VERSION,
        ...(s.cookieHeader ? { Cookie: s.cookieHeader } : {}),
      },
      body: body.toString(),
    });

  const ct = res.headers.get("content-type") || "";
  if (!res.ok || (!/attachment/i.test(res.headers.get("content-disposition") || "") && /json|text\/html/i.test(ct))) {
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    checkResponse(res, json);
    throw new Error( `Téléchargement impossible (HTTP ${res.status})`);
  }
  const name = String(unc).split("\\").filter(Boolean).pop() || "fichier";
  return new Response(res.body, {
    status: 200,
    headers: {
      "Content-Type": ct || "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
