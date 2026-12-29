/**
 * Calisthenics & Gym Tree — Cloudflare Worker Unificato
 * ---------------------------------------------------------------------------
 * 1. RELAY NOTIFICHE PUSH ONESIGNAL (POST / o POST /push)
 *    Inoltra in modo sicuro le notifiche push a OneSignal API v16 senza esporre
 *    la REST API Key nel frontend. Funziona anche su iPhone PWA (APNs) e Android.
 *    Secret richiesto su Cloudflare:
 *      - ONESIGNAL_REST_API_KEY = <la tua REST API Key di OneSignal (os_v2_app_... o legacy)>
 *        (compatibile anche con ONESIGNAL_API_KEY / ONESIGNAL_KEY / REST_API_KEY)
 *
 * 2. BRIDGE LIVE CLOUDINARY (GET /usage, GET /resources, POST /delete)
 *    Legge spazio/crediti REALI da Cloudinary senza cache edge ed elimina file.
 *    Secrets richiesti solo per le rotte Cloudinary:
 *      - CLOUDINARY_CLOUD_NAME = lk7buyra
 *      - CLOUDINARY_API_KEY    = <la tua Cloudinary API Key>
 *      - CLOUDINARY_API_SECRET = <il tuo Cloudinary API Secret>
 *      (Opzionali consigliati:)
 *      - FIREBASE_WEB_API_KEY  = <la tua Firebase Web API Key>
 *      - FOUNDER_EMAIL         = severino.occhionero@gmail.com
 */

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '*';
  const allowed = (env.ALLOWED_ORIGIN || '*').trim();
  const allowOrigin = allowed === '*' ? origin : allowed;
  return {
    'Access-Control-Allow-Origin': allowOrigin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

function jsonResponse(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(request, env)
  });
}

function getOneSignalKey(env) {
  if (!env || typeof env !== 'object') return '';
  const preferredNames = [
    'ONESIGNAL_REST_API_KEY',
    'ONESIGNAL_API_KEY',
    'ONESIGNAL_KEY',
    'ONESIGNAL_REST_KEY',
    'ONESIGNAL_SECRET',
    'OS_REST_API_KEY',
    'OS_API_KEY',
    'PUSH_API_KEY',
    'REST_API_KEY',
    'API_KEY'
  ];
  for (const name of preferredNames) {
    if (typeof env[name] === 'string' && env[name].trim().length > 8) {
      return env[name].trim();
    }
  }
  // Auto-discovery: qualsiasi secret il cui valore inizi con os_v2_ o il cui nome contenga ONESIGNAL (escluso APP_ID)
  for (const key of Object.keys(env)) {
    const val = env[key];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length < 10) continue;
    if (/^(Key\s+|Basic\s+)?os_v2_/i.test(trimmed)) return trimmed;
    if (/onesignal/i.test(key) && !/app_?id/i.test(key)) return trimmed;
  }
  return '';
}

const _recentWorkerPushMap = new Map();

function buildOneSignalAuthHeaders(osKey) {
  const primaryHeader = /^(Key|Basic)\s+/i.test(osKey)
    ? osKey
    : (osKey.startsWith('os_v2_') ? `Key ${osKey}` : `Basic ${osKey}`);
  const rawKey = osKey.replace(/^(Key|Basic)\s+/i, '').trim();
  const altHeader = primaryHeader.toLowerCase().startsWith('key ')
    ? `Basic ${rawKey}`
    : `Key ${rawKey}`;
  return { primaryHeader, altHeader };
}

async function fetchOneSignalWithRetry(url, method, osKey, bodyStr = null) {
  const { primaryHeader, altHeader } = buildOneSignalAuthHeaders(osKey);
  const makeOpts = (auth) => {
    const o = {
      method,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Authorization': auth
      }
    };
    if (bodyStr !== null) o.body = bodyStr;
    return o;
  };
  let res = await fetch(url, makeOpts(primaryHeader));
  if ((res.status === 401 || res.status === 403) && altHeader !== primaryHeader) {
    res = await fetch(url, makeOpts(altHeader));
  }
  return res;
}

