// public/push.js — section « notifications push » de l'UI Skiron (bloc B3).
// Chargé par app.js via import dynamique (index.html garde un seul <script>, CSP inchangée).
//
// Principes :
//   - Consentement EXPLICITE : aucun abonnement sans clic sur le bouton #push-btn
//     (Notification.requestPermission() puis pushManager.subscribe()).
//   - Le service worker /sw.js est enregistré au chargement (nécessaire à l'installabilité
//     PWA) mais ne reçoit aucune subscription push tant que l'utilisateur n'a pas consenti.
//   - DOM : textContent / title / hidden uniquement — jamais d'innerHTML, jamais de
//     gestionnaire inline (CSP stricte inchangée).
//   - L'endpoint d'abonnement part vers POST /api/push/subscribe (auth cookie + header
//     X-Requested-With, comme le helper api() de app.js) ; désabonnement symétrique.
//
// États du bouton : hidden (non supporté / push non configuré / non authentifié),
// visible « Activer les notifications », visible « activées » (aria-pressed=true).

'use strict';

const btn = document.getElementById('push-btn');
const statusEl = document.getElementById('push-status');

let swReg = null;
let configured = false;
let statusTimer = 0;

function showStatus(text, isError) {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.classList.toggle('error', Boolean(isError));
  statusEl.hidden = false;
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    statusEl.hidden = true;
  }, 6000);
}

// Mini-helper API local (mêmes conventions que api() de app.js : cookie same-origin +
// X-Requested-With sur les mutations). 401 → erreur silencieuse (l'écran de login gère).
async function pushApi(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    const err = new Error('Non authentifié');
    err.status = 401;
    throw err;
  }
  const raw = await res.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || 'HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

function supported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function currentSubscription() {
  if (!swReg) return null;
  try {
    return await swReg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

async function render() {
  if (!btn) return;
  if (!supported() || !configured) {
    btn.hidden = true;
    return;
  }
  const sub = await currentSubscription();
  btn.hidden = false;
  const on = Boolean(sub);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.title = on ? 'Notifications activées — cliquer pour désactiver' : 'Activer les notifications push';
  btn.setAttribute('aria-label', btn.title);
}

async function subscribe() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    showStatus('Autorisation de notification refusée par le navigateur.', true);
    return;
  }
  const cfg = await pushApi('/api/push/config');
  if (!cfg || !cfg.enabled || !cfg.publicKey) {
    showStatus('Notifications push non configurées côté serveur.', true);
    return;
  }
  const sub = await swReg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(cfg.publicKey),
  });
  const json = sub.toJSON();
  await pushApi('/api/push/subscribe', {
    method: 'POST',
    body: { endpoint: sub.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
  });
  showStatus('Notifications activées sur cet appareil.');
}

async function unsubscribe() {
  const sub = await currentSubscription();
  if (!sub) return;
  const endpoint = sub.endpoint;
  try {
    await pushApi('/api/push/subscribe', { method: 'DELETE', body: { endpoint } });
  } catch (e) {
    // même si l'appel serveur échoue, on se désabonne localement (best effort)
    if (e && e.status !== 401) showStatus('Désabonnement serveur imparfait — abonnement local retiré.', true);
  }
  try {
    await sub.unsubscribe();
  } catch {
    /* ignore */
  }
  showStatus('Notifications désactivées sur cet appareil.');
}

async function onToggle() {
  if (!btn || btn.hidden) return;
  btn.disabled = true;
  try {
    const sub = await currentSubscription();
    if (sub) await unsubscribe();
    else await subscribe();
  } catch (e) {
    if (e && e.status === 401) {
      btn.hidden = true; // session expirée : l'écran de login de app.js prend le relais
    } else {
      showStatus((e && e.message) || 'Erreur notifications push.', true);
    }
  } finally {
    btn.disabled = false;
    await render();
  }
}

async function refresh() {
  if (!supported() || !btn) {
    if (btn) btn.hidden = true;
    return;
  }
  try {
    if (!swReg) swReg = await navigator.serviceWorker.register('/sw.js');
    const cfg = await pushApi('/api/push/config');
    configured = Boolean(cfg && cfg.enabled);
  } catch (e) {
    configured = false; // 401 (non authentifié) ou serveur injoignable : bouton masqué
  }
  await render();
}

async function init() {
  if (!btn) return;
  btn.addEventListener('click', onToggle);
  // app.js émet « skiron:auth » après connexion / au boot authentifié.
  window.addEventListener('skiron:auth', refresh);
  await refresh();
}

init().catch(() => {
  if (btn) btn.hidden = true;
});
