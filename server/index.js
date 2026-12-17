const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || '';
const DATA_FILE = path.join(__dirname, 'data.json');
const POLL_INTERVAL_MS = 30 * 1000;
const MAX_ALERTS = 50;
const MAX_SEEN_IDS = 1500;

// Initialize Firebase Admin
let firebaseReady = false;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    firebaseReady = true;
    console.log('Firebase Admin initialized from FIREBASE_SERVICE_ACCOUNT env var.');
  } else if (fs.existsSync(path.join(__dirname, 'serviceAccountKey.json'))) {
    const serviceAccount = require('./serviceAccountKey.json');
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    firebaseReady = true;
    console.log('Firebase Admin initialized from serviceAccountKey.json.');
  } else {
    console.warn('Warning: No Firebase credentials found. Push notifications disabled.');
  }
} catch (err) {
  console.error('Failed to initialize Firebase Admin:', err.message);
}

// Normalize X/Twitter handle or URL
function normalizeHandle(input) {
  if (!input || typeof input !== 'string') return '';
  let val = input.trim();
  // Extract from x.com or twitter.com URL
  const urlMatch = val.match(/(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)/i);
  if (urlMatch && urlMatch[1]) {
    val = urlMatch[1];
  }
  val = val.replace(/^@+/, '').split(/[/?#\s]/)[0].toLowerCase();
  if (!/^[a-z0-9_]{1,15}$/.test(val)) return '';
  return val;
}

// Load and save persistent data
function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      return {
        handles: Array.isArray(parsed.handles) ? parsed.handles : [],
        tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
        seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds : [],
        seededHandles: Array.isArray(parsed.seededHandles) ? parsed.seededHandles : [],
        alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
      };
    }
  } catch (err) {
    console.error('Error reading data.json:', err.message);
  }
  return { handles: [], tokens: [], seenIds: [], seededHandles: [], alerts: [] };
}

let state = loadData();

function saveData() {
  try {
    if (state.seenIds.length > MAX_SEEN_IDS) {
      state.seenIds = state.seenIds.slice(-MAX_SEEN_IDS);
    }
    if (state.alerts.length > MAX_ALERTS) {
      state.alerts = state.alerts.slice(0, MAX_ALERTS);
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('Error writing data.json:', err.message);
  }
}

// Seed INITIAL_HANDLES if provided
if (process.env.INITIAL_HANDLES) {
  const initial = process.env.INITIAL_HANDLES.split(',')
    .map(normalizeHandle)
    .filter(Boolean);
  let changed = false;
  for (const h of initial) {
    if (!state.handles.includes(h)) {
      state.handles.push(h);
      changed = true;
    }
  }
  if (changed) saveData();
}

// Auth middleware
function requireApiKey(req, res, next) {
  if (!API_SECRET) return next();
  const key = req.headers['x-api-key'];
  if (!key || key !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing x-api-key' });
  }
  next();
}

// Send FCM push notification
async function sendPushNotification({ title, body, url, handle, name, id }) {
  if (!firebaseReady) {
    console.warn('Skipping push notification: Firebase not initialized.');
    return { sent: 0, failed: 0, error: 'Firebase not initialized' };
  }
  if (state.tokens.length === 0) {
    return { sent: 0, failed: 0, error: 'No registered device tokens' };
  }

  const message = {
    tokens: state.tokens,
    notification: {
      title,
      body,
    },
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
          invalidTokens.push(state.tokens[idx]);
        }
      }
    });
    if (invalidTokens.length > 0) {
      state.tokens = state.tokens.filter((t) => !invalidTokens.includes(t));
      saveData();
    }
    return { sent: response.successCount, failed: response.failureCount };
  } catch (err) {
    console.error('FCM send error:', err.message);
    return { sent: 0, failed: state.tokens.length, error: err.message };
  }
}