async function handleOneSignalPushRelay(body, request, env, authCheck) {
  const osKey = getOneSignalKey(env);
  if (!osKey) {
    return jsonResponse(
      {
        error: 'Secret ONESIGNAL_REST_API_KEY mancante nel Cloudflare Worker. Aggiungilo in Settings -> Variables and Secrets.',
        code: 'MISSING_ONESIGNAL_KEY'
      },
      500,
      request,
      env
    );
  }

  // Blocca broadcast massivi via included_segments a utenti non-Founder
  if (Array.isArray(body.included_segments) && body.included_segments.length > 0 && !(authCheck && authCheck.isFounder)) {
    return jsonResponse({ error: 'Invio broadcast riservato al Founder.' }, 403, request, env);
  }

  const appId = (body.app_id || env.ONESIGNAL_APP_ID || '').trim();
  if (!appId) {
    return jsonResponse({ error: 'app_id OneSignal mancante nel payload.' }, 400, request, env);
  }

  // Dedup lato edge (6s) per impedire che due schede o doppi click inviino 2 volte la stessa notifica
  const now = Date.now();
  const targetsSig = JSON.stringify({
    a: body.include_aliases || null,
    s: body.include_subscription_ids || null,
    g: body.included_segments || null,
    f: body.filters || null
  });
  const dedupSig = `${appId}|${targetsSig}|${body.web_push_topic || ''}|${JSON.stringify(body.headings || '')}|${JSON.stringify(body.contents || '')}|${JSON.stringify(body.data || '')}|${body.web_url || body.url || ''}|${body.send_after || ''}`;
  const prevHit = _recentWorkerPushMap.get(dedupSig);
  if (prevHit && (now - prevHit.ts) < 6000) {
    return jsonResponse(Object.assign({}, prevHit.data, { deduplicated_by_worker: true }), 200, request, env);
  }

  const forwardPayload = Object.assign({}, body, { app_id: appId });
  const payloadStr = JSON.stringify(forwardPayload);
  const osRes = await fetchOneSignalWithRetry('https://api.onesignal.com/notifications', 'POST', osKey, payloadStr);
  const osData = await osRes.json().catch(() => ({}));

  if (osRes.ok && osData && osData.id) {
    _recentWorkerPushMap.set(dedupSig, { ts: now, data: osData });
    if (_recentWorkerPushMap.size > 40) {
      for (const [k, v] of _recentWorkerPushMap.entries()) {
        if (now - v.ts > 15000) _recentWorkerPushMap.delete(k);
      }
    }
  }
  return jsonResponse(osData, osRes.status, request, env);
}

