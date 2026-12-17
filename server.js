// TextBuilder — text a number, get a build plan by SMS.
// Zero-dependency Node server. Free-tier friendly (any Node host).
// Env: PORT, NEBIUS_API_KEY, NEBIUS_MODEL, LINQ_API_KEY, LINQ_WEBHOOK_SECRET
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const NEBIUS_BASE = 'https://api.tokenfactory.nebius.com/v1';
const MODEL = process.env.NEBIUS_MODEL || 'meta-llama/Llama-3.3-70B-Instruct';

function localPlan(q) {
  return [
    `Plan for: ${q}`,
    '1. Define the smallest useful version (one user, one job).',
    '2. Sketch the flow on paper; cut everything not needed for v1.',
    '3. Build with a free stack; ship a live link today.',
    '4. Put it in front of 3 real users; watch, do not explain.',
    '5. Fix the top friction, then share it publicly.',
  ].join('\n');
}

async function askModel(q) {
  const t0 = Date.now();
  if (!process.env.NEBIUS_API_KEY) {
    return { text: localPlan(q), model: MODEL + ' (demo mode)', latency_ms: Date.now() - t0 };
  }
  const r = await fetch(NEBIUS_BASE + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + process.env.NEBIUS_API_KEY,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: 'You are TextBuilder. Reply with a concise, step-by-step build plan (max 120 words) a solo builder can act on today. Plain text, numbered steps.' },
        { role: 'user', content: q },
      ],
      max_tokens: 300,
    }),
  });
  const data = await r.json();
  const text = data?.choices?.[0]?.message?.content || localPlan(q);
  return { text, model: MODEL, latency_ms: Date.now() - t0 };
}

const OPT_OUT = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'CANCEL', 'END', 'QUIT']);

async function sendSms(to, text) {
  if (!process.env.LINQ_API_KEY) return { skipped: true };
  // POST /v3/messages with no `from`: Linq picks the sending line.
  const r = await fetch('https://api.linqapp.com/api/partner/v3/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + process.env.LINQ_API_KEY,
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      to: [to],
      message: { parts: [{ type: 'text', value: text }] },
    }),
  });
  return { status: r.status };
}

// Standard Webhooks verification (Linq recommended scheme).
function verifyWebhook(rawBody, headers) {
  const secret = process.env.LINQ_WEBHOOK_SECRET;
  if (!secret) return true;
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sig = headers['webhook-signature'];
  if (!id || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return sig.split(' ').some((x) => x.startsWith('v1,') && x.slice(3) === expected);
}

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TextBuilder — text a number, get a build plan</title>
<style>body{font-family:system-ui,sans-serif;background:#FAF6EF;color:#2B2B2B;margin:0;padding:2rem 1rem}
main{max-width:640px;margin:auto}h1{font-size:2.2rem;margin:.2em 0}
.badge{display:inline-block;background:#2B2B2B;color:#FAF6EF;border-radius:999px;padding:.25rem .8rem;font-size:.85rem}
input{width:100%;padding:.8rem;font-size:1rem;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}
button{background:#C96F4A;color:#fff;border:0;padding:.8rem 1.4rem;border-radius:8px;font-size:1rem;margin-top:.6rem;cursor:pointer}
pre{white-space:pre-wrap;background:#fff;border:1px solid #e5ddd0;border-radius:8px;padding:1rem}</style></head>
<body><main>
<h1>TextBuilder</h1>
<p>Text a phone number, get a concise AI answer or step-by-step build plan by SMS. No app install, no login wall — built for builders and creators.</p>
<p class="badge" id="badge">model: ${MODEL} · latency: —</p>
<p>Try the same brain here:</p>
<input id="q" placeholder="e.g. I want to build a habit tracker this weekend">
<button onclick="go()">Get my plan</button>
<pre id="out">Your plan will appear here.</pre>
<script>
async function go(){
  const q=document.getElementById('q').value.trim(); if(!q) return;
  document.getElementById('out').textContent='Thinking…';
  const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({q})});
  const d=await r.json();
  document.getElementById('out').textContent=d.text;
  document.getElementById('badge').textContent='model: '+d.model+' · latency: '+d.latency_ms+' ms';
}
</script></main></body></html>`;

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => resolve(b));
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(page);
    }
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, model: MODEL }));
    }
    if (req.url === '/api/chat' && req.method === 'POST') {
      const { q } = JSON.parse((await readBody(req)) || '{}');
      const out = await askModel(String(q || 'Build something useful'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    }
    if (req.url === '/webhook/linq' && req.method === 'POST') {
      const raw = await readBody(req);
      if (!verifyWebhook(raw, req.headers)) { res.writeHead(401); return res.end('bad signature'); }
      const evt = JSON.parse(raw || '{}');
      const from = evt?.data?.sender_handle?.handle;
      const text = (evt?.data?.parts || []).filter((p) => p.type === 'text').map((p) => p.value).join(' ').trim();
      const health = evt?.data?.chat?.health_status?.status;
      const optedOut = OPT_OUT.has(text.toUpperCase()) || /^opt[ -]?out$/i.test(text);
      if (evt.event_type === 'message.received' && from && text && !optedOut && health !== 'OPTED_OUT') {
        const out = await askModel(text);
        await sendSms(from, out.text);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e && e.message || e) }));
  }
});

server.listen(PORT, () => console.log('TextBuilder listening on', PORT, 'model', MODEL));
