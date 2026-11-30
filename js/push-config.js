// Clé publique VAPID des notifications push (appli fermée).
// Elle n'est pas secrète : elle identifie le serveur d'envoi auprès des navigateurs.
// La clé PRIVÉE correspondante va uniquement dans le secret GitHub VAPID_PRIVATE_KEY,
// jamais dans le dépôt. Pour générer la paire : npx web-push generate-vapid-keys
// (voir « Notifications push » dans le README).
//
// Laissée vide, l'appli garde les notifications locales (appli ouverte uniquement).
export const VAPID_PUBLIC_KEY = "BEPjOeToFOlfuzDCxvpMz9VdGeT89eFO9GH4Z7j6SWHrH8OMSnjhpj_CyE47vjVWfTUW8rsP5oh8Oz5llBnJyZU";
