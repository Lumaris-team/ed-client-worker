import { edFetch } from "./net.js";
import { getCacheValue } from "../cache/get.js";
import { setCacheValue } from "../cache/set.js";

// ÉcoleDirecte Cloud + espaces de travail — mirrors the official app routes
// (see ecoledirecte-api-docs / wrapdirecte):
//   student cloud : /v3/cloud/E/{eleveId}.awp        (mutable)
//   workspace cloud: /v3/cloud/W/{workspaceId}.awp   (read-only for us)
//   workspaces     : /v3/E/{eleveId}/espacestravail*.awp
//   upload         : /v3/televersement.awp?verbe=post&mode=CLOUD&dest={dir}
//   download       : /v3/telechargement.awp?verbe=get (urlencoded fields)
// Nodes are identified by their UNC path (\{RNE}\E\{id}\… / \{RNE}\W\{id}\…).

const ED_VERSION = "4.75.0";

function sessionParts(informations) {
  const source = informations?.resp ?? informations?.json ?? informations ?? {};
  const login = source?.originalLogin ?? source;
  const token = source?.token ?? login?.token ?? null;
  const eleveId = source?.eleveId ?? login?.data?.accounts?.[0]?.id ?? null;
  const rawCookies = source?.cookies ?? informations?.cookies;
  const cookieHeader = Array.isArray(rawCookies) ? rawCookies.join("; ") : String(rawCookies || "");
  return { token, eleveId, cookieHeader };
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
      "User-Agent": env.USER_AGENT || "Lumaris-Dashboard/1.0 (+https://lumaris.fr)",
      "X-Token": token || "",
      "X-Version": ED_VERSION,
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    body: `data=${encodeURIComponent(JSON.stringify(payload ?? {}))}`,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary or empty */ }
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
  const list = Array.isArray(edData(res)) ? edData(res) : [];
  return {
    workspaces: list.map((w) => ({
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

// Joins a workspace when the student isn't a member yet — needed before its
// cloud can be listed. Cached 30 min so browsing doesn't re-join every time.
async function ensureWorkspaceAccess(env, informations, wsId) {
  const cacheKey = `edWsJoin_${wsId}`;
  const cached = await getCacheValue(cacheKey);
  if (cached && (Date.now() - Number(cached.at || 0)) < 30 * 60 * 1000) return;

  const s = sessionParts(informations);
  const detail = await edCall(env,
    `https://api.ecoledirecte.com/v3/E/${s.eleveId}/espacestravail/${wsId}.awp`,
    s, "get", {});
  const w = edData(detail);
  if (!w || typeof w !== "object") return;
  if (w.estMembre) {
    await setCacheValue(cacheKey, { ok: true, at: Date.now() });
    return;
  }
  // Rejoindre : mêmes champs que Workspace sauf type/creeLe + cloudLibelle/fullLoaded.
  const { type, creeLe, ...fields } = w;
  await edCall(env,
    `https://api.ecoledirecte.com/v3/E/${s.eleveId}/espacestravail/${wsId}/acces.awp`,
    s, "post", { ...fields, cloudLibelle: w.titre || "", fullLoaded: false })
    .catch(() => null);
  await setCacheValue(cacheKey, { ok: true, at: Date.now() });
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
    link: n.url || null,                 // link nodes carry their URL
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
    await ensureWorkspaceAccess(env, informations, wsId).catch(() => {});
  } else {
    throw new Error(`scope cloud invalide: ${scope}`);
  }

  const res = await edCall(env, `https://api.ecoledirecte.com${cloudPath}`,
    s, "get", { profondeur: 3 },
    idfolder ? { idfolder } : {});

  const data = edData(res);
  if (res.json?.code && res.json.code !== 200) {
    throw new Error(res.json.message || `Cloud ED erreur ${res.json.code}`);
  }
  const nodes = Array.isArray(data) ? data : (Array.isArray(data?.children) ? data.children : []);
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

function requireStudentScope(scope) {
  if (scope !== "E") throw new Error("Seul le cloud élève est modifiable — les espaces de travail sont en lecture seule.");
}

export async function EDcloudMkdir(env, informations, { parent, name }) {
  const s = requireSession(informations);
  requireStudentScope("E");
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/cloud/E/${s.eleveId}.awp`,
    s, "post", {
      parentNode: { id: parent, type: "folder" },
      libelle: String(name || "").trim(),
      typeRessource: "folder",
    });
  if (res.json?.code && res.json.code !== 200) {
    throw new Error(res.json.message || `Création dossier impossible (${res.json.code})`);
  }
  return { ok: true, node: normalizeNode(edData(res)) };
}

// node = the full node object returned by the listing (its `id` UNC is what
// ED needs, extra fields are ignored).
export async function EDcloudRename(env, informations, { node, newLibelle }) {
  const s = requireSession(informations);
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/cloud/E/${s.eleveId}.awp`,
    s, "put", { node, newLibelle: String(newLibelle || "").trim() });
  if (res.json?.code && res.json.code !== 200) {
    throw new Error(res.json.message || `Renommage impossible (${res.json.code})`);
  }
  return { ok: true, result: edData(res) };
}

export async function EDcloudDelete(env, informations, { nodes }) {
  const s = requireSession(informations);
  const list = Array.isArray(nodes) ? nodes : [nodes];
  if (!list.length) throw new Error("Aucun élément à supprimer.");
  const res = await edCall(env,
    `https://api.ecoledirecte.com/v3/cloud/E/${s.eleveId}/visibility.awp`,
    s, "delete", { tabNodes: list });
  if (res.json?.code && res.json.code !== 200) {
    throw new Error(res.json.message || `Suppression impossible (${res.json.code})`);
  }
  return { ok: true };
}

// Upload into the student cloud — televersement.awp takes raw multipart, the
// client file is forwarded under the "file" field like the official app.
export async function EDcloudUpload(env, informations, formData, dest) {
  const s = requireSession(informations);
  const file = formData?.get?.("file");
  if (!file) throw new Error("Fichier manquant dans la requête.");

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
      "User-Agent": env.USER_AGENT || "Lumaris-Dashboard/1.0 (+https://lumaris.fr)",
      "X-Token": s.token || "",
      "X-Version": ED_VERSION,
      ...(s.cookieHeader ? { Cookie: s.cookieHeader } : {}),
    },
    body: fd,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  if (json?.code && json.code !== 200) {
    throw new Error(json.message || `Envoi impossible (${json.code})`);
  }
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
        "User-Agent": env.USER_AGENT || "Lumaris-Dashboard/1.0 (+https://lumaris.fr)",
        "X-Token": s.token || "",
        "X-Version": ED_VERSION,
        ...(s.cookieHeader ? { Cookie: s.cookieHeader } : {}),
      },
      body: body.toString(),
    });

  const ct = res.headers.get("content-type") || "";
  if (ct.includes("json") || ct.includes("text/html")) {
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    throw new Error(json?.message || `Téléchargement impossible (HTTP ${res.status})`);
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
