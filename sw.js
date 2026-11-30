// Service worker : l'appli démarre sans réseau (cave, sous-sol, magasin mal couvert).
// À chaque mise en ligne, incrémenter VERSION pour que les téléphones récupèrent la nouvelle version.
const VERSION = "fdp-v9";

const SHELL = [
  "./",
  "./index.html",
  "./css/style.css",
  "./js/app.js",
  "./js/ui.js",
  "./js/store.js",
  "./js/catalog.js",
  "./js/lookup.js",
  "./js/listme.js",
  "./js/scanner.js",
  "./js/inventory.js",
  "./js/dlc.js",
  "./js/notifications.js",
  "./js/alerts.js",
  "./js/push.js",
  "./js/push-config.js",
  "./js/products-ui.js",
  "./js/firebase-config.js",
  "./js/vendor/zxing.min.js",
  "./manifest.webmanifest",
  "./favicon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

// Ressources tierces mises en cache au passage (modules Firebase, polices, icônes).
const CACHEABLE_HOSTS = ["www.gstatic.com", "fonts.googleapis.com", "fonts.gstatic.com", "cdnjs.cloudflare.com"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Fichiers de l'appli : réseau d'abord (mises à jour immédiates), cache si hors ligne.
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then(c => c.put(req, copy));
          }
          return res;
        })
        .catch(async () => {
          const hit = await caches.match(req, { ignoreSearch: req.mode === "navigate" });
          return hit || (req.mode === "navigate" ? caches.match("./index.html") : Response.error());
        })
    );
    return;
  }

  // Bibliothèques et polices : cache d'abord, rafraîchi en arrière-plan.
  if (CACHEABLE_HOSTS.includes(url.hostname)) {
    event.respondWith(
      caches.open(VERSION).then(async cache => {
        const hit = await cache.match(req);
        const net = fetch(req).then(res => {
          if (res.ok || res.type === "opaque") cache.put(req, res.clone());
          return res;
        }).catch(() => hit);
        return hit || net;
      })
    );
  }
  // Le reste (Firestore, authentification, Open Food Facts) passe directement par le réseau.
});

// Notification push envoyée par le serveur (push/send.mjs) : reçue même appli et navigateur fermés.
self.addEventListener("push", event => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch { msg = { body: event.data?.text() || "" }; }
  const title = msg.title || "Fond de placard";
  const options = {
    body: msg.body || "",
    tag: msg.tag || "fdp-push",
    icon: new URL("./icons/icon-192.png", self.registration.scope).href,
    badge: new URL("./icons/icon-192.png", self.registration.scope).href,
    lang: "fr",
    data: { target: msg.target || "notifs" }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Appui sur une notification : on ramène l'appli au premier plan (ou on l'ouvre) sur la bonne vue.
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = event.notification.data?.target || "notifs";
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = all.find(c => c.url.startsWith(self.registration.scope));
    if (client) {
      await client.focus().catch(() => {});
      client.postMessage({ type: "fdp-notif-click", target });
      return;
    }
    const hash = target === "courses" ? "#/courses" : "#/notifs";
    await self.clients.openWindow(new URL("./" + hash, self.registration.scope).href);
  })());
});
