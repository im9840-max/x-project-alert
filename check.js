const admin = require('firebase-admin');

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('Missing FIREBASE_SERVICE_ACCOUNT environment variable.');
  process.exit(1);
}

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();
const STATE_DOC = db.collection('config').doc('state');
const ALERTS_DOC = db.collection('config').doc('alerts');
const MAX_ALERTS = 50;
const MAX_SEEN_PER_HANDLE = 100;
const MAX_TWEET_AGE_MS = 2 * 60 * 60 * 1000; // Ignore tweets older than 2 hours when alerting
const TWITTER_EPOCH_MS = 1288834974657n;

function toBigIntSafe(id) {
  try {
    return /^\d+$/.test(String(id)) ? BigInt(id) : 0n;
  } catch {
    return 0n;
  }
}

function snowflakeToIso(id) {
  const bid = toBigIntSafe(id);
  if (bid <= 0n) return new Date().toISOString();
  const ms = Number((bid >> 22n) + TWITTER_EPOCH_MS);
  if (!Number.isFinite(ms) || ms < 1288834974657 || ms > Date.now() + 86400000) {
    return new Date().toISOString();
  }
  return new Date(ms).toISOString();
}

function getMaxSnowflake(ids) {
  let max = 0n;
  for (const id of ids) {
    const bid = toBigIntSafe(id);
    if (bid > max) max = bid;
  }
  return max;
}

async function fetchFromSyndication(handle) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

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
  } finally {
    clearTimeout(timeout);
  }
}

function decodeXml(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function fetchFromRssFallback(handle) {
  const mirrors = [
    `https://xcancel.com/${encodeURIComponent(handle)}/rss`,
    `https://nitter.poast.org/${encodeURIComponent(handle)}/rss`,
    `https://nitter.privacydev.net/${encodeURIComponent(handle)}/rss`,
  ];

  for (const rssUrl of mirrors) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(rssUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'application/rss+xml, application/xml, text/xml',
        },
      });
      if (!res.ok) continue;
      const xml = await res.text();
      if (!xml.includes('<item>')) continue;

      const channelTitleMatch = xml.match(/<channel>[\s\S]*?<title>([\s\S]*?)<\/title>/);
      const rawName = channelTitleMatch ? decodeXml(channelTitleMatch[1]) : handle;
      const name = rawName.replace(/\s*\/.*$/, '').trim() || handle;

      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      const tweets = [];
      for (const m of items.slice(0, 15)) {
        const block = m[1];
        const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/);
        const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
        const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
        const link = linkMatch ? decodeXml(linkMatch[1]) : '';
        const idMatch = link.match(/status\/(\d+)/);
        if (!idMatch) continue;
        const id = idMatch[1];
        const text = titleMatch ? decodeXml(titleMatch[1]) : '';
        const url = `https://x.com/${handle}/status/${id}`;
        const timestamp = pubMatch ? new Date(decodeXml(pubMatch[1])).toISOString() : new Date().toISOString();
        tweets.push({ id, name, handle, text, url, timestamp });
      }
      if (tweets.length > 0) return tweets;
    } catch (_) {
      // try next mirror
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error(`RSS mirrors failed for @${handle}`);
}

