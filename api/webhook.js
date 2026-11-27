// Bot webhook — auto-replies for Instagram, Facebook Messenger and WhatsApp.
// Rules live in Firestore (collection botRules) and are edited from the site
// panel. Channel accounts/numbers are linked LATER: each channel works only
// when its token env vars exist in Vercel; unlinked channels are skipped.
//   WhatsApp : WA_TOKEN, WA_PHONE_ID
//   Facebook : PAGE_TOKEN
//   Instagram: IG_TOKEN, IG_OWN_USERNAME (optional)
//   Webhook verify token: BOT_VERIFY_TOKEN (default bot_verify_2026)

const GRAPH = 'https://graph.facebook.com/v21.0';
const PROJECT = 'agenda-estedaa';
const API_KEY = 'AIzaSyCftEdSY2LSpkiMBZ-Y7FNiRaItcRkE3no';

function norm(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .trim();
}

async function loadRules() {
  try {
    const url = 'https://firestore.googleapis.com/v1/projects/' + PROJECT +
      '/databases/(default)/documents/botRules?key=' + API_KEY + '&pageSize=100';
    const r = await fetch(url);
    if (!r.ok) return [];
    const data = await r.json();
    const docs = data.documents || [];
    return docs.map(d => {
      const f = d.fields || {};
      const get = k => (f[k] && (f[k].stringValue != null ? f[k].stringValue : f[k].booleanValue)) || '';
      return {
        channel: get('channel') || 'all',
        keyword: get('keyword'),
        reply: get('reply'),
        link: get('link'),
        btn: get('btn'),
        active: f.active ? f.active.booleanValue !== false : true
      };
    }).filter(x => x.active && x.keyword && x.reply);
  } catch (e) { return []; }
}

async function loadSettings() {
  try {
    const url = 'https://firestore.googleapis.com/v1/projects/' + PROJECT +
      '/databases/(default)/documents/botSettings/main?key=' + API_KEY;
    const r = await fetch(url);
    if (!r.ok) return {};
    const data = await r.json();
    const f = data.fields || {};
    const get = k => (f[k] && f[k].stringValue) || '';
    return { pageToken: get('pageToken'), pageId: get('pageId'), igId: get('igId') };
  } catch (e) { return {}; }
}

function matchRule(rules, channel, text) {
  const t = norm(text);
  if (!t) return null;
  return rules.find(r => (r.channel === 'all' || r.channel === channel) && t.includes(norm(r.keyword))) || null;
}

async function graphPost(path, token, body) {
  try {
    const r = await fetch(GRAPH + path, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return r.ok;
  } catch (e) { return false; }
}

async function replyWhatsApp(to, rule) {
  const token = process.env.WA_TOKEN || process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WA_PHONE_ID || process.env.WHATSAPP_PHONE_ID;
  if (!token || !phoneId || !to) return;
  const text = rule.link ? rule.reply + '\n' + rule.link : rule.reply;
  await graphPost('/' + phoneId + '/messages', token, {
    messaging_product: 'whatsapp', to: to, type: 'text', text: { body: text }
  });
}

async function replyMessenger(psid, rule, token) {
  if (!token || !psid) return;
  if (rule.link) {
    await graphPost('/me/messages', token, {
      recipient: { id: psid },
      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements: [{
              title: rule.reply.slice(0, 80),
              buttons: [{ type: 'web_url', url: rule.link, title: (rule.btn || 'افتح الرابط').slice(0, 20) }]
            }]
          }
        }
      }
    });
  } else {
    await graphPost('/me/messages', token, {
      recipient: { id: psid }, message: { text: rule.reply }
    });
  }
}

async function replyInstagramComment(commentId, rule, token) {
  if (!token || !commentId) return;
  // Private reply to the comment (opens a DM with the rule message/link)
  const text = rule.link ? rule.reply + '\n' + rule.link : rule.reply;
  await graphPost('/me/messages', token, {
    recipient: { comment_id: commentId }, message: { text: text }
  });
}

export default async function handler(req, res) {
  const verifyToken = process.env.BOT_VERIFY_TOKEN || 'bot_verify_2026';

  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === verifyToken) {
      return res.status(200).send(challenge);
    }
    return res.status(200).json({ ok: true, service: 'bot-webhook' });
  }

  if (req.method !== 'POST') return res.status(405).json({ ok: false });

  const body = req.body || {};
  const obj = body.object || '';
  let rules = null;
  const getRules = async () => { if (!rules) rules = await loadRules(); return rules; };

  try {
    if (obj === 'whatsapp_business_account') {
      for (const entry of body.entry || []) {
        for (const change of entry.changes || []) {
          const msgs = (change.value && change.value.messages) || [];
          for (const m of msgs) {
            if (m.type !== 'text') continue;
            const rule = matchRule(await getRules(), 'whatsapp', m.text && m.text.body);
            if (rule) await replyWhatsApp(m.from, rule);
          }
        }
      }
    } else if (obj === 'page' || obj === 'instagram') {
      const channel = obj === 'instagram' ? 'instagram' : 'facebook';
      const settings = await loadSettings();
      const token = channel === 'instagram'
        ? (process.env.IG_TOKEN || settings.pageToken || process.env.PAGE_TOKEN)
        : (settings.pageToken || process.env.PAGE_TOKEN);
      for (const entry of body.entry || []) {
        for (const ev of entry.messaging || []) {
          if (ev.message && ev.message.text && !ev.message.is_echo) {
            const rule = matchRule(await getRules(), channel, ev.message.text);
            if (rule) await replyMessenger(ev.sender && ev.sender.id, rule, token);
          }
        }
        for (const change of entry.changes || []) {
          if (change.field === 'comments' && change.value) {
            const v = change.value;
            const own = process.env.IG_OWN_USERNAME || '';
            if (own && v.from && v.from.username === own) continue;
            const rule = matchRule(await getRules(), 'instagram', v.text);
            if (rule) await replyInstagramComment(v.id, rule, token);
          }
        }
      }
    }
  } catch (e) { /* never fail the webhook */ }

  return res.status(200).json({ ok: true });
}
