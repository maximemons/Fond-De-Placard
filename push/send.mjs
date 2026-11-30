// Envoi des notifications push (appli fermée), lancé régulièrement par GitHub Actions
// (.github/workflows/push.yml). Rien à héberger, rien à payer.
//
// Pour chaque appareil abonné (users/{uid}/devices/{id}) :
//  1. on vérifie que son propriétaire est toujours membre du foyer suivi ;
//  2. on calcule les alertes du foyer avec js/alerts.js (exactement comme la cloche de l'appli) ;
//  3. on envoie celles qui ne figurent pas encore dans « sent », puis on met « sent » à jour.
// Les abonnements expirés (appli désinstallée, notifications coupées) sont supprimés.
//
// Variables d'environnement :
//  FIREBASE_SERVICE_ACCOUNT  JSON du compte de service Firebase (secret GitHub)
//  VAPID_PRIVATE_KEY         clé privée VAPID (secret GitHub) ; la clé publique est lue dans js/push-config.js
//  VAPID_SUBJECT             facultatif : mailto:… ou https://… (par défaut l'adresse GitHub Pages)
//  QUIET_START / QUIET_END   heures calmes, pas d'envoi entre les deux (22 et 7 par défaut, heure de TZ)
//  PUSH_TEST=true            envoie une notification de test à tous les appareils, sans rien d'autre
//  TZ=Europe/Paris           fuseau des dates limites (« périme aujourd'hui ») et des heures calmes

import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import webpush from "web-push";
import { computeAlerts, notificationsFor } from "../js/alerts.js";
import { lotsOf } from "../js/dlc.js";
import { VAPID_PUBLIC_KEY } from "../js/push-config.js";

const env = process.env;
const log = (...a) => console.log(...a);

function quietNow() {
  const start = Number(env.QUIET_START ?? 22);
  const end = Number(env.QUIET_END ?? 7);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  const h = new Date().getHours();
  return start > end ? (h >= start || h < end) : (h >= start && h < end);
}

function defaultSubject() {
  const [owner, repo] = String(env.GITHUB_REPOSITORY || "").split("/");
  return owner && repo ? `https://${owner.toLowerCase()}.github.io/${repo}/` : "https://github.com";
}

/* ---------- Démarrage ---------- */

const test = env.PUSH_TEST === "true";

if (!env.FIREBASE_SERVICE_ACCOUNT || !env.VAPID_PRIVATE_KEY || !VAPID_PUBLIC_KEY) {
  log("Notifications push pas encore configurées (secrets FIREBASE_SERVICE_ACCOUNT, VAPID_PRIVATE_KEY",
    "et clé publique dans js/push-config.js) : rien à faire.");
  process.exit(0);
}
if (!test && quietNow()) {
  log("Heures calmes : les alertes partiront à la fin de la nuit.");
  process.exit(0);
}

let account;
try { account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); } catch {
  console.error("FIREBASE_SERVICE_ACCOUNT n'est pas un JSON valide (coller tout le fichier du compte de service).");
  process.exit(1);
}

initializeApp({ credential: cert(account) });
const db = getFirestore();
webpush.setVapidDetails(env.VAPID_SUBJECT || defaultSubject(), VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);

/* ---------- Envoi ---------- */

const stats = { devices: 0, households: 0, sent: 0, expired: 0, errors: 0 };

/** Envoie une notification ; false si l'abonnement n'existe plus (à supprimer). */
async function send(device, content) {
  const subscription = { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } };
  try {
    // urgency high : remise immédiate même téléphone en veille (Android Doze).
    await webpush.sendNotification(subscription, JSON.stringify(content), { TTL: 24 * 3600, urgency: "high" });
    stats.sent++;
    return true;
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) return false;
    stats.errors++;
    console.warn(`Envoi refusé (${err.statusCode || "?"}) : ${String(err.body || err.message).slice(0, 200)}`);
    return true;
  }
}

function normalize(doc) {
  const p = { id: doc.id, ...doc.data() };
  p.name = String(p.name || "");
  p.qty = Math.max(0, Number(p.qty) || 0);
  p.lots = lotsOf(p);
  return p;
}

const households = new Map(); // hid → { members: Set, alerts } (chargé une fois par foyer)

async function householdOf(hid) {
  if (households.has(hid)) return households.get(hid);
  let entry = null;
  const h = await db.doc(`households/${hid}`).get();
  if (h.exists) {
    const products = await db.collection(`households/${hid}/products`)
      .select("name", "qty", "unit", "lots", "alert", "threshold", "boughtLevel", "sentAt", "listName")
      .get();
    entry = {
      members: new Set(h.get("memberUids") || []),
      alerts: computeAlerts(products.docs.map(normalize))
    };
    stats.households++;
  }
  households.set(hid, entry);
  return entry;
}

async function handleDevice(snap) {
  const d = snap.data();
  const uid = snap.ref.parent.parent.id;
  if (!d.endpoint || !d.p256dh || !d.auth) return;
  stats.devices++;

  if (test) {
    const ok = await send(d, {
      title: "Fond de placard",
      body: "Notification de test : tout fonctionne, même appli fermée.",
      tag: "fdp-test",
      target: "notifs"
    });
    if (!ok) { await snap.ref.delete(); stats.expired++; }
    return;
  }

  const house = d.hid ? await householdOf(d.hid) : null;
  // Plus membre de ce foyer (départ, retrait) : rien n'est envoyé. L'appli mettra l'appareil
  // à jour à sa prochaine ouverture.
  if (!house || !house.members.has(uid)) return;

  const active = new Set(house.alerts.map(n => n.key));
  const hasSent = Array.isArray(d.sent);
  const sent = new Set(hasSent ? d.sent : []);
  const fresh = house.alerts.filter(n => !sent.has(n.key));
  const stale = [...sent].filter(k => !active.has(k));

  // Appareil sans historique : on prend l'état actuel comme point de départ, sans notifier.
  if (hasSent) {
    for (const content of notificationsFor(fresh)) {
      if (!(await send(d, content))) { await snap.ref.delete(); stats.expired++; return; }
    }
  }

  // arrayUnion / arrayRemove : pas de conflit avec l'appli, qui ajoute aussi des clés.
  if (fresh.length) await snap.ref.update({ sent: FieldValue.arrayUnion(...fresh.map(n => n.key)) });
  if (stale.length) await snap.ref.update({ sent: FieldValue.arrayRemove(...stale) });
}

const devices = await db.collectionGroup("devices").get();
for (const snap of devices.docs) {
  // Seuls les appareils rangés sous users/{uid} nous concernent.
  if (snap.ref.parent.parent?.parent?.id !== "users") continue;
  try { await handleDevice(snap); } catch (err) {
    stats.errors++;
    console.warn("Appareil ignoré :", err.message);
  }
}

log(`Appareils : ${stats.devices} · foyers : ${stats.households} · notifications : ${stats.sent}`
  + ` · abonnements expirés supprimés : ${stats.expired} · erreurs : ${stats.errors}`);
