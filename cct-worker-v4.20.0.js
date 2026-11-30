// Crime Chain Tracker — cross-device Crime Profit sync backend
// Deploy target: Cloudflare Workers (free tier)
//
// SETUP
//   1. npm install -g wrangler   (or use `npx wrangler`)
//   2. wrangler kv namespace create CCT_SYNC
//      -> paste the returned id into wrangler.toml (see below)
//   3. wrangler secret put ADMIN_KEY
//      -> type any long random string; this guards the /admin/stats endpoint
//   4. wrangler deploy
//   5. Copy the resulting *.workers.dev URL into the userscript's
//      SYNC_WORKER_URL constant, and into its @connect metadata line.
//
// wrangler.toml (create alongside this file):
//   name = "cct-sync"
//   main = "cct-sync-worker.js"
//   compatibility_date = "2026-01-01"
//   kv_namespaces = [
//     { binding = "CCT_SYNC", id = "PASTE_YOUR_KV_NAMESPACE_ID_HERE" }
//   ]
//
// DATA MODEL
//   One KV entry per sync token: key "records:<token>", value = JSON array
//   of profit records (same shape the userscript stores locally). Whole
//   blob is read + rewritten per push, which is why pushes are batched
//   client-side every ~10 min rather than fired per crime outcome — KV's
//   free tier allows only 1,000 writes/day *shared across every token*,
//   so one write per sync cycle per device is the budget this is built to.
//
// QUOTA SAFETY
//   - MAX_RECORDS_PER_TOKEN caps blob size so one token can't balloon
//     towards KV's 25MB per-value ceiling or eat a disproportionate share
//     of the 1GB total free storage.
//   - MAX_RECORD_AGE_DAYS prunes ancient records on every write, since the
//     userscript's own history view rarely needs anything that old and it
//     keeps blobs (and thus read/write payload size) small.
//   - MAX_PUSH_BATCH rejects abnormally large single requests outright
//     rather than accepting and pruning after the fact.

const MAX_RECORDS_PER_TOKEN = 4000;
const MAX_RECORD_AGE_DAYS = 400;
const MAX_PUSH_BATCH = 500;
const TOKEN_RE = /^[a-zA-Z0-9_-]{16,64}$/;

function cors(resp) {
    resp.headers.set('Access-Control-Allow-Origin', '*');
    resp.headers.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    resp.headers.set('Access-Control-Allow-Headers', 'Content-Type');
    return resp;
}

function json(data, status = 200) {
    return cors(new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    }));
}

function isValidToken(token) {
    return typeof token === 'string' && TOKEN_RE.test(token);
}

// Mirrors the shape recordProfitFromOutcomeJSON() builds client-side.
// Deliberately strict: this is the one place an attacker with a guessed
// or leaked token could try to write garbage into your KV, so anything
// that doesn't match the expected shape is rejected outright.
function isValidRecord(r) {
    return r && typeof r === 'object'
        && typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 80
        && typeof r.ts === 'string' && !Number.isNaN(Date.parse(r.ts))
        && typeof r.cash === 'number' && Number.isFinite(r.cash)
        && typeof r.itemValue === 'number' && Number.isFinite(r.itemValue)
        && typeof r.total === 'number' && Number.isFinite(r.total)
        && Array.isArray(r.items) && r.items.length <= 50
        && (r.nerve === null || (typeof r.nerve === 'number' && Number.isFinite(r.nerve)));
}

async function readBlob(kv, token) {
    const raw = await kv.get(`records:${token}`);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return [];
    }
}

async function writeBlob(kv, token, records) {
    await kv.put(`records:${token}`, JSON.stringify(records));
}