// Fetch timeline from Twitter syndication endpoint
async function fetchHandleTweets(handle) {
  const endpoint = `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`;
  const res = await fetch(endpoint, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for @${handle}`);
  }

  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match || !match[1]) {
    throw new Error(`Could not parse __NEXT_DATA__ for @${handle}`);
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

  return tweets;
}

let isPolling = false;
async function pollAllHandles() {
  if (isPolling || state.handles.length === 0) return;
  isPolling = true;
  try {
    for (const handle of state.handles) {
      try {
        const tweets = await fetchHandleTweets(handle);
        if (tweets.length === 0) continue;

        const isFirstSeed = !state.seededHandles.includes(handle);
        if (isFirstSeed) {
          // Mark existing tweets as seen to avoid notification flood on first add
          for (const tw of tweets) {
            if (!state.seenIds.includes(tw.id)) {
              state.seenIds.push(tw.id);
            }
          }
          // Add the latest tweet to alerts history so user sees it in-app
          const latest = tweets[0];
          if (!state.alerts.some((a) => a.id === latest.id)) {
            state.alerts.unshift(latest);
          }
          state.seededHandles.push(handle);
          saveData();
          continue;
        }

        // Process unseen tweets (oldest to newest so newest ends up at top)
        const unseen = tweets.filter((tw) => !state.seenIds.includes(tw.id)).reverse();
        for (const tw of unseen) {
          state.seenIds.push(tw.id);
          state.alerts.unshift(tw);

          const snippet = tw.text.length > 140 ? `${tw.text.slice(0, 137)}...` : tw.text;
          await sendPushNotification({
            title: `${tw.name} (@${tw.handle})`,
            body: `${snippet}\n${tw.url}`,
            url: tw.url,
            handle: tw.handle,
            name: tw.name,
            id: tw.id,
          });
        }
        if (unseen.length > 0) {
          saveData();
        }
      } catch (err) {
        console.error(`Poll error for @${handle}:`, err.message);
      }
    }
  } finally {
    isPolling = false;
  }
}

// Public health check
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    firebaseReady,
    handlesCount: state.handles.length,
    tokensCount: state.tokens.length,
    alertsCount: state.alerts.length,
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// Protected routes
app.get('/handles', requireApiKey, (req, res) => {
  res.json({ handles: state.handles });
});

app.post('/handles', requireApiKey, async (req, res) => {
  const handle = normalizeHandle(req.body?.handle);
  if (!handle) {
    return res.status(400).json({ error: 'Invalid X handle or URL' });
  }
  if (!state.handles.includes(handle)) {
    state.handles.push(handle);
    saveData();
    // Trigger background poll to seed latest tweet
    pollAllHandles().catch(() => {});
  }
  res.json({ handles: state.handles, added: handle });
});

app.delete('/handles/:handle', requireApiKey, (req, res) => {
  const handle = normalizeHandle(req.params.handle);
  state.handles = state.handles.filter((h) => h !== handle);
  state.seededHandles = state.seededHandles.filter((h) => h !== handle);
  saveData();
  res.json({ handles: state.handles });
});

app.get('/alerts', requireApiKey, (req, res) => {
  res.json({ alerts: state.alerts });
});

app.delete('/alerts', requireApiKey, (req, res) => {
  state.alerts = [];
  saveData();
  res.json({ ok: true });
});

app.post('/register-token', requireApiKey, (req, res) => {
  const token = req.body?.token;
  if (!token || typeof token !== 'string') {
    return res.status(400).json({ error: 'Missing FCM token' });
  }
  if (!state.tokens.includes(token)) {
    state.tokens.push(token);
    saveData();
  }
  res.json({ ok: true, tokensCount: state.tokens.length });
});

app.post('/test-notification', requireApiKey, async (req, res) => {
  const testAlert = {
    id: `test-${Date.now()}`,
    name: 'X Project Alert (Test)',
    handle: 'xprojectalert',
    text: 'این یک اعلان آزمایشی است. سیستم هشدار توییتهای پروژه با موفقیت متصل شد!',
    url: 'https://x.com',
    timestamp: new Date().toISOString(),
  };

  state.alerts.unshift(testAlert);
  saveData();

  const result = await sendPushNotification({
    title: `${testAlert.name} (@${testAlert.handle})`,
    body: `${testAlert.text}\n${testAlert.url}`,
    url: testAlert.url,
    handle: testAlert.handle,
    name: testAlert.name,
    id: testAlert.id,
  });

  res.json({ ok: true, ...result });
});

app.listen(PORT, () => {
  console.log(`X Project Alert server listening on port ${PORT}`);
  pollAllHandles();
  setInterval(pollAllHandles, POLL_INTERVAL_MS);
});