// Pulizia automatica delle sottoscrizioni fantasma/duplicate sullo stesso dispositivo in OneSignal!
// Risolve definitivamente il problema delle notifiche push doppie (2x) su iPhone PWA / Android / PC
// preservando legittimi altri dispositivi (es. PC + iPhone).
async function handleOneSignalDedupSubscriptions(body, request, env, authCheck) {
  const osKey = getOneSignalKey(env);
  if (!osKey) {
    return jsonResponse({ error: 'Secret ONESIGNAL_REST_API_KEY mancante.' }, 500, request, env);
  }
  const appId = (body.app_id || env.ONESIGNAL_APP_ID || '').trim();
  const externalId = (body.external_id || '').trim();
  const keepSubId = (body.keep_subscription_id || '').trim();
  const platformHint = String(body.platform || '').toLowerCase(); // 'ios' | 'android' | 'desktop' | ''

  if (!appId || !externalId || !keepSubId) {
    return jsonResponse({ error: 'Parametri richiesti: app_id, external_id, keep_subscription_id.' }, 400, request, env);
  }

  if (!authCheck || (!authCheck.isFounder && externalId !== authCheck.uid)) {
    return jsonResponse({ error: 'Non autorizzato a modificare le sottoscrizioni di un altro utente.' }, 403, request, env);
  }

  const userUrl = `https://api.onesignal.com/apps/${encodeURIComponent(appId)}/users/by/external_id/${encodeURIComponent(externalId)}`;
  const userRes = await fetchOneSignalWithRetry(userUrl, 'GET', osKey);
  if (!userRes.ok) {
    const errBody = await userRes.json().catch(() => ({}));
    return jsonResponse({ ok: false, status: userRes.status, error: errBody }, userRes.status, request, env);
  }

  const userData = await userRes.json().catch(() => ({}));
  const subs = Array.isArray(userData.subscriptions) ? userData.subscriptions : [];
  const webPushSubs = subs.filter(s => s && s.id && /Push$/i.test(String(s.type || '')));

  const classifySub = (s) => {
    const t = String(s.type || '').toLowerCase();
    const m = String(s.device_model || '').toLowerCase();
    const os = String(s.device_os || '').toLowerCase();
    const tok = String(s.token || '').toLowerCase();
    if (m.includes('iphone') || m.includes('ipad') || t.includes('ios')) return 'ios';
    if (m.includes('android') || os.includes('android') || t.includes('android')) return 'android';
    if ((t.includes('safari') || tok.includes('web.push.apple.com')) && !m.includes('mac') && !os.includes('mac')) return 'ios';
    if (m.includes('mac') || m.includes('windows') || m.includes('linux') || os.includes('windows') || os.includes('mac')) return 'desktop';
    return `${t}:${os || 'web'}`;
  };

  const keptSub = webPushSubs.find(s => s.id === keepSubId) || null;
  if (!keptSub) {
    return jsonResponse({
      ok: true,
      skipped_pending_sync: true,
      total_before: webPushSubs.length,
      deleted_count: 0,
      deleted_ids: [],
      remaining_count: webPushSubs.length,
      kept_subscription_id: keepSubId,
      family: platformHint || 'auto'
    }, 200, request, env);
  }
  const targetFamily = platformHint || classifySub(keptSub);

  // Elimina tutte le altre sottoscrizioni Web Push della STESSA famiglia/dispositivo (es. 2+ SafariPush su iPhone!)
  // preservando legittimi altri dispositivi di piattaforme diverse (es. PC + iPhone o Android + PC).
  const toDelete = [];
  for (const s of webPushSubs) {
    if (s.id === keepSubId) continue;
    const subFamily = classifySub(s);
    const sameFamily = !!(targetFamily && subFamily === targetFamily);
    const differentKnownFamily = !!(
      targetFamily && subFamily &&
      ['ios', 'android', 'desktop'].includes(targetFamily) &&
      ['ios', 'android', 'desktop'].includes(subFamily) &&
      targetFamily !== subFamily
    );
    const sameTypeAndModel = !differentKnownFamily && s.type === keptSub.type && (
      !!keptSub.device_model && !!s.device_model && s.device_model === keptSub.device_model
    );
    if (sameFamily || sameTypeAndModel) {
      toDelete.push(s.id);
    }
  }

  const deletedIds = [];
  for (const ghostId of toDelete.slice(0, 15)) {
    const delUrl = `https://api.onesignal.com/apps/${encodeURIComponent(appId)}/subscriptions/${encodeURIComponent(ghostId)}`;
    const delRes = await fetchOneSignalWithRetry(delUrl, 'DELETE', osKey).catch(() => null);
    if (delRes && delRes.ok) {
      deletedIds.push(ghostId);
    }
  }

  return jsonResponse({
    ok: true,
    total_before: webPushSubs.length,
    deleted_count: deletedIds.length,
    deleted_ids: deletedIds,
    remaining_count: Math.max(1, webPushSubs.length - deletedIds.length),
    kept_subscription_id: keepSubId,
    family: targetFamily || 'auto'
  }, 200, request, env);
}

async function sha1Hex(str) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyFirebaseUserAuth(request, env, requireFounder = false) {
  const fbKey = (env && env.FIREBASE_WEB_API_KEY ? env.FIREBASE_WEB_API_KEY : '').trim();
  const founderEmail = (env && env.FOUNDER_EMAIL ? env.FOUNDER_EMAIL : '').trim().toLowerCase();
  if (!fbKey) {
    return { ok: false, status: 500, error: 'Secret FIREBASE_WEB_API_KEY mancante nel Worker.' };
  }
  if (requireFounder && !founderEmail) {
    return { ok: false, status: 500, error: 'Secret FOUNDER_EMAIL mancante nel Worker.' };
  }

  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return { ok: false, status: 401, error: 'Token di autenticazione mancante' };

  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fbKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: match[1].trim() })
    }
  );
  if (!lookupRes.ok) return { ok: false, status: 401, error: 'Token Firebase non valido o scaduto' };

  const lookupData = await lookupRes.json().catch(() => ({}));
  const user = lookupData && Array.isArray(lookupData.users) ? lookupData.users[0] : null;
  const uid = user && user.localId ? String(user.localId).trim() : '';
  if (!uid) return { ok: false, status: 401, error: 'Token Firebase privo di utente valido' };

  const email = (user && user.email ? user.email : '').trim().toLowerCase();
  const emailVerified = user && user.emailVerified !== false;
  const isFounder = !!(founderEmail && email && email === founderEmail && emailVerified);
  if (requireFounder && !isFounder) {
    return { ok: false, status: 403, error: 'Accesso riservato al Founder' };
  }
  return { ok: true, uid, email, emailVerified, isFounder };
}

