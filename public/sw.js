// public/sw.js — service worker Skiron (bloc B3 : PWA + notifications push web).
// Servi depuis la racine → scope « / ». CSP inchangée : fichier externe, aucun script inline.
//
// Règles de sécurité de ce worker :
//   - AUCUN cache : l'API Cache n'est jamais utilisée, rien n'est stocké. Le handler `fetch`
//     est un pass-through réseau pur, présent pour les critères d'installabilité PWA.
//   - Les requêtes /api/* (réponses authentifiées) ne sont JAMAIS interceptées : pas de cache,
//     pas de réponse synthétique, pas de stockage de session ou de mémoire.
//   - `push` : notification au titre générique + id de session uniquement — le payload ne
//     contient jamais de contenu de message (règle B3, côté serveur comme ici).
//   - `notificationclick` : fokus sur une fenêtre existante ou ouverture de l'app sur la
//     conversation concernée (lien profond /?session=<id>#/chat consommé par app.js).

'use strict';

self.addEventListener('install', (event) => {
  // Pas de precache : l'app est servie en no-store/no-cache par le serveur.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // les mutations ne sont jamais interceptées
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return; // cross-origin : pas notre rôle
  if (url.pathname.startsWith('/api/')) return; // JAMAIS les réponses API authentifiées
  // Pass-through réseau pur : respondWith(fetch(...)) sans aucune mise en cache.
  event.respondWith(fetch(req));
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  // Titre générique plafonné ; repli sur « Skiron ». Jamais de contenu de message.
  const title = typeof data.title === 'string' && data.title.length > 0 && data.title.length <= 80 ? data.title : 'Skiron';
  const sessionId =
    typeof data.sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(data.sessionId) ? data.sessionId : null;
  event.waitUntil(
    self.registration.showNotification(title, {
      body: 'Nouvelle activité sur Skiron',
      icon: '/assets/icon-192.png',
      badge: '/assets/icon-192.png',
      tag: sessionId ? 'skiron-' + sessionId : 'skiron',
      data: { sessionId },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const sessionId = typeof d.sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(d.sessionId) ? d.sessionId : null;
  const target = sessionId ? '/?session=' + encodeURIComponent(sessionId) + '#/chat' : '/#/chat';
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) {
        if (typeof w.navigate === 'function') {
          try {
            await w.navigate(target);
          } catch {
            /* navigation refusée : on ouvre une nouvelle fenêtre */
          }
        }
        return w.focus();
      }
      await self.clients.openWindow(target);
    })()
  );
});
