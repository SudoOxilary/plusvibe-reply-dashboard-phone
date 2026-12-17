// The /api/* handler, called by the Cloudflare Worker (src/worker.js).

const API_BASE = 'https://api.plusvibe.ai/api/v1';

// Brute-force brake. On Workers this is per-isolate memory: a speed bump, not a guarantee.
const failures = new Map(); // ip -> { count, until }

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function safeEqual(a, b) {
  // Hash both so the comparison takes the same time whatever the input.
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function checkAuth(request, env, ip) {
  const f = failures.get(ip);
  if (f && f.until > Date.now()) return 'locked';
  const pw = request.headers.get('x-app-password') || '';
  const user = (await safeEqual(pw, env.APP_PASSWORD)) ? 'ok' : env.JACK_PASSWORD && (await safeEqual(pw, env.JACK_PASSWORD)) ? 'jack' : '';
  if (user) { failures.delete(ip); return user; }
  const count = (f ? f.count : 0) + 1;
  failures.set(ip, { count, until: count >= 5 ? Date.now() + 5 * 60 * 1000 : 0 });
  if (failures.size > 10000) failures.clear();
  return 'bad';
}

// PLUSVIBE_WORKSPACE_ID holds one or more workspaces, separated by commas or new lines.
// Each is "workspace_id", or "workspace_id:api_key" when that workspace needs its own key
// (otherwise PLUSVIBE_API_KEY is used).
function workspaces(env) {
  return String(env.PLUSVIBE_WORKSPACE_ID || '').split(/[\s,]+/).filter(Boolean).map((entry) => {
    const i = entry.indexOf(':');
    return i < 0 ? { id: entry, key: env.PLUSVIBE_API_KEY } : { id: entry.slice(0, i), key: entry.slice(i + 1) || env.PLUSVIBE_API_KEY };
  });
}
// The workspace a request is about (?ws=...), else the first one.
const pickWs = (env, id) => { const all = workspaces(env); return all.find((w) => w.id === id) || all[0]; };

async function plusvibe(ws, env, method, apiPath, { query = {}, body } = {}) {
  const url = new URL(API_BASE + apiPath);
  url.searchParams.set('workspace_id', ws.id);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: { 'x-api-key': ws.key, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 300) }; }
  // Cloudflare's "error code: 1015" page (or a plain 429) means PlusVibe is rate limiting us.
  if (res.status === 429 || /error code:?\s*1015/i.test(text)) {
    return json(429, { message: 'PlusVibe rate limit hit. Wait a minute, then refresh.' });
  }
  return json(res.status, data);
}

// ---------- saved settings, shared by every device ----------
// One KV blob: { calendly: { [client]: { url, text } }, templates: [{ id, client, name, body }],
//   hidden: { threadId: latest message time }, followups: { threadId: { due, at, thread } }, ai: { [client]: instructions } }
// client '' = all clients. `store` is { get(): string|null, put(string) }: Cloudflare KV.
const normClient = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const str = (v, max) => String(v ?? '').slice(0, max);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const readJson = (request) => request.json().then(obj, () => ({}));

async function readReplies(store) {
  let d = {};
  try { d = obj(JSON.parse((await store.get()) || '{}')); } catch {}
  return {
    calendly: obj(d.calendly),
    templates: Array.isArray(d.templates) ? d.templates : [],
    hidden: obj(d.hidden),
    followups: obj(d.followups),
    ai: obj(d.ai),
  };
}

async function changeReplies(store, fn) {
  const d = await readReplies(store);
  fn(d);
  await store.put(JSON.stringify(d));
  return json(200, d);
}

// Any web link works (Calendly, Cal.com, your own site...), it just has to be a real http(s) URL.
const badUrl = (url) => { if (!url) return false; try { return !/^https?:$/.test(new URL(url).protocol); } catch { return true; } };