function getGeminiKeysFromEnv(env) {
  if (!env || typeof env !== 'object') return [];
  const raw = String(env.GEMINI_API_KEYS || env.GEMINI_API_KEY || '').trim();
  if (!raw) return [];
  return raw.split(/[\s,;]+/).map(k => k.trim()).filter(k => k.length > 12);
}

async function handleGeminiProxy(body, request, env) {
  const keys = getGeminiKeysFromEnv(env);
  if (keys.length === 0) {
    return jsonResponse({ error: 'Secret GEMINI_API_KEYS non configurato nel Worker.', code: 'MISSING_GEMINI_KEY' }, 500, request, env);
  }
  const model = String((body && body.model) || 'gemini-2.5-flash-lite').trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) {
    return jsonResponse({ error: 'Nome modello non valido.' }, 400, request, env);
  }
  const stream = !!(body && body.stream);
  const payload = body && body.payload;
  if (!payload || typeof payload !== 'object') {
    return jsonResponse({ error: 'Payload richiesta Gemini mancante.' }, 400, request, env);
  }
  const action = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
  let lastStatus = 502;
  let lastErr = { error: 'Nessuna chiave Gemini disponibile.' };
  const startIdx = Math.floor(Math.random() * keys.length);
  const maxAttempts = Math.min(keys.length, 25);
  for (let i = 0; i < maxAttempts; i++) {
    const apiKey = keys[(startIdx + i) % keys.length];
    const upUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:${action}key=${encodeURIComponent(apiKey)}`;
    const upRes = await fetch(upUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (upRes.ok) {
      const hdrs = corsHeaders(request, env);
      if (stream) {
        hdrs['Content-Type'] = 'text/event-stream; charset=utf-8';
      }
      return new Response(upRes.body, { status: upRes.status, headers: hdrs });
    }
    lastStatus = upRes.status;
    const rawErrText = await upRes.text().catch(() => '');
    try {
      lastErr = rawErrText ? JSON.parse(rawErrText) : { error: `HTTP ${upRes.status}` };
    } catch (_) {
      lastErr = { error: rawErrText || `HTTP ${upRes.status}` };
    }
    const isInvalidKey400 = upRes.status === 400 && /API_KEY_INVALID|API key not valid/i.test(rawErrText);
    const shouldRotate = upRes.status === 429 || upRes.status === 503 || upRes.status === 500 || upRes.status === 502 || upRes.status === 504 || upRes.status === 403 || isInvalidKey400;
    if (!shouldRotate) break;
  }
  return jsonResponse(lastErr, lastStatus, request, env);
}

function isOwnedUserMediaPublicId(publicId, uid) {
  if (!publicId || !uid) return false;
  const safeUid = String(uid).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const folderOk = /^(chat_media|stories|avatars)\//i.test(publicId);
  if (!folderOk) return false;
  const ownerRe = new RegExp(`(?:^|[/\\-_])${safeUid}(?:$|[/\\-_.])`);
  return ownerRe.test(publicId);
}

async function verifyFounderAuth(request, env) {
  return verifyFirebaseUserAuth(request, env, true);
}

function getCloudinaryBasicAuth(env) {
  return 'Basic ' + btoa(`${env.CLOUDINARY_API_KEY}:${env.CLOUDINARY_API_SECRET}`);
}

async function fetchResourcesByType(cloud, resourceType, authHeader) {
  const collected = [];
  let nextCursor = '';
  let pages = 0;

  while (pages < 20) {
    pages++;
    const url = new URL(`https://api.cloudinary.com/v1_1/${cloud}/resources/${resourceType}`);
    url.searchParams.set('type', 'upload');
    url.searchParams.set('max_results', '500');
    if (nextCursor) url.searchParams.set('next_cursor', nextCursor);

    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: { Authorization: authHeader, 'Cache-Control': 'no-cache' },
      cf: { cacheTtl: 0, cacheEverything: false }
    });
    if (!res.ok) {
      throw new Error(`Cloudinary /resources/${resourceType} HTTP ${res.status}`);
    }
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.resources)) {
      for (const r of data.resources) {
        collected.push({
          public_id: r.public_id,
          resource_type: r.resource_type || resourceType,
          format: r.format || '',
          bytes: Number(r.bytes) || 0,
          width: r.width || 0,
          height: r.height || 0,
          created_at: r.created_at || '',
          secure_url: r.secure_url || r.url || ''
        });
      }
    }
    nextCursor = data.next_cursor || '';
    if (!nextCursor) break;
  }
  return { items: collected, truncated: Boolean(nextCursor) };
}

