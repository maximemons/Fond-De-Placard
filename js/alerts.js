// Calcul des alertes (dates limites proches, produits à racheter) et de leur texte.
// Module sans dépendance au navigateur ni à Firebase : il est utilisé par l'appli (cloche,
// notifications locales) ET par le serveur d'envoi push (push/send.mjs), pour que les deux
// calculent exactement les mêmes alertes, avec les mêmes clés.

import { expiringLots, daysUntil, dlcText, fmtDlc } from "./dlc.js";
import { qtyLabel } from "./catalog.js";

/** Au-delà de ce nombre d'alertes nouvelles d'un coup, une seule notification récapitulative. */
export const MAX_SEPARATE = 3;

export function isLow(p) {
  return !!p.alert && p.qty <= (Number(p.threshold) || 0);
}

/** Acheté depuis l'alerte, mais toujours sous le seuil : on ne le redemande pas
 *  tant que le stock n'est pas redescendu sous le niveau atteint après l'achat. */
export function isBoughtAwaiting(p) {
  return p.boughtLevel !== null && p.boughtLevel !== undefined && p.qty >= Number(p.boughtLevel);
}

/** Sous le seuil et pas encore racheté : à mettre sur la liste de courses. */
export function needsRestock(p) {
  return isLow(p) && !isBoughtAwaiting(p);
}

const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), "fr", { sensitivity: "base" });

/** Liste des alertes actives, les plus urgentes d'abord. Chaque alerte a une clé stable. */
export function computeAlerts(products) {
  const dlc = [];
  for (const p of products) {
    if (p.qty <= 0) continue;
    for (const lot of expiringLots(p)) {
      const days = daysUntil(lot.date);
      const stage = days < 0 ? "over" : days === 0 ? "today" : "soon";
      dlc.push({ key: `d:${p.id}:${lot.id}:${stage}`, kind: "dlc", stage, p, lot, days });
    }
  }
  dlc.sort((a, b) => a.days - b.days || byName(a.p, b.p));
  const restock = products.filter(needsRestock)
    .sort((a, b) => (!!a.sentAt - !!b.sentAt) || byName(a, b))
    .map(p => ({ key: `r:${p.id}`, kind: "restock", p }));
  return [...dlc, ...restock];
}

/** Titre, texte et vue à ouvrir pour la notification d'une alerte. */
export function alertContent(n) {
  const { p } = n;
  if (n.kind === "dlc") {
    return {
      title: `${p.name} : ${n.stage === "over" ? "périmé" : "bientôt périmé"}`,
      body: `${dlcText(n.lot.date)} · ${qtyLabel(n.lot.qty, p.unit)} · DLC ${fmtDlc(n.lot.date)}`,
      tag: `fdp:${n.key}`,
      target: "notifs"
    };
  }
  return {
    title: `Racheter ${p.listName || p.name}`,
    body: p.sentAt ? "Déjà sur la liste de courses" : `Reste ${qtyLabel(p.qty, p.unit)}`,
    tag: `fdp:${n.key}`,
    target: "courses"
  };
}

/** Notification récapitulative quand trop d'alertes arrivent en même temps. */
export function summaryContent(list) {
  const dlc = list.filter(n => n.kind === "dlc").length;
  const restock = list.length - dlc;
  const parts = [];
  if (dlc) parts.push(`${dlc} date${dlc > 1 ? "s" : ""} limite${dlc > 1 ? "s" : ""}`);
  if (restock) parts.push(`${restock} produit${restock > 1 ? "s" : ""} à racheter`);
  return {
    title: `${list.length} nouvelles notifications`,
    body: parts.join(" · "),
    tag: "fdp-summary",
    target: "notifs"
  };
}

/** Les notifications à afficher pour une liste d'alertes nouvelles (détail ou récapitulatif). */
export function notificationsFor(list) {
  if (!list.length) return [];
  if (list.length > MAX_SEPARATE) return [summaryContent(list)];
  return list.map(alertContent);
}