async function handleReplies(request, method, p, store) {
  if (!store) return json(500, { message: 'Saving replies is not set up on the server (see README).' });
  const body = () => readJson(request);

  // GET /api/replies -> everything
  if (method === 'GET' && p === '/api/replies') return json(200, await readReplies(store));

  // POST /api/templates { id?, client, name, body } -> add, or update when id exists
  if (method === 'POST' && p === '/api/templates') {
    const t = await body();
    const tpl = {
      id: str(t.id, 40) || Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      client: normClient(str(t.client, 100)), name: str(t.name, 200), body: str(t.body, 20000),
    };
    if (!tpl.body.trim()) return json(400, { message: 'Write the message first' });
    return changeReplies(store, (d) => {
      const i = d.templates.findIndex((x) => x.id === tpl.id);
      if (i >= 0) d.templates[i] = tpl; else d.templates.push(tpl);
    });
  }

  // DELETE /api/templates/:id
  const m = p.match(/^\/api\/templates\/([\w-]+)$/);
  if (method === 'DELETE' && m) return changeReplies(store, (d) => { d.templates = d.templates.filter((x) => x.id !== m[1]); });

  // PUT /api/calendly { client, url, text } -> empty url removes the link
  if (method === 'PUT' && p === '/api/calendly') {
    const b = await body();
    const key = normClient(str(b.client, 100)), url = str(b.url, 2000).trim();
    if (badUrl(url)) return json(400, { message: 'That is not a valid link. It should look like https://...' });
    return changeReplies(store, (d) => { if (url) d.calendly[key] = { url, text: str(b.text, 200).trim() }; else delete d.calendly[key]; });
  }

  // PUT /api/ai { client, text } -> the AI draft instructions for a client ('' = all clients); empty text removes them
  if (method === 'PUT' && p === '/api/ai') {
    const b = await body();
    const key = normClient(str(b.client, 100)), text = str(b.text, 20000).trim();
    return changeReplies(store, (d) => { if (text) d.ai[key] = text; else delete d.ai[key]; });
  }

  // PUT /api/hidden { id, at } -> hide a thread until a message newer than `at` arrives; no `at` unhides.
  // Entries older than 14 days are dropped (the inbox only loads 7), so the list never piles up.
  if (method === 'PUT' && p === '/api/hidden') {
    const b = await body();
    return changeReplies(store, (d) => {
      if (b.at) d.hidden[str(b.id, 100)] = str(b.at, 40); else delete d.hidden[str(b.id, 100)];
      for (const [k, at] of Object.entries(d.hidden)) if (!(Date.parse(at) > Date.now() - 14 * 86400e3)) delete d.hidden[k];
    });
  }

  // PUT /api/followups { id, due: 'YYYY-MM-DD', thread } -> hide the thread until `due`; no `due` removes it.
  // A copy of the thread is kept so it can come back even after it's older than the 7 days the inbox loads.
  // Follow-ups more than 30 days past their date are dropped.
  if (method === 'PUT' && p === '/api/followups') {
    const b = await body();
    const id = str(b.id, 100);
    const due = str(b.due, 10);
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return json(400, { message: 'Pick a date' });
    const thread = { ...obj(b.thread), thread_id: id };
    if (due && JSON.stringify(thread).length > 20000) return json(400, { message: 'Thread too large to save' });
    return changeReplies(store, (d) => {
      if (due) d.followups[id] = { due, at: new Date().toISOString(), thread }; else delete d.followups[id];
      for (const [k, f] of Object.entries(d.followups)) if (!(Date.parse(f.due) > Date.now() - 30 * 86400e3)) delete d.followups[k];
    });
  }

  return null;
}

// ---------- AI drafts (Cloudflare Workers AI, free daily allowance) ----------
const AI_MODEL = '@cf/qwen/qwen3.8-27b';
const AI_TEMPERATURE = 0.3;

