import { EDinformations, EDanswerQCM } from "./informations.js";
import { logError, errMsg } from "../../log.js";
import { EDgrades, EDaverages, EDnewgrades } from "./grades.js"
import { EDhomeworks, EDhomeworksDone } from "./homeworks.js"
import { EDtimetable, timetableSnapshotFromD1 } from "./timetable.js"
import { EDsubjects, EDsubjectsFromMirrors } from "./subjects.js"
import { EDsessionStatus, EDimportSession, EDimportGtk, EDimportFull, EDloginCredentials } from "./session.js"
import { EDhomeworksMaybeMirror, EDgradesMaybeMirror, EDaveragesMaybeMirror, EDnewgradesMaybeMirror } from "./mirrors.js"
import { EDworkspaces, EDcloudList, EDcloudMkdir, EDcloudRename, EDcloudDelete, EDcloudUpload } from "./files.js"
import { EDsync } from "./sync.js"

export async function EDfunction (env, subpath, method, headers, body, ctx = null) {
  // After the client hands us a fresh ED session (any import/login path),
  // kick the big SYNC in the background: session stays warm, D1 mirrors are
  // refreshed and new-grade/cancelled-course pushes go out. Throttled inside
  // EDsync so a burst of session calls only syncs once.
  const withSync = async (promise) => {
    const result = await promise;
    // payloads_sync : EDimportFull a déjà poussé les payloads bruts du
    // client dans les miroirs D1 — un EDsync live retenterait les mêmes
    // endpoints depuis l'egress bloqué pour rien.
    if (ctx?.waitUntil && result && typeof result === "object" && !result.error && !result.qcm_required && !result.payloads_sync) {
      ctx.waitUntil(
        EDsync(env).catch((e) => logError("edsync.post_session.failed", { error: errMsg(e) }))
      );
    }
    return result;
  }
  let filter;
  if (headers.get("filter") === "true") {
    filter = true;
  } else {
    filter = false;
  }
  let new_token;
  if (headers.get("new_token") === "true") {
    new_token = true;
  } else {
    new_token = false;
  }
  
  if (subpath === "info" && method === "GET") {
    return await EDinformations(env, new_token)
  }

  // QCM 2FA answer relayed from the client
  if (subpath === "qcm" && method === "POST" && Number.isInteger(body?.choice)) {
    return await EDanswerQCM(env, body.choice, ctx)
  }

  // Manual credential login — client-supplied identifiant/mot de passe when
  // the worker-side update fails. Logs in, caches the session, kicks the
  // D1 refresh jobs; may return { qcm_required } like any cold session.
  if (subpath === "session/login" && method === "POST") {
    return await withSync(EDloginCredentials(env, body, ctx))
  }

  // Session warmth + client-provided session import (native login relay)
  if (subpath === "session" && method === "GET") {
    return await EDsessionStatus(env)
  }
  if (subpath === "session" && method === "POST") {
    return await withSync(EDimportSession(env, body))
  }

  // Client-provided GTK → worker completes the ED login itself. Used when
  // login.awp?gtk=1 is blocked from Worker IPs (browser grabs GTK on
  // ecoledirecte.com where CORS allows it).
  if (subpath === "session/gtk" && method === "POST") {
    return await withSync(EDimportGtk(env, body))
  }

  // Full client-driven import — the browser ran the entire ED flow on
  // ecoledirecte.com (console script) and posts back the session + raw
  // payloads. Stores the session, refreshes D1 via cron jobs, and returns
  // every endpoint in the usual frontend format.
  if (subpath === "session/full" && method === "POST") {
    return await withSync(EDimportFull(env, body, ctx))
  }

  let informations: any;
  try { informations = await EDinformations(env, false); }
  catch (error) {
    if (method !== "GET") throw error;
    const offline = async () => { throw error; };
    let cached;
    if (subpath === "subjects") cached = await EDsubjectsFromMirrors(env);
    if (subpath === "timetable" && filter) cached = await timetableSnapshotFromD1(env);
    if (subpath === "grades") cached = await EDgradesMaybeMirror(env,null,filter,offline);
    if (subpath === "averages") cached = await EDaveragesMaybeMirror(env,null,offline);
    if (subpath === "homeworks") cached = await EDhomeworksMaybeMirror(env,null,filter,offline);
    if (cached && !cached.error) return {...cached,_mirror:true};
    throw error;
  }
  if (informations?.qcm_required) {
    return informations
  }

  // ED Cloud + espaces de travail — listing is read-only for W scopes,
  // mutations only apply to the student cloud (scope "E").
  if (subpath === "files/workspaces" && method === "GET") {
    return await EDworkspaces(env, informations)
  }
  if (subpath.startsWith("files/list/") && method === "GET") {
    const seg = subpath.slice("files/list/".length).split("/");
    const scope = decodeURIComponent(seg[0]); // "E" or "W:{workspaceId}"
    const idfolder = seg[1] ? decodeURIComponent(seg[1]) : "";
    return await EDcloudList(env, informations, scope, idfolder)
  }
  if (subpath === "files/mkdir" && method === "POST") {
    return await EDcloudMkdir(env, informations, body || {})
  }
  if (subpath === "files/rename" && method === "POST") {
    return await EDcloudRename(env, informations, body || {})
  }
  if (subpath === "files/delete" && method === "POST") {
    return await EDcloudDelete(env, informations, body || {})
  }
  if (subpath === "files/upload" && method === "POST") {
    return await EDcloudUpload(env, informations, body, body?.get?.("parent") || "")
  }

  if (
    subpath === "grades" && 
    method === "GET"
  ) {
    // ED bloque l'egress worker → chaque endpoint retombe sur les miroirs
    // D1 (school_data) remplis par les imports client / le cron.
    return await EDgradesMaybeMirror (env, informations, filter, () => EDgrades (env, informations, filter))
  
  } else if (
    subpath === "averages" && 
    method === "GET"
  ) {
    return await EDaveragesMaybeMirror (env, informations, () => EDgrades (env, informations, true))
  
  } else if (
    subpath === "new-grades" && 
    method === "GET"
  ) {
    return await EDnewgradesMaybeMirror (env, informations, () => EDgrades (env, informations, true))
  
  } else if (
    subpath === "homeworks" && 
    method === "GET"
  ) {
    return await EDhomeworksMaybeMirror (env, informations, filter, () => EDhomeworks (env, informations, filter))
  
  } else if (
    subpath === "homeworks" && 
    method === "POST" && 
    /^[1-9]\d*$/.test(body?.id) && Number.isSafeInteger(Number(body?.id)) &&
    ["true", "false", true, false].includes(body?.done)
  ) {
    return await EDhomeworksDone (env, informations, body?.id, body?.done)
  
  } else if (
    subpath === "timetable" && 
    method === "GET"
  ) {
    return await EDtimetable (env, informations, filter)
  
  } else if (
    subpath === "subjects" &&
    method === "GET"
  ) {
    const liveSubjects = await EDsubjects (env, informations)
    // ED bloque l'egress worker → le live remonte souvent une liste vide.
    // Les miroirs D1 (remplis par les payloads des clients via session/full)
    // prennent alors le relais — c'est eux qui alimentent subjects-sync.
    if (liveSubjects.subjects.length > 0) {
      return liveSubjects
    }
    return await EDsubjectsFromMirrors (env)
  
  } else {
    return "There is no ed features matching with your request"
  }
}