async function fetchFromJina(handle) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`https://r.jina.ai/https://x.com/${encodeURIComponent(handle)}`, {
      signal: controller.signal,
      headers: {
        Accept: 'text/plain',
      },
    });
    if (!res.ok) throw new Error(`Jina HTTP ${res.status}`);
    const md = await res.text();
    const titleMatch = md.match(/^Title:\s*(.+?)\s*\(@/m);
    const name = titleMatch ? titleMatch[1].trim() : handle;

    const statusRegex = new RegExp(`https:\\/\\/(?:x|twitter)\\.com\\/${handle}\\/status\\/(\\d+)`, 'gi');
    const seen = new Set();
    const tweets = [];
    let match;
    while ((match = statusRegex.exec(md)) !== null) {
      const id = match[1];
      if (seen.has(id)) continue;
      seen.add(id);
      const start = Math.max(0, match.index - 300);
      const snippet = md
        .slice(start, match.index)
        .replace(/\[.*?\]\(.*?\)/g, '')
        .replace(/[#*_`>]/g, '')
        .trim()
        .split('\n')
        .filter((l) => l.trim().length > 8)
        .slice(-2)
        .join(' ')
        .slice(0, 220);
      tweets.push({
        id,
        name,
        handle,
        text: snippet || `New post from @${handle}`,
        url: `https://x.com/${handle}/status/${id}`,
        timestamp: snowflakeToIso(id),
      });
      if (tweets.length >= 10) break;
    }
    if (tweets.length === 0) throw new Error(`No tweets parsed from Jina for @${handle}`);
    return tweets;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchHandleTweets(handle) {
  try {
    return await fetchFromSyndication(handle);
  } catch (err) {
    try {
      return await fetchFromRssFallback(handle);
    } catch (_) {
      return await fetchFromJina(handle);
    }
  }
}

async function sendPushNotification(tokens, { title, body, url, handle, name, id }) {
  if (!tokens || tokens.length === 0) {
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
    return { sent: 0, failed: tokens.length, invalidTokens: [] };
  }
}

async function run() {
  const stateSnap = await STATE_DOC.get();
  const rawState = stateSnap.exists ? stateSnap.data() : {};
  const state = {
    handles: Array.isArray(rawState.handles) ? rawState.handles : [],
    tokens: Array.isArray(rawState.tokens) ? rawState.tokens : [],
    seenTweetIds: rawState.seenTweetIds && typeof rawState.seenTweetIds === 'object' ? rawState.seenTweetIds : {},
  };

  let stateChanged = false;
  let alertsChanged = false;

  const alertsSnap = await ALERTS_DOC.get();
  const rawAlerts = alertsSnap.exists ? alertsSnap.data() : {};
  const alerts = Array.isArray(rawAlerts.items) ? rawAlerts.items : [];
  const invalidTokensSet = new Set();

  if (process.env.TEST_NOTIFICATION === 'true') {
    const testAlert = {
      id: `test-${Date.now()}`,
      name: 'X Project Alert (Test)',
      handle: 'xprojectalert',
      text: 'این یک اعلان آزمایشی از GitHub Actions است!',
      url: 'https://x.com',
      timestamp: new Date().toISOString(),
    };
    alerts.unshift(testAlert);
    alertsChanged = true;

    const pushRes = await sendPushNotification(state.tokens, {
      title: `🚨 ${testAlert.name} (@${testAlert.handle})`,
      body: `${testAlert.text}\n${testAlert.url}`,
      url: testAlert.url,
      handle: testAlert.handle,
      name: testAlert.name,
      id: testAlert.id,
    });
    console.log('Test notification sent:', pushRes);
    for (const bad of pushRes.invalidTokens) invalidTokensSet.add(bad);
  }

  if (state.handles.length > 0) {
    console.log(`Checking ${state.handles.length} handles (registered FCM tokens: ${state.tokens.length})...`);
    const BATCH_SIZE = 2;
    const results = [];

    for (let i = 0; i < state.handles.length; i += BATCH_SIZE) {
      const batch = state.handles.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.allSettled(
        batch.map(async (handle) => {
          try {
            const tweets = await fetchHandleTweets(handle);
            return { handle, tweets };
          } catch (err) {
            console.error(`Failed checking @${handle}:`, err.message);
            return { handle, tweets: null };
          }
        })
      );
      results.push(...batchResults);
      if (i + BATCH_SIZE < state.handles.length) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }

    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value.tweets) continue;
      const { handle, tweets } = r.value;
      if (tweets.length === 0) continue;

      const existingSeen = state.seenTweetIds[handle];
      if (!Array.isArray(existingSeen)) {
        // First check for this handle: seed seenTweetIds sorted newest-first without spamming old tweets
        const sortedIds = [...new Set(tweets.map((t) => t.id))]
          .sort((a, b) => (toBigIntSafe(b) > toBigIntSafe(a) ? 1 : toBigIntSafe(b) < toBigIntSafe(a) ? -1 : 0))
          .slice(0, MAX_SEEN_PER_HANDLE);
        state.seenTweetIds[handle] = sortedIds;
        stateChanged = true;
        console.log(`Seeded @${handle} with ${sortedIds.length} tweet IDs.`);
        continue;
      }

      const maxSeenId = getMaxSnowflake(existingSeen);
      const nowMs = Date.now();
      const seenSet = new Set(existingSeen);
      const toAlert = [];
      let addedToSeen = false;

      for (const tw of tweets) {
        if (seenSet.has(tw.id)) continue;
        seenSet.add(tw.id);
        addedToSeen = true;

        const twBid = toBigIntSafe(tw.id);
        const twTimeMs = tw.timestamp ? new Date(tw.timestamp).getTime() : 0;
        const isStrictlyNewer = maxSeenId === 0n ? true : twBid > maxSeenId;
        const isFresh = twTimeMs > 0 && nowMs - twTimeMs <= MAX_TWEET_AGE_MS;

        if (isStrictlyNewer && isFresh) {
          toAlert.push(tw);
        } else {
          console.log(`Skipped old/historical tweet from @${handle} (${tw.id}, ${tw.timestamp})`);
        }
      }

      if (!addedToSeen && toAlert.length === 0) continue;

      // Sort oldest-to-newest so the newest alert ends up at index 0
      toAlert.sort((a, b) => (toBigIntSafe(a.id) > toBigIntSafe(b.id) ? 1 : toBigIntSafe(a.id) < toBigIntSafe(b.id) ? -1 : 0));

      for (const tw of toAlert) {
        alerts.unshift(tw);
        alertsChanged = true;

        const snippet = tw.text.length > 140 ? `${tw.text.slice(0, 137)}...` : tw.text;
        const pushRes = await sendPushNotification(state.tokens, {
          title: `🚨 ${tw.name} (@${tw.handle})`,
          body: `${snippet}\n${tw.url}`,
          url: tw.url,
          handle: tw.handle,
          name: tw.name,
          id: tw.id,
        });
        console.log(`New tweet from @${handle} (${tw.id}):`, pushRes);
        for (const bad of pushRes.invalidTokens) invalidTokensSet.add(bad);
      }

      state.seenTweetIds[handle] = [...seenSet]
        .sort((a, b) => (toBigIntSafe(b) > toBigIntSafe(a) ? 1 : toBigIntSafe(b) < toBigIntSafe(a) ? -1 : 0))
        .slice(0, MAX_SEEN_PER_HANDLE);
      stateChanged = true;
    }
  } else {
    console.log('No handles configured in config/state.');
  }

  if (invalidTokensSet.size > 0) {
    state.tokens = state.tokens.filter((t) => !invalidTokensSet.has(t));
    stateChanged = true;
  }

  if (stateChanged) {
    await STATE_DOC.set(state, { merge: false });
    console.log('Updated config/state in Firestore.');
  }
  if (alertsChanged) {
    await ALERTS_DOC.set({ items: alerts.slice(0, MAX_ALERTS) }, { merge: false });
    console.log('Updated config/alerts in Firestore.');
  }
}

run()
  .then(() => {
    console.log('Check completed.');
    process.exit(0);
  })
  .catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
