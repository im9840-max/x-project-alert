const express = require('express');
const cors = require('cors');
const serverless = require('serverless-http');
const admin = require('firebase-admin');

// Initialize Firebase Admin as a singleton
let firebaseReady = false;
if (!admin.apps.length) {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      firebaseReady = true;
    }
  } catch (err) {
    console.error('Firebase Admin init error:', err.message);
  }
} else {
  firebaseReady = true;
}

const db = firebaseReady ? admin.firestore() : null;
const STATE_DOC = db ? db.collection('config').doc('state') : null;
const ALERTS_DOC = db ? db.collection('config').doc('alerts') : null;
const MAX_ALERTS = 50;
const MAX_SEEN_PER_HANDLE = 100;

function normalizeHandle(input) {
  if (!input || typeof input !== 'string') return '';
  let val = input.trim();
  const urlMatch = val.match(/(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)/i);
  if (urlMatch && urlMatch[1]) {
    val = urlMatch[1];
  }
  val = val.replace(/^@+/, '').split(/[/?#\s]/)[0].toLowerCase();
  if (!/^[a-z0-9_]{1,15}$/.test(val)) return '';
  return val;
}

async function getState() {
  if (!STATE_DOC) return { handles: [], tokens: [], seenTweetIds: {} };
  const snap = await STATE_DOC.get();
  if (!snap.exists) {
    return { handles: [], tokens: [], seenTweetIds: {} };
  }
  const d = snap.data() || {};
  return {
    handles: Array.isArray(d.handles) ? d.handles : [],
    tokens: Array.isArray(d.tokens) ? d.tokens : [],
    seenTweetIds: d.seenTweetIds && typeof d.seenTweetIds === 'object' ? d.seenTweetIds : {},
  };
}

async function saveState(state) {
  if (!STATE_DOC) return;
  await STATE_DOC.set(state, { merge: false });
}

async function getAlerts() {
  if (!ALERTS_DOC) return [];
  const snap = await ALERTS_DOC.get();
  if (!snap.exists) return [];
  const d = snap.data() || {};
  return Array.isArray(d.items) ? d.items : [];
}

async function saveAlerts(items) {
  if (!ALERTS_DOC) return;
  await ALERTS_DOC.set({ items: items.slice(0, MAX_ALERTS) }, { merge: false });
}

async function sendPushNotification(tokens, { title, body, url, handle, name, id }) {
  if (!firebaseReady || !tokens || tokens.length === 0) {
    return { sent: 0, failed: 0, invalidTokens: [] };
  }

  const message = {
    tokens,
    notification: { title, body },
    data: {
      url: url || 'https://x.com',
      handle: handle || '',
      name: name || '',
      id: id || '',
    },
    android: {
      priority: 'high',
      notification: {
        icon: 'ic_stat_notify',
        channelId: 'x_alerts',
      },
    },
  };

  try {
    const response = await admin.messaging().sendEachForMulticast(message);
    const invalidTokens = [];
    response.responses.forEach((resp, idx) => {
      if (!resp.success && resp.error) {
        const code = resp.error.code;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          invalidTokens.push(tokens[idx]);
        }
      }
    });
    return {
      sent: response.successCount,
      failed: response.failureCount,
      invalidTokens,
    };
  } catch (err) {
    console.error('FCM error:', err.message);
    return { sent: 0, failed: tokens.length, invalidTokens: [], error: err.message };
  }
}

async function fetchHandleTweets(handle) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const endpoint = `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`;
    const res = await fetch(endpoint, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for @${handle}`);
    }

    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match || !match[1]) {
      throw new Error(`No __NEXT_DATA__ for @${handle}`);
    }

    const nextData = JSON.parse(match[1]);
    const entries = nextData?.props?.pageProps?.timeline?.entries || [];
    const tweets = [];

    for (const entry of entries) {
      if (entry.type !== 'tweet') continue;
      const t = entry.content?.tweet;
      if (!t) continue;
      const id = t.id_str || String(t.id || '');
      if (!id) continue;

      const screenName = t.user?.screen_name || handle;
      const name = t.user?.name || handle;
      const text = t.full_text || t.text || '';
      const url = `https://x.com/${screenName}/status/${id}`;
      const timestamp = t.created_at ? new Date(t.created_at).toISOString() : new Date().toISOString();

      tweets.push({ id, name, handle: screenName, text, url, timestamp });
    }

    return { handle, tweets };
  } finally {
    clearTimeout(timeout);
  }
}

function requireApiKey(req, res, next) {
  const secret = process.env.API_SECRET || '';
  if (!secret) return next();
  const key = req.headers['x-api-key'] || req.query.key;
  if (!key || key !== secret) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing API key' });
  }
  next();
}

const app = express();
app.use(cors());
app.use(express.json());

const router = express.Router();

// Public health check
router.get('/health', (req, res) => {
  res.json({
    status: 'online',
    firebaseReady,
  });
});