// POST /api/draft { client, campaign, lead_name, messages: [{ me, when, subject, step, text }] } -> { draft }
// The draft may contain {calendly}, {first_name} and {sender_first_name}; the phone fills those in, like in a template.
async function draftReply(request, env, store) {
  if (!env.AI) return json(500, { message: 'AI is not set up on the server (see README).' });
  const b = await readJson(request);
  const client = normClient(str(b.client, 100));
  const d = store ? await readReplies(store) : { templates: [], calendly: {}, ai: {} };

  // Newest messages first until about 12,000 characters, then back in date order.
  const convo = [];
  let size = 0;
  for (const m of (Array.isArray(b.messages) ? b.messages : []).slice(-20).reverse()) {
    const who = m.me ? 'Us' + (m.step ? ` (campaign email, step ${str(m.step, 5)})` : '') : 'Lead';
    const text = [who + ' · ' + str(m.when, 40).slice(0, 10), m.subject ? 'Subject: ' + str(m.subject, 300) : '', str(m.text, 3000)].filter(Boolean).join('\n');
    if (size + text.length > 12000 && convo.length) break;
    convo.unshift(text); size += text.length;
  }
  if (!convo.length) return json(400, { message: 'No messages to reply to' });

  // "All clients" instructions first, then this client's.
  const notes = [d.ai[''], client && d.ai[client]].filter((t) => t && t.trim());
  const tpls = d.templates.filter((t) => !t.client || t.client === client).slice(0, 10);
  const hasLink = !!(d.calendly[client] || d.calendly['']);
  const system = [
    'You reply to emails from leads. Write our reply to the lead\'s last email.',
    '',
    'Rules:',
    '- Write only the email. No subject line, no intro, no notes.',
    '- Short: 2 to 4 sentences. Plain text. Sound like a real person.',
    '- Use the same language as the lead.',
    '- Answer what the lead said.',
    '- Use only facts from the instructions or the emails. Never make anything up.',
    '- If it fits, suggest a call.',
    hasLink ? '- For the booking link, write {calendly}. Never write a URL.' : '- No links.',
    '- Write {first_name} for the lead\'s name and {sender_first_name} for our name.',
    '- Sign off like our earlier emails. If unsure, no sign-off.',
    notes.length ? '\nInstructions:\n' + notes.join('\n') : '',
    tpls.length ? '\nExample replies. Copy their style. Use one if it fits:\n' + tpls.map((t) => `--- ${t.name || 'Example'} ---\n${t.body}`).join('\n') : '',
  ].join('\n');
  const user = [
    b.campaign ? 'Campaign: ' + str(b.campaign, 200) : '',
    b.lead_name ? 'Lead\'s first name: ' + str(b.lead_name, 100) : '',
    'Emails, oldest first:\n\n' + convo.join('\n\n'),
    '\nWrite our reply to the lead\'s last email.',
  ].filter(Boolean).join('\n');

  let r;
  try {
    r = await env.AI.run(AI_MODEL, { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 800, temperature: AI_TEMPERATURE, reasoning_effort: 'low' });
  } catch (e) {
    if (/neuron|4006|daily|allocation/i.test(e.message)) return json(429, { message: 'The free daily AI limit is used up. It resets at 00:00 UTC.' });
    throw e;
  }
  let draft = String((r && (r.response ?? (r.choices && r.choices[0] && r.choices[0].message.content))) || '').trim();
  draft = draft.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
  draft = draft.replace(/^(here('s| is)[^\n]*:|subject:[^\n]*)\s*/i, '').replace(/^"([\s\S]*)"$/, '$1')
    // Every kind of line break becomes \n; every line loses its trailing whitespace (any Unicode space) and
    // invisible formatting characters (\p{Cf}: zero-width spaces, BOMs...), so a line that only looked empty is
    // empty; then never more than one blank line in a row.
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').replace(/(?:[^\S\n]|\p{Cf})+$/gmu, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!draft) return json(502, { message: 'The AI returned nothing. Try again.' });
  return json(200, { draft });
}

function missingConfig(env) {
  const missing = ['PLUSVIBE_WORKSPACE_ID', 'APP_PASSWORD'].filter((k) => !env[k]);
  if (!env.PLUSVIBE_API_KEY && workspaces(env).some((w) => !w.key)) missing.unshift('PLUSVIBE_API_KEY');
  return missing;
}

export async function handleApi(request, env, ip, kv) {
  try {
    const missing = missingConfig(env);
    if (missing.length) return json(500, { message: 'Server not configured, missing: ' + missing.join(', ') });

    const auth = await checkAuth(request, env, ip || 'unknown');
    if (auth === 'locked') return json(429, { message: 'Too many wrong passwords. Wait 5 minutes.' });
    if (auth === 'bad') return json(401, { message: 'Wrong password' });

    // Jack's login only ever gets his own workspace, and has its own saved settings.
    if (auth === 'jack') {
      const own = workspaces(env).find((w) => w.id === env.JACK_WORKSPACE_ID);
      if (!own) return json(500, { message: 'Jack\'s workspace is not in PLUSVIBE_WORKSPACE_ID' });
      env = { ...env, PLUSVIBE_WORKSPACE_ID: `${own.id}:${own.key}` };
    }
    const key = auth === 'jack' ? 'replies:jack' : 'replies';
    const store = kv && { get: () => kv.get(key), put: (v) => kv.put(key, v) };

    const url = new URL(request.url);
    const p = url.pathname;
    const method = request.method;
    const ws = pickWs(env, url.searchParams.get('ws'));

    // GET /api/threads?cursor=...&since=<ms>
    // Every workspace is fetched and merged into one list, newest first. Each thread gets
    // `_ws` (its workspace). The cursor is JSON { [workspace]: starting_after } for the
    // workspaces that have more; one stops paging once its page reaches threads older than `since`.
    if (method === 'GET' && p === '/api/threads') {
      const since = Number(url.searchParams.get('since')) || 0;
      let cursors = null;
      try { cursors = JSON.parse(url.searchParams.get('cursor') || 'null'); } catch {}
      const todo = workspaces(env).filter((w) => !cursors || cursors[w.id]);
      const pages = await Promise.all(todo.map(async (w) => {
        const query = { limit: 30, starting_after: cursors ? cursors[w.id] : '' };
        const res = await plusvibe(w, env, 'GET', '/unibox/threads', { query });
        return { w, res, d: res.ok ? await res.json() : null };
      }));
      const failed = pages.find((x) => !x.res.ok);
      if (failed && pages.every((x) => !x.res.ok)) return failed.res;
      const ts = (t) => Date.parse((t.latest_message || {}).timestamp) || 0;
      const data = [], next = {};
      for (const { w, d } of pages) {
        if (!d) continue;
        const list = Array.isArray(d) ? d : d.data || [];
        for (const t of list) data.push({ ...t, _ws: w.id });
        const old = since && list.some((t) => ts(t) && ts(t) < since);
        if (d.has_more && d.next_starting_after && !old) next[w.id] = d.next_starting_after;
      }
      data.sort((a, b) => ts(b) - ts(a));
      const has_more = Object.keys(next).length > 0;
      return json(200, { data, has_more, next_starting_after: has_more ? JSON.stringify(next) : null,
        ...(failed ? { warning: 'One workspace could not be loaded: ' + ((await failed.res.json()).message || failed.res.status) } : {}) });
    }

    // GET /api/changes?since=<ms> -> Unibox emails (lead replies and replies you sent, not campaign
    // emails) stored since then, in every workspace, each tagged `_ws`. Sending a reply doesn't
    // move a thread up the thread list, so this is how the inbox notices replies sent in PlusVibe.
    // since_id takes an email id; one built from a time (seconds in hex, then zeros) means "after this time".
    if (method === 'GET' && p === '/api/changes') {
      const since = Number(url.searchParams.get('since')) || Date.now() - 3600e3;
      const sinceId = Math.floor(since / 1000).toString(16).padStart(8, '0') + '0'.repeat(16);
      const data = [];
      let has_more = false, failed = null;
      await Promise.all(workspaces(env).map(async (w) => {
        let cursor = '';
        for (let page = 0; page < 3; page++) {
          const res = await plusvibe(w, env, 'GET', '/unibox/emails', { query: { since_id: sinceId, email_type: 'all', preview_only: 'true', starting_after: cursor } });
          if (!res.ok) { failed = res; return; }
          const d = await res.json();
          for (const e of Array.isArray(d) ? d : d.data || []) data.push({ ...e, _ws: w.id });
          if (!d.has_more || !d.next_starting_after) return;
          cursor = d.next_starting_after;
        }
        has_more = true;
      }));
      if (failed) return failed;
      return json(200, { data, has_more });
    }

    if (/^\/api\/(replies|templates|calendly|hidden|followups|ai)(\/|$)/.test(p)) {
      const res = await handleReplies(request, method, p, store);
      if (res) return res;
    }

    // GET /api/thread/:id -> all messages in the conversation
    let m = p.match(/^\/api\/thread\/([\w-]+)$/);
    if (method === 'GET' && m) {
      return plusvibe(ws, env, 'GET', '/unibox/emails', { query: { thread_id: m[1], email_type: 'all' } });
    }

    // GET /api/campaign-emails?lead=... -> the campaign (sequence) emails we sent this lead.
    // These are not part of the Unibox thread, so they need their own call.
    if (method === 'GET' && p === '/api/campaign-emails') {
      const lead = url.searchParams.get('lead');
      if (!lead) return json(400, { message: 'Missing lead' });
      return plusvibe(ws, env, 'GET', '/unibox/campaign-emails', { query: { lead } });
    }

    // GET /api/campaigns -> [{ id, name, parent_id, ws }] for every campaign (incl. subsequences) in every workspace
    if (method === 'GET' && p === '/api/campaigns') {
      const out = [];
      for (const w of workspaces(env)) {
        let cursor = '';
        for (let page = 0; page < 20; page++) {
          if (out.length || page > 0) await new Promise((r) => setTimeout(r, 300)); // stay under PlusVibe's rate limit
          const res = await plusvibe(w, env, 'GET', '/campaign/list-all', { query: { limit: 100, starting_after: cursor } });
          if (!res.ok) return res;
          const d = await res.json();
          // PlusVibe answers the first page (no cursor) with a bare array, and later pages
          // with { data, has_more, next_starting_after }, so accept both.
          const list = Array.isArray(d) ? d : d.data || [];
          for (const c of list) out.push({ id: c.id, name: c.camp_name || '', parent_id: c.parent_camp_id || '', ws: w.id });
          const next = Array.isArray(d)
            ? (list.length >= 100 ? list[list.length - 1].id : '')
            : (d.has_more ? d.next_starting_after : '');
          if (!next) break;
          cursor = next;
        }
      }
      return json(200, { data: out });
    }

    // POST /api/thread/:id/read
    m = p.match(/^\/api\/thread\/([\w-]+)\/read$/);
    if (method === 'POST' && m) {
      return plusvibe(ws, env, 'POST', `/unibox/threads/${m[1]}/mark-as-read`, { body: { workspace_id: ws.id } });
    }

    // GET /api/labels -> the workspace's lead labels [{ key, name, ... }]
    if (method === 'GET' && p === '/api/labels') {
      return plusvibe(ws, env, 'GET', '/workspace-settings/lead-labels');
    }

    // POST /api/label { email, campaign_id, label } -> set the lead's label ('' removes it).
    // Subsequences in PlusVibe that start on a label then pick the lead up.
    if (method === 'POST' && p === '/api/label') {
      const b = await readJson(request);
      if (!b.email) return json(400, { message: 'Missing email' });
      return plusvibe(ws, env, 'POST', '/lead/data/update', {
        body: { workspace_id: ws.id, campaign_id: b.campaign_id, email: b.email, variables: { label: b.label || '' } },
      });
    }

    if (method === 'POST' && p === '/api/draft') return draftReply(request, env, store);

    // POST /api/reply { reply_to_id, subject, from, to, body(html), cc? }
    if (method === 'POST' && p === '/api/reply') {
      const b = await readJson(request);
      const missing = ['reply_to_id', 'subject', 'from', 'to', 'body'].find((k) => !b[k]);
      if (missing) return json(400, { message: `Missing ${missing}` });
      const { reply_to_id, subject, from, to, body, cc } = b;
      return plusvibe(ws, env, 'POST', '/unibox/emails/reply', { body: { reply_to_id, subject, from, to, body, ...(cc ? { cc } : {}) } });
    }

    return json(404, { message: 'Not found' });
  } catch (e) {
    console.error(e);
    return json(502, { message: 'Server error: ' + e.message });
  }
}
