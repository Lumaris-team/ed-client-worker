import { EDinformations, EDanswerQCM } from "./informations.js";
import { EDgrades, EDaverages, EDnewgrades } from "./grades.js"
import { EDhomeworks, EDhomeworksDone } from "./homeworks.js"
import { EDtimetable } from "./timetable.js"
import { EDsubjects } from "./subjects.js"
import { EDsessionStatus, EDimportSession, EDimportGtk, EDimportFull, EDloginCredentials } from "./session.js"

export async function EDfunction (env, subpath, method, headers, body, ctx = null) {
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
    return await EDloginCredentials(env, body, ctx)
  }

  // Session warmth + client-provided session import (native login relay)
  if (subpath === "session" && method === "GET") {
    return await EDsessionStatus(env)
  }
  if (subpath === "session" && method === "POST") {
    return await EDimportSession(env, body)
  }

  // Client-provided GTK → worker completes the ED login itself. Used when
  // login.awp?gtk=1 is blocked from Worker IPs (browser grabs GTK on
  // ecoledirecte.com where CORS allows it).
  if (subpath === "session/gtk" && method === "POST") {
    return await EDimportGtk(env, body)
  }

  // Full client-driven import — the browser ran the entire ED flow on
  // ecoledirecte.com (console script) and posts back the session + raw
  // payloads. Stores the session, refreshes D1 via cron jobs, and returns
  // every endpoint in the usual frontend format.
  if (subpath === "session/full" && method === "POST") {
    return await EDimportFull(env, body, ctx)
  }

  const informations: any = await EDinformations(env, false)
  if (informations?.qcm_required) {
    return informations
  }
  if (
    subpath === "grades" && 
    method === "GET"
  ) {
    return await EDgrades (env, informations, filter)
  
  } else if (
    subpath === "averages" && 
    method === "GET"
  ) {
    return await EDaverages (await EDgrades (env, informations, true))
  
  } else if (
    subpath === "new-grades" && 
    method === "GET"
  ) {
    return await EDnewgrades (await EDgrades (env, informations, true))
  
  } else if (
    subpath === "homeworks" && 
    method === "GET"
  ) {
    return await EDhomeworks (env, informations, filter)
  
  } else if (
    subpath === "homeworks" && 
    method === "POST" && 
    /^\d{5}$/.test(body?.id) &&
    ["true", "false"].includes(body?.done)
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
    return await EDsubjects (env, informations)
  
  } else {
    return "There is no ed features matching with your request"
  }
}