// Handles management
router.get('/handles', requireApiKey, async (req, res) => {
  try {
    const state = await getState();
    res.json({ handles: state.handles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/handles', requireApiKey, async (req, res) => {
  try {
    const handle = normalizeHandle(req.body?.handle);
    if (!handle) {
      return res.status(400).json({ error: 'Invalid X handle or URL' });
    }
    const state = await getState();
    if (!state.handles.includes(handle)) {
      state.handles.push(handle);
      await saveState(state);
    }
    res.json({ handles: state.handles, added: handle });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/handles/:handle', requireApiKey, async (req, res) => {
  try {
    const handle = normalizeHandle(req.params.handle);
    const state = await getState();
    state.handles = state.handles.filter((h) => h !== handle);
    delete state.seenTweetIds[handle];
    await saveState(state);
    res.json({ handles: state.handles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Alerts history
router.get('/alerts', requireApiKey, async (req, res) => {
  try {
    const items = await getAlerts();
    res.json({ alerts: items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/alerts', requireApiKey, async (req, res) => {
  try {
    await saveAlerts([]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Register FCM token
router.post('/register-token', requireApiKey, async (req, res) => {
  try {
    const token = req.body?.token;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Missing FCM token' });
    }
    const state = await getState();
    if (!state.tokens.includes(token)) {
      state.tokens.push(token);
      await saveState(state);
    }
    res.json({ ok: true, tokensCount: state.tokens.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Test notification
router.post('/test-notification', requireApiKey, async (req, res) => {
  try {
    const state = await getState();
    const alerts = await getAlerts();

    const testAlert = {
      id: `test-${Date.now()}`,
      name: 'X Project Alert (Test)',
      handle: 'xprojectalert',
      text: 'این یک اعلان آزمایشی است. سیستم هشدار توییت‌های پروژه با موفقیت متصل شد!',
      url: 'https://x.com',
      timestamp: new Date().toISOString(),
    };

    alerts.unshift(testAlert);
    await saveAlerts(alerts);

    const pushRes = await sendPushNotification(state.tokens, {
      title: `🚨 ${testAlert.name} (@${testAlert.handle})`,
      body: `${testAlert.text}\n${testAlert.url}`,
      url: testAlert.url,
      handle: testAlert.handle,
      name: testAlert.name,
      id: testAlert.id,
    });

    if (pushRes.invalidTokens.length > 0) {
      state.tokens = state.tokens.filter((t) => !pushRes.invalidTokens.includes(t));
      await saveState(state);
    }

    res.json({ ok: true, sent: pushRes.sent, failed: pushRes.failed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Parallel scrape endpoint for cron-job.org (every 5 minutes)
router.get('/check', requireApiKey, async (req, res) => {
  try {
    const state = await getState();
    if (state.handles.length === 0) {
      return res.json({ ok: true, checked: 0, newAlerts: 0 });
    }

    const results = await Promise.allSettled(
      state.handles.map((handle) => fetchHandleTweets(handle))
    );

    let stateChanged = false;
    let alertsChanged = false;
    let newAlertsCount = 0;
    const alerts = await getAlerts();
    const invalidTokensSet = new Set();

    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      const { handle, tweets } = r.value;
      if (!tweets || tweets.length === 0) continue;

      const existingSeen = state.seenTweetIds[handle];
      if (!Array.isArray(existingSeen)) {
        // First check for newly added handle: seed without spamming old tweets
        state.seenTweetIds[handle] = tweets.map((t) => t.id).slice(0, MAX_SEEN_PER_HANDLE);
        stateChanged = true;
        continue;
      }

      const unseen = tweets.filter((tw) => !existingSeen.includes(tw.id)).reverse();
      if (unseen.length === 0) continue;

      for (const tw of unseen) {
        existingSeen.unshift(tw.id);
        alerts.unshift(tw);
        alertsChanged = true;
        stateChanged = true;
        newAlertsCount++;

        const snippet = tw.text.length > 140 ? `${tw.text.slice(0, 137)}...` : tw.text;
        const pushRes = await sendPushNotification(state.tokens, {
          title: `🚨 ${tw.name} (@${tw.handle})`,
          body: `${snippet}\n${tw.url}`,
          url: tw.url,
          handle: tw.handle,
          name: tw.name,
          id: tw.id,
        });
        for (const bad of pushRes.invalidTokens) {
          invalidTokensSet.add(bad);
        }
      }

      state.seenTweetIds[handle] = existingSeen.slice(0, MAX_SEEN_PER_HANDLE);
    }

    if (invalidTokensSet.size > 0) {
      state.tokens = state.tokens.filter((t) => !invalidTokensSet.has(t));
      stateChanged = true;
    }

    if (stateChanged) await saveState(state);
    if (alertsChanged) await saveAlerts(alerts);

    res.json({
      ok: true,
      checked: state.handles.length,
      newAlerts: newAlertsCount,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use('/api', router);
app.use('/.netlify/functions/api', router);
app.use('/', router);

module.exports.handler = serverless(app);
