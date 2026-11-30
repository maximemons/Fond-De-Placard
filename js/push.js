// Notifications push (appli fermée) : abonnement Web Push de l'appareil.
//
// L'abonnement est enregistré dans users/{uid}/devices/{id}, lisible par son seul propriétaire.
// Le serveur d'envoi (push/send.mjs, lancé par GitHub Actions) y lit le foyer suivi et la liste
// « sent » des alertes déjà signalées sur cet appareil. L'appli y ajoute aussi les alertes
// qu'elle a déjà montrées elle-même (appli ouverte), pour que le serveur ne les renvoie pas.

import { db } from "./firebase-config.js";
import { state } from "./store.js";
import { VAPID_PUBLIC_KEY } from "./push-config.js";
import {
  doc, getDoc, setDoc, deleteDoc, onSnapshot, updateDoc, arrayUnion, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

export const pushConfigured = () => typeof VAPID_PUBLIC_KEY === "string" && VAPID_PUBLIC_KEY.length > 40;

export function pushSupported() {
  return pushConfigured() && window.isSecureContext
    && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/* ---------- Outils ---------- */

function keyBytes(b64url) {
  const pad = "=".repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob((b64url + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function sameKey(buf, bytes) {
  if (!buf) return false;
  const a = new Uint8Array(buf);
  return a.length === bytes.length && a.every((v, i) => v === bytes[i]);
}

async function deviceIdOf(endpoint) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(hash)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise(r => setTimeout(() => r(null), ms))]);

async function swRegistration() {
  const reg = await withTimeout(navigator.serviceWorker.ready, 10000);
  if (!reg) throw new Error("Service worker indisponible");
  return reg;
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? "Android" : /iPhone|iPad/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows"
    : /Mac OS/i.test(ua) ? "macOS" : /Linux/i.test(ua) ? "Linux" : "Autre";
  const nav = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : "Navigateur";
  return `${nav} · ${os}`;
}

/* ---------- État de l'appareil ---------- */

const device = { id: null, uid: null, hid: null, ready: false, sent: new Set(), unsub: null };
const listeners = new Set();

/** Prévenu quand l'état push de l'appareil change (abonnement, alertes déjà envoyées). */
export function onPushChange(fn) { listeners.add(fn); }
const emit = () => listeners.forEach(fn => { try { fn(); } catch { /* rien */ } });

/** Le serveur suit cet appareil pour le foyer en cours. */
export const pushActive = () => !!device.id && device.uid === state.user?.uid && device.hid === state.hid;
/** La liste des alertes déjà signalées sur cet appareil est chargée. */
export const pushReady = () => pushActive() && device.ready;
/** Alerte déjà signalée sur cet appareil (par le serveur ou par l'appli). */
export const pushAlreadySent = key => device.sent.has(key);

function watchDevice(id, uid, hid) {
  device.unsub?.();
  Object.assign(device, { id, uid, hid, ready: false, sent: new Set(), unsub: null });
  device.unsub = onSnapshot(doc(db, "users", uid, "devices", id), snap => {
    if (device.id !== id) return;
    device.sent = new Set(snap.exists() && Array.isArray(snap.data().sent) ? snap.data().sent : []);
    device.ready = true;
    emit();
  }, () => { device.ready = true; emit(); });
  emit();
}

function forgetDevice() {
  device.unsub?.();
  Object.assign(device, { id: null, uid: null, hid: null, ready: false, sent: new Set(), unsub: null });
  emit();
}

/**
 * Abonne l'appareil (ou rafraîchit son abonnement) et l'enregistre pour le foyer en cours.
 * knownKeys : alertes déjà présentes, considérées comme signalées (seules les suivantes partiront).
 * Lève une erreur si l'abonnement est impossible.
 */
export async function syncPush(knownKeys = []) {
  if (!pushSupported()) throw new Error("Push non disponible");
  if (Notification.permission !== "granted") throw new Error("Notifications non autorisées");
  const uid = state.user?.uid;
  const hid = state.hid;
  if (!uid || !hid) throw new Error("Pas de foyer");

  const reg = await swRegistration();
  const appKey = keyBytes(VAPID_PUBLIC_KEY);
  let sub = await reg.pushManager.getSubscription();
  // Clé VAPID changée : l'ancien abonnement ne marche plus avec le serveur.
  if (sub && !sameKey(sub.options?.applicationServerKey, appKey)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });

  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("Abonnement incomplet");
  const id = await deviceIdOf(json.endpoint);
  const ref = doc(db, "users", uid, "devices", id);

  const prev = await withTimeout(getDoc(ref).then(s => (s.exists() ? s.data() : null)).catch(() => null), 5000);
  const data = {
    endpoint: json.endpoint,
    p256dh: json.keys.p256dh,
    auth: json.keys.auth,
    hid,
    label: deviceLabel(),
    updatedAt: serverTimestamp()
  };
  // Nouvel appareil ou nouveau foyer : ce qui est déjà dans la cloche est connu.
  if (!prev || prev.hid !== hid) data.sent = knownKeys.slice(0, 400);
  // Écriture non attendue au-delà de quelques secondes : hors ligne, Firestore l'enverra plus tard.
  await withTimeout(setDoc(ref, data, { merge: true }), 5000);
  watchDevice(id, uid, hid);
}

/** Note des alertes comme déjà signalées sur cet appareil (montrées par l'appli elle-même). */
export function markPushSent(keys) {
  if (!pushActive() || !keys.length) return;
  const fresh = keys.filter(k => !device.sent.has(k));
  if (!fresh.length) return;
  fresh.forEach(k => device.sent.add(k));
  updateDoc(doc(db, "users", device.uid, "devices", device.id), { sent: arrayUnion(...fresh) }).catch(() => {});
}

/** Désabonne l'appareil : plus aucune notification push (désactivation ou déconnexion). */
export async function stopPush() {
  let { id, uid } = device;
  uid = uid || state.user?.uid;
  forgetDevice();
  try {
    let sub = null;
    if ("serviceWorker" in navigator) {
      const reg = await withTimeout(navigator.serviceWorker.getRegistration(), 3000);
      sub = await reg?.pushManager?.getSubscription();
    }
    if (!id && sub?.endpoint) id = await deviceIdOf(sub.endpoint);
    if (id && uid) await withTimeout(deleteDoc(doc(db, "users", uid, "devices", id)), 3000);
    await sub?.unsubscribe();
  } catch { /* hors ligne : le serveur supprimera l'abonnement expiré */ }
}
