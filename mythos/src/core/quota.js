// quota.js — free-tier quota tracking.
// CV from NOVA app/lib/quota.js.
// Decoupled from free-models.js and activity-log.js.
// Accepts spend.getStats() as parameter instead of reaching into activity-log.

const PROVIDER_QUOTAS = {
  // resetsTz is the provider's reset zone as asserted in this table (inherited
  // from NOVA). The code below FOLLOWS it consistently; whether a provider's
  // real reset boundary matches is a provider fact this checkout cannot measure
  // (issue #208, gate A) and would need their documentation or a live check.
  groq: { requestsPerDay: 1000, tokensPerDay: 100000, resetsTz: 'UTC', note: '1,000 req/day, 100,000 tokens/day on Llama 3.3 70B Versatile.' },
  mistral: { requestsPerDay: 86400, tokensPerDay: null, resetsTz: 'UTC', note: '~1 req/sec (Experiment mode).' },
  zcode: { requestsPerDay: null, tokensPerDay: null, resetsTz: null, note: 'Z.AI GLM coding plan. Quota not publicly documented.' },
  nim: { requestsPerDay: null, tokensPerDay: null, resetsTz: null, trial: true, note: 'TRIAL — ~1,000 signup credits, finite. 40 RPM.' },
  ollama: { unlimited: true, note: 'Local. Bounded by your hardware, no provider cap.' },
};

const PROVIDER_IDS = Object.keys(PROVIDER_QUOTAS);

// Issue #208 (2026-12-20): a day boundary only means something in a timezone.
// spend.js used to bucket byDay with the LOCAL day while this file advertised
// nextResetUTC() for resetsTz:'UTC' providers — two clocks. These helpers derive
// both the day key and the next reset instant from the provider's own IANA
// zone (PROVIDER_QUOTAS[id].resetsTz, UTC when unset); spend.js calls
// dayKeyForProvider(), so the bucket and the advertised reset cannot disagree.
function partsInTz(ms, tz) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const out = {};
  for (const part of fmt.formatToParts(new Date(ms))) out[part.type] = part.value;
  return out;
}

function tzOffsetMs(ms, tz) {
  const p = partsInTz(ms, tz);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function dayKeyInTz(ms, tz) {
  const p = partsInTz(ms, tz);
  return p.year + '-' + p.month + '-' + p.day;
}

// Local midnight of the next calendar day in `tz`, as an ISO instant. Two
// passes: a DST transition can move the offset between the first guess
// (local-midnight-as-UTC) and the real midnight.
function nextResetInTz(ms, tz) {
  const cur = partsInTz(ms, tz);
  const targetLocalAsUtc = Date.UTC(Number(cur.year), Number(cur.month) - 1, Number(cur.day) + 1, 0, 0, 0);
  let candidate = targetLocalAsUtc - tzOffsetMs(targetLocalAsUtc, tz);
  candidate = targetLocalAsUtc - tzOffsetMs(candidate, tz);
  return new Date(candidate).toISOString();
}

function dayKeyForProvider(providerId, ms) {
  const q = PROVIDER_QUOTAS[providerId];
  const ts = typeof ms === 'number' ? ms : Date.now();
  return dayKeyInTz(ts, (q && q.resetsTz) || 'UTC');
}


// A provider can carry BOTH a requests/day and a tokens/day cap (e.g. groq's
// llama-3.3-70b-versatile: 1,000 RPD but only 100,000 TPD — at ~2,700
// tokens/call the token cap binds around call #37, long before the request
// cap ever would). Report whichever cap is tighter for actual usage, not
// just whichever field happens to be checked first — otherwise quota-low
// tracks a cap that never fires before the provider raw-429s.
function capsFor(providerId) {
  const q = PROVIDER_QUOTAS[providerId];
  if (!q || q.unlimited) return [];
  const out = [];
  if (q.requestsPerDay) out.push({ unit: 'requests', cap: q.requestsPerDay });
  if (q.tokensPerDay) out.push({ unit: 'tokens', cap: q.tokensPerDay });
  return out;
}

function capFor(providerId) {
  const q = PROVIDER_QUOTAS[providerId];
  if (!q) return null;
  if (q.unlimited) return { unit: 'unlimited', cap: null };
  const caps = capsFor(providerId);
  return caps.length ? caps[0] : null;
}

function getQuotaStatus(providerId, stats) {
  stats = stats || {};
  const q = PROVIDER_QUOTAS[providerId];
  if (!q) return null;

  if (q.unlimited) {
    return { provider: providerId, unlimited: true, used: null, cap: null, unit: 'unlimited', remaining: null, remainingPercent: null, resetsAt: null, isEstimate: false, trial: false, note: q.note };
  }

  // Issue #208: daily usage comes only from spend's persisted per-provider day
  // bucket (stats.byProviderToday) — NEVER from the 200-entry rolling ring
  // buffer (stats.byProvider), which holds at most 200 calls and carries
  // previous days' calls until they are evicted. A missing bucket is zero
  // usage today, not a reason to guess from the buffer.
  const providerAgg = (stats.byProviderToday && stats.byProviderToday[providerId]) || { calls: 0, tokens: 0 };
  const caps = capsFor(providerId);

  // Compute usage against every cap this provider has, then surface the
  // tightest (lowest remainingPercent) — that's the one that will actually
  // 429 first, and the one quota-low needs to see. Ties keep the
  // first-declared cap (requests, by capsFor's push order).
  let tightest = null;
  for (let i = 0; i < caps.length; i += 1) {
    const c = caps[i];
    const used = c.unit === 'requests' ? providerAgg.calls : providerAgg.tokens;
    const remaining = Math.max(0, c.cap - used);
    const remainingPercent = Math.round((remaining / c.cap) * 100);
    if (!tightest || remainingPercent < tightest.remainingPercent) {
      tightest = { unit: c.unit, cap: c.cap, used, remaining, remainingPercent };
    }
  }

  return {
    provider: providerId, unlimited: false,
    used: tightest ? tightest.used : 0, cap: tightest ? tightest.cap : null,
    unit: tightest ? tightest.unit : 'unknown',
    remaining: tightest ? tightest.remaining : null,
    remainingPercent: tightest ? tightest.remainingPercent : null,
    resetsAt: q.resetsTz ? nextResetInTz(Date.now(), q.resetsTz) : null,
    isEstimate: true, trial: Boolean(q.trial), note: q.note,
  };
}

function getAllQuotas(stats) {
  return PROVIDER_IDS.map(function(id) { return getQuotaStatus(id, stats); });
}

module.exports = { PROVIDER_QUOTAS, PROVIDER_IDS, getQuotaStatus, getAllQuotas, dayKeyInTz, nextResetInTz, dayKeyForProvider };
