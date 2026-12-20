// TextBuilder — Cloudflare Worker (free tier, no card).
// Text a number, get a concise AI answer / build plan back by message.
// Linq Partner API v3 inbound webhook + outbound messages.
// Nebius Token Factory (OpenAI-compatible) open-model inference.
// Secrets (Worker secrets, never committed):
//   NEBIUS_API_KEY, LINQ_API_KEY, LINQ_WEBHOOK_SECRET
// Vars: NEBIUS_MODEL (default meta-llama/Llama-3.3-70B-Instruct)

const NEBIUS_BASE = 'https://api.tokenfactory.nebius.com/v1';
const DEFAULT_MODEL = 'meta-llama/Llama-3.3-70B-Instruct';
const OPT_OUT = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'CANCEL', 'END', 'QUIT']);
const AGENT_NUMBER = '+14157699756';
// Redacted 5-turn mirror for the Linq judge check (GET /api/turns).
// Persisted in Cloudflare KV (binding TURNS_KV) so a turn recorded by the
// webhook isolate is visible to a later GET on another isolate; falls back
// to in-memory when the binding is absent. Holds no phone numbers or emails.
const TURNS = [];
const TURNS_KEY = 'turns:last5';
function redact(t) {
  return String(t || '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[number]')
    .slice(0, 280);
}
async function recordTurn(env, channel, inbound, outbound) {
  const turn = { at: new Date().toISOString(), channel, inbound: redact(inbound), outbound: redact(outbound) };
  TURNS.push(turn);
  while (TURNS.length > 5) TURNS.shift();
  if (env && env.TURNS_KV) {
    try {
      const prev = JSON.parse((await env.TURNS_KV.get(TURNS_KEY)) || '[]');
      const next = [...(Array.isArray(prev) ? prev : []), turn].slice(-5);
      await env.TURNS_KV.put(TURNS_KEY, JSON.stringify(next));
    } catch (e) { /* mirror is best-effort; never break messaging */ }
  }
}
async function readTurns(env) {
  if (env && env.TURNS_KV) {
    try {
      const stored = JSON.parse((await env.TURNS_KV.get(TURNS_KEY)) || '[]');
      if (Array.isArray(stored) && stored.length) return stored.slice(-5);
    } catch (e) { /* fall through to memory */ }
  }
  return TURNS.slice(-5);
}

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

// Feedback v2: generic prompts get one context follow-up before generating.
function isGeneric(q) {
  const words = String(q).trim().split(/\s+/).filter(Boolean);
  return words.length <= 6 && !/(stack|budget|weekend|hour|day|week|react|python|swift|kotlin|flutter|node|ios|android)/i.test(q);
}
const CONTEXT_Q = 'Quick context so your plan is tailored, not generic: what stack do you use, and how much time do you have (e.g. "React, this weekend")? Reply with that and I will build your plan.';

async function askModel(env, q) {
  const model = env.NEBIUS_MODEL || DEFAULT_MODEL;
  const t0 = Date.now();
  if (!env.NEBIUS_API_KEY && env.AI) {
    // Free live inference fallback (Cloudflare Workers AI) until Nebius key is set.
    try {
      const cfModel = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
      const out = await env.AI.run(cfModel, {
        messages: [
          { role: 'system', content: 'You are TextBuilder. Reply with a concise, specific, step-by-step build plan (max 120 words) a solo builder can act on today. Plain text, numbered steps, tailored to the exact idea asked. No generic filler.' },
          { role: 'user', content: q },
        ],
        max_tokens: 300,
      });
      const text = out?.response;
      if (text) return { text, model: cfModel + ' (Workers AI)', latency_ms: Date.now() - t0, live: true };
    } catch (e) { /* fall through to demo */ }
  }
  if (!env.NEBIUS_API_KEY) {
    return { text: localPlan(q), model: model + ' (demo mode)', latency_ms: Date.now() - t0, live: false };
  }
  const r = await fetch(NEBIUS_BASE + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + env.NEBIUS_API_KEY,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: 'You are TextBuilder. Reply with a concise, step-by-step build plan (max 120 words) a solo builder can act on today. Plain text, numbered steps.' },
        { role: 'user', content: q },
      ],
      max_tokens: 300,
    }),
  });
  const data = await r.json().catch(() => ({}));
  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    return { text: localPlan(q), model: model + ' (demo mode)', latency_ms: Date.now() - t0, live: false };
  }
  return { text, model, latency_ms: Date.now() - t0, live: true };
}

async function sendMessage(env, to, text) {
  if (!env.LINQ_API_KEY) return { skipped: true };
  // POST /v3/messages with no `from`: Linq picks the sending line.
  const r = await fetch('https://api.linqapp.com/api/partner/v3/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + env.LINQ_API_KEY,
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      to: [to],
      message: { parts: [{ type: 'text', value: text }] },
    }),
  });
  return { status: r.status };
}