function pruneAndCap(records) {
    const cutoff = Date.now() - MAX_RECORD_AGE_DAYS * 86400000;
    let pruned = records.filter((r) => {
        const t = Date.parse(r.ts);
        return Number.isFinite(t) && t >= cutoff;
    });
    pruned.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)); // newest first
    if (pruned.length > MAX_RECORDS_PER_TOKEN) pruned = pruned.slice(0, MAX_RECORDS_PER_TOKEN);
    return pruned;
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        if (request.method === 'OPTIONS') {
            return cors(new Response(null, { status: 204 }));
        }

        // POST /records  { token, records: [...] }
        // Merges the pushed batch into the token's stored blob (dedupe by id),
        // prunes/caps, writes back. One KV read + one KV write per call.
        if (url.pathname === '/records' && request.method === 'POST') {
            let body;
            try {
                body = await request.json();
            } catch (_) {
                return json({ error: 'invalid-json' }, 400);
            }
            const { token, records } = body || {};
            if (!isValidToken(token)) return json({ error: 'invalid-token' }, 400);
            if (!Array.isArray(records) || records.length === 0) return json({ error: 'no-records' }, 400);
            if (records.length > MAX_PUSH_BATCH) return json({ error: 'batch-too-large' }, 400);
            if (!records.every(isValidRecord)) return json({ error: 'invalid-record-shape' }, 400);

            const existing = await readBlob(env.CCT_SYNC, token);
            const existingIds = new Set(existing.map((r) => r.id));
            const merged = existing.slice();
            for (const r of records) {
                if (!existingIds.has(r.id)) {
                    merged.push(r);
                    existingIds.add(r.id);
                }
            }
            const final = pruneAndCap(merged);
            await writeBlob(env.CCT_SYNC, token, final);
            return json({ ok: true, count: final.length });
        }

        // GET /records?token=...&since=<epoch_ms>
        // Returns records newer than `since` (or everything, if omitted).
        // Reads are cheap (100k/day free) so no batching pressure here.
        if (url.pathname === '/records' && request.method === 'GET') {
            const token = url.searchParams.get('token');
            const since = Number(url.searchParams.get('since') || 0);
            if (!isValidToken(token)) return json({ error: 'invalid-token' }, 400);

            const all = await readBlob(env.CCT_SYNC, token);
            const filtered = since ? all.filter((r) => Date.parse(r.ts) > since) : all;
            return json({ ok: true, records: filtered });
        }

        // GET /warrant?token=... and POST /warrant { token, state }
        // Separate state endpoint; /records validation remains unchanged.
        if (url.pathname === '/warrant' && request.method === 'GET') {
            const token = url.searchParams.get('token');
            if (!isValidToken(token)) return json({ error: 'invalid-token' }, 400);
            let state = null;
            try { const raw = await env.CCT_SYNC.get(`warrant:${token}`); if (raw) state = JSON.parse(raw); } catch (_) { state = null; }
            return json({ ok: true, state });
        }
        if (url.pathname === '/warrant' && request.method === 'POST') {
            let body;
            try { body = await request.json(); } catch (_) { return json({ error: 'invalid-json' }, 400); }
            const { token, state } = body || {};
            if (!isValidToken(token)) return json({ error: 'invalid-token' }, 400);
            if (!state || typeof state !== 'object' ||
                typeof state.baseline !== 'number' || !Number.isFinite(state.baseline) || state.baseline < 0 ||
                typeof state.resetAt !== 'number' || !Number.isFinite(state.resetAt) || state.resetAt <= 0 ||
                typeof state.updatedAt !== 'number' || !Number.isFinite(state.updatedAt) || state.updatedAt <= 0 || typeof state.reset !== 'boolean') {
                return json({ error: 'invalid-warrant-state' }, 400);
            }
            const key = `warrant:${token}`;
            let existing = null;
            try { const raw = await env.CCT_SYNC.get(key); if (raw) existing = JSON.parse(raw); } catch (_) { existing = null; }
            // Newer jail/reset epochs win. Within an epoch the first baseline
            // stays authoritative; running earnings are derived from synced records.
            let chosen;
            if (!existing) chosen = state;
            else if (state.reset === true && state.resetAt > existing.resetAt) chosen = state;
            else if (state.resetAt === existing.resetAt && state.baseline > existing.baseline) {
                chosen = { ...existing, baseline: state.baseline, updatedAt: Math.max(existing.updatedAt || 0, state.updatedAt) };
            } else chosen = existing;
            await env.CCT_SYNC.put(key, JSON.stringify(chosen));
            return json({ ok: true, state: chosen });
        }

        // GET /admin/stats?key=<ADMIN_KEY>
        // Manual-check-only endpoint (never called by the userscript) so you
        // can see how many tokens are active and how big their blobs are.
        // Full tokens are never returned, only an 8-char prefix, so this is
        // safe to check from anywhere without exposing anyone's sync token.
        if (url.pathname === '/admin/stats' && request.method === 'GET') {
            const key = url.searchParams.get('key');
            if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ error: 'unauthorized' }, 401);

            const list = await env.CCT_SYNC.list({ prefix: 'records:' });
            const stats = [];
            for (const item of list.keys) {
                const raw = await env.CCT_SYNC.get(item.name);
                let count = 0;
                let newest = 0;
                try {
                    const parsed = JSON.parse(raw || '[]');
                    count = parsed.length;
                    newest = parsed.reduce((max, r) => Math.max(max, Date.parse(r.ts) || 0), 0);
                } catch (_) {
                    // Leave count/newest at defaults; a corrupt blob shouldn't
                    // break the whole stats view.
                }
                stats.push({
                    tokenPrefix: item.name.replace('records:', '').slice(0, 8) + '…',
                    recordCount: count,
                    newestRecordAt: newest ? new Date(newest).toISOString() : null,
                });
            }
            return json({ ok: true, tokenCount: stats.length, tokens: stats });
        }

        return json({ error: 'not-found' }, 404);
    },
};