async function destroyOnCloudinary(cloud, apiKey, apiSecret, resourceType, publicId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const strToSign = `invalidate=true&public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = await sha1Hex(strToSign);

  const params = new URLSearchParams();
  params.append('public_id', publicId);
  params.append('timestamp', String(timestamp));
  params.append('api_key', apiKey);
  params.append('signature', signature);
  params.append('invalidate', 'true');

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/${resourceType}/destroy`, {
    method: 'POST',
    body: params
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, result: data.result || '', data };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';

    // =========================================================================
    // A. ROTTE RELAY PUSH ONESIGNAL, DEDUP & PROXY GEMINI (AUTENTICATE!)
    // =========================================================================
    if (request.method === 'POST' && path === '/dedup-subs') {
      const authCheck = await verifyFirebaseUserAuth(request, env, false);
      if (!authCheck.ok) {
        return jsonResponse({ error: authCheck.error }, authCheck.status, request, env);
      }
      const body = await request.json().catch(() => ({}));
      return handleOneSignalDedupSubscriptions(body || {}, request, env, authCheck);
    }

    if (request.method === 'POST' && path === '/gemini') {
      const authCheck = await verifyFirebaseUserAuth(request, env, false);
      if (!authCheck.ok) {
        return jsonResponse({ error: authCheck.error }, authCheck.status, request, env);
      }
      const body = await request.json().catch(() => ({}));
      return handleGeminiProxy(body || {}, request, env);
    }

    if (request.method === 'POST' && (path === '/' || path === '/push' || path === '/notify')) {
      const authCheck = await verifyFirebaseUserAuth(request, env, false);
      if (!authCheck.ok) {
        return jsonResponse({ error: authCheck.error }, authCheck.status, request, env);
      }
      const body = await request.json().catch(() => ({}));
      if (body && (body.app_id || body.contents || body.headings || body.include_aliases || body.include_subscription_ids || body.included_segments)) {
        return handleOneSignalPushRelay(body, request, env, authCheck);
      }
      return jsonResponse({ error: 'Payload notifica push non valido.' }, 400, request, env);
    }

    // Healthcheck unificato (GET /)
    if (request.method === 'GET' && path === '/') {
      const hasPush = !!getOneSignalKey(env);
      const hasCld = !!((env.CLOUDINARY_CLOUD_NAME || '').trim() && (env.CLOUDINARY_API_KEY || '').trim() && (env.CLOUDINARY_API_SECRET || '').trim());
      const hasGemini = getGeminiKeysFromEnv(env).length > 0;
      const hasAuth = !!((env.FIREBASE_WEB_API_KEY || '').trim() && (env.FOUNDER_EMAIL || '').trim());
      const healthPayload = {
        status: 'ok',
        worker_version: '3.0-auth-hardened',
        service: 'Calisthenics & Gym Tree Unified Worker (OneSignal Push Relay + Dedup + Gemini Proxy + Cloudinary Bridge)',
        auth_ready: hasAuth,
        push_relay_ready: hasPush,
        gemini_ready: hasGemini,
        cloudinary_ready: hasCld,
        endpoints: ['POST / (OneSignal Push)', 'POST /dedup-subs', 'POST /gemini', 'GET /usage', 'GET /resources', 'POST /delete']
      };
      return jsonResponse(healthPayload, 200, request, env);
    }

    // =========================================================================
    // B. ROTTE CLOUDINARY BRIDGE (/usage, /resources, /delete)
    // =========================================================================
    const cloud = (env.CLOUDINARY_CLOUD_NAME || '').trim();
    const apiKey = (env.CLOUDINARY_API_KEY || '').trim();
    const apiSecret = (env.CLOUDINARY_API_SECRET || '').trim();

    if (!cloud || !apiKey || !apiSecret) {
      return jsonResponse(
        { error: 'Configura i secrets CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY e CLOUDINARY_API_SECRET nel Worker.' },
        500,
        request,
        env
      );
    }

    const isDeleteRoute = (request.method === 'POST' && path === '/delete');
    const authCheck = isDeleteRoute
      ? await verifyFirebaseUserAuth(request, env, false)
      : await verifyFounderAuth(request, env);
    if (!authCheck.ok) {
      return jsonResponse({ error: authCheck.error }, authCheck.status, request, env);
    }

    const basicAuth = getCloudinaryBasicAuth(env);

    if (request.method === 'GET' && path === '/usage') {
      const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/usage`, {
        method: 'GET',
        headers: { Authorization: basicAuth, 'Cache-Control': 'no-cache' },
        cf: { cacheTtl: 0, cacheEverything: false }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return jsonResponse({ error: data.error || 'Errore lettura /usage Cloudinary' }, res.status, request, env);
      }
      return jsonResponse({ ...data, worker_fetched_at: Date.now() }, 200, request, env);
    }

    if (request.method === 'GET' && path === '/resources') {
      const [images, videos, raws] = await Promise.all([
        fetchResourcesByType(cloud, 'image', basicAuth),
        fetchResourcesByType(cloud, 'video', basicAuth),
        fetchResourcesByType(cloud, 'raw', basicAuth)
      ]);
      const resources = [...images.items, ...videos.items, ...raws.items];
      const truncated = Boolean(images.truncated || videos.truncated || raws.truncated);
      const totalBytes = resources.reduce((acc, r) => acc + (r.bytes || 0), 0);
      return jsonResponse({ resources, totalCount: resources.length, totalBytes, truncated }, 200, request, env);
    }

    if (request.method === 'POST' && path === '/delete') {
      const body = await request.json().catch(() => ({}));
      const publicId = (body.public_id || '').trim();
      const rawPublicId = (body.raw_public_id || '').trim();
      let rType = (body.resource_type || 'image').trim().toLowerCase();
      if (!['image', 'video', 'raw'].includes(rType)) rType = 'image';

      if (!publicId) {
        return jsonResponse({ success: false, error: 'public_id mancante' }, 400, request, env);
      }
      // Utenti non-Founder possono eliminare solo i propri media nelle cartelle consentite (chat_media / stories / avatars)
      if (!authCheck.isFounder && !isOwnedUserMediaPublicId(publicId, authCheck.uid)) {
        return jsonResponse({ success: false, error: 'Non autorizzato ad eliminare questo file.' }, 403, request, env);
      }
      if (!authCheck.isFounder && rawPublicId && !isOwnedUserMediaPublicId(rawPublicId, authCheck.uid)) {
        return jsonResponse({ success: false, error: 'Non autorizzato ad eliminare questo file.' }, 403, request, env);
      }

      const first = await destroyOnCloudinary(cloud, apiKey, apiSecret, rType, publicId);
      if (first.result === 'ok') {
        return jsonResponse({ success: true, result: 'ok', resource_type: rType, public_id: publicId }, 200, request, env);
      }

      if (first.result === 'not found') {
        const alts = ['video', 'image', 'raw'].filter(t => t !== rType);
        for (const altType of alts) {
          const candidateId = (altType === 'raw' && rawPublicId) ? rawPublicId : publicId;
          const altRes = await destroyOnCloudinary(cloud, apiKey, apiSecret, altType, candidateId);
          if (altRes.result === 'ok') {
            return jsonResponse({ success: true, result: 'ok', resource_type: altType, public_id: candidateId }, 200, request, env);
          }
          if (altType === 'raw' && rawPublicId && rawPublicId !== publicId) {
            const altResPlain = await destroyOnCloudinary(cloud, apiKey, apiSecret, 'raw', publicId);
            if (altResPlain.result === 'ok') {
              return jsonResponse({ success: true, result: 'ok', resource_type: 'raw', public_id: publicId }, 200, request, env);
            }
          }
        }
        return jsonResponse({ success: false, result: 'not found', notFound: true, public_id: publicId }, 200, request, env);
      }

      return jsonResponse({ success: false, result: first.result, details: first.data }, first.status || 400, request, env);
    }

    return jsonResponse({ error: 'Endpoint non trovato' }, 404, request, env);
    } catch (err) {
      return jsonResponse({ error: 'Errore interno Worker', details: String((err && err.message) || err) }, 500, request, env);
    }
  }
};