function b64ToBytes(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Standard Webhooks verification (Linq recommended scheme).
async function verifyWebhook(env, rawBody, headers) {
  const secret = env.LINQ_WEBHOOK_SECRET;
  if (!secret) return true; // not configured yet (pre-subscription)
  const id = headers.get('webhook-id');
  const ts = headers.get('webhook-timestamp');
  const sig = headers.get('webhook-signature');
  if (!id || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const keyBytes = b64ToBytes(secret.startsWith('whsec_') ? secret.slice(6) : secret);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${rawBody}`));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return sig.split(' ').some((s) => s.startsWith('v1,') && s.slice(3) === expected);
}

function page(model) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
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
<p>Text a phone number, get a concise AI answer or step-by-step build plan back by message. No app install, no login wall — built for builders and creators.</p>
<p class="badge" id="badge">model: ${model} · latency: —</p>
<p><a href="sms:${AGENT_NUMBER}?&body=START" style="display:inline-block;background:#C96F4A;color:#fff;padding:.8rem 1.4rem;border-radius:8px;text-decoration:none;font-weight:600">Text START to +1 (415) 769-9756</a></p>
<p>Try the same brain here:</p>
<input id="q" placeholder="e.g. I want to build a habit tracker this weekend">
<button onclick="go()">Get my plan</button>
<pre id="out">Your plan will appear here.</pre>
<script>
let pendingQ=null;
async function go(){
  const v=document.getElementById('q').value.trim(); if(!v) return;
  document.getElementById('out').textContent='Thinking…';
  const payload=pendingQ?{q:pendingQ,context:v}:{q:v};
  const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const d=await r.json();
  document.getElementById('out').textContent=d.text;
  document.getElementById('badge').textContent='model: '+d.model+' · latency: '+d.latency_ms+' ms';
  if(d.needs_context){pendingQ=v;document.getElementById('q').value='';document.getElementById('q').placeholder='e.g. React, this weekend';}
  else pendingQ=null;
}
</script></main></body></html>`;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const model = env.NEBIUS_MODEL || DEFAULT_MODEL;
    try {
      if (url.pathname === '/' && req.method === 'GET') {
        return new Response(page(model), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/healthz' || url.pathname === '/api/health') {
        return Response.json({ ok: true, model, live_inference: Boolean(env.NEBIUS_API_KEY || env.AI), messaging: Boolean(env.LINQ_API_KEY) });
      }
      if ((url.pathname === '/api/chat' || url.pathname === '/api/brain') && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        const q = body.q || body.message || body.text || 'Build something useful';
        if (isGeneric(q) && !body.context) {
          const out = { text: CONTEXT_Q, model: 'context follow-up', latency_ms: 0, live: true, needs_context: true };
          await recordTurn(env, 'web', q, out.text);
          return Response.json(out);
        }
        const fullQ = body.context ? `${q} (context: ${String(body.context).slice(0, 200)})` : q;
        const out = await askModel(env, String(fullQ).slice(0, 500));
        await recordTurn(env, 'web', q, out.text);
        return Response.json(out);
      }
      if (url.pathname === '/api/turns' && req.method === 'GET') {
        return Response.json({ turns: await readTurns(env) });
      }
      if (url.pathname === '/webhook/linq' && req.method === 'POST') {
        const raw = await req.text();
        if (!(await verifyWebhook(env, raw, req.headers))) {
          return new Response('bad signature', { status: 401 });
        }
        const evt = JSON.parse(raw || '{}');
        if (evt.event_type === 'message.received') {
          const from = evt?.data?.sender_handle?.handle;
          const text = (evt?.data?.parts || [])
            .filter((p) => p.type === 'text')
            .map((p) => p.value)
            .join(' ')
            .trim();
          const health = evt?.data?.chat?.health_status?.status;
          const optedOut = OPT_OUT.has(text.toUpperCase()) || /^opt[ -]?out$/i.test(text);
          if (from && text && !optedOut && health !== 'OPTED_OUT') {
            ctx.waitUntil((async () => {
              const pendingKey = 'pending:' + from;
              let reply;
              const pending = env.TURNS_KV ? await env.TURNS_KV.get(pendingKey).catch(() => null) : null;
              if (pending) {
                await env.TURNS_KV.delete(pendingKey).catch(() => {});
                const out = await askModel(env, `${pending} (context: ${text.slice(0, 200)})`);
                reply = out.text;
              } else if (isGeneric(text) && !/^start$/i.test(text)) {
                if (env.TURNS_KV) await env.TURNS_KV.put(pendingKey, text.slice(0, 500), { expirationTtl: 3600 }).catch(() => {});
                reply = CONTEXT_Q;
              } else {
                const out = await askModel(env, text.slice(0, 500));
                reply = out.text;
              }
              await recordTurn(env, 'linq', text, reply);
              await sendMessage(env, from, reply);
            })());
          }
        }
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    } catch (e) {
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
  },
};
