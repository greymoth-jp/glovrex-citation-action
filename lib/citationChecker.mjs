// Glovrex citation-check action -- citation extraction + resolution.
//
// Ported (not imported) from this org's own education-os repo,
// lib/triage/citationChecker.ts (dialysis #8 v1, 2026-07-10) -- read-only
// reference, copied here as new self-contained code so this action has zero
// npm dependencies and zero coupling to education-os's file tree (see
// REQUIREMENTS.md "HARD 制約"). The retry helper below is a fresh, tiny
// reimplementation of the same withRetry/RetryableError shape education-os's
// lib/resilience.ts uses (that file itself documents its own lineage as a
// self-written zero-dep pattern shared with p-retry/fetch-retry/undici
// RetryAgent, MIT-family prior art) -- not an import, so this package never
// depends on education-os being present.
//
// Deterministic once the network answer is in hand: extract a
// citation-shaped token (arXiv ID / DOI, including as part of a URL) --
// fetch the real record (arXiv abs API / DOI content-negotiation) --
// normalize + compare the claimed title against the resolved one --
// MATCH / MISMATCH (=possible fabrication) / UNRESOLVABLE (=unverifiable,
// never a fabricated false MATCH). A fetch failure, timeout, or missing
// claimed title always resolves UNRESOLVABLE, never MATCH.

// ── retry (HTTP-layer, exponential backoff + full jitter) ──────────────────
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(status);
}

export class RetryableError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'RetryableError';
    this.status = status;
  }
}

function defaultIsRetryable(err) {
  if (!(err instanceof RetryableError)) return false;
  return err.status === undefined || isRetryableStatus(err.status);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry(fn, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 400;
  const maxDelayMs = opts.maxDelayMs ?? 8000;
  const isRetryable = opts.isRetryable ?? defaultIsRetryable;
  const sleep = opts.sleep ?? defaultSleep;

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isRetryable(err)) throw err;
      const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await sleep(Math.round(Math.random() * ceiling));
    }
  }
  throw lastErr;
}

// ── extraction ───────────────────────────────────────────────────────────
// Best-effort claimed-title extraction from arbitrary prose is a genuinely
// hard NLP problem this deterministic pass does not attempt to solve in
// general. It covers the markdown/prose conventions actually seen in PR
// bodies and doc diffs, and degrades to "no claimed title" -- not a guess --
// for anything else; the caller then just skips the title-compare and
// reports the resolved title alone (verdict "unresolvable", never a guessed
// MATCH).
const ARXIV_ID_RE = /(\d{4}\.\d{4,5})(?:v\d+)?/g;
const ARXIV_PREFIXED_RE = /(?:arxiv[:\s]|arxiv\.org\/abs\/)(\d{4}\.\d{4,5})(?:v\d+)?/gi;
const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/g;

// Table-row convention: `**"Title"**<br>Authors<br>Venue<br>arXiv: 2406.15927`
const TABLE_TITLE_RE = /\*\*"([^"]{4,200})"\*\*/g;
// Bullet convention: `**Name**: Full Title (arXiv:2303.08896, ...)`
const BULLET_TITLE_RE = /\*\*[^*]{1,80}\*\*:\s*([^(\n]{4,200}?)\s*\(/g;

// Plain-prose fallback (no markdown convention matched): "Title Text
// (arXiv:2509.21999)". Deliberately NOT a single greedy/lazy regex over the
// whole lookback window -- a regex anchored only on a trailing "(" backtracks
// into an EARLIER citation's own text when two citations sit close together,
// capturing garbage mid-word fragments. Splitting on sentence terminators
// first and taking only the LAST fragment immediately before the citation
// sidesteps that: no backtracking across a prior citation's own parenthesis.
function genericFallbackTitle(before) {
  const parts = before.split(/(?<=[。！？.!?])/);
  let last = (parts[parts.length - 1] ?? '').trim();
  if (last.endsWith('(')) last = last.slice(0, -1).trim();
  if (/^[A-Z]/.test(last) && last.length >= 4 && last.length <= 200) return last;
  return undefined;
}

function nearestTitleBefore(text, idIndex) {
  const before = text.slice(Math.max(0, idIndex - 600), idIndex);
  let best;
  for (const re of [TABLE_TITLE_RE, BULLET_TITLE_RE]) {
    const g = new RegExp(re.source, re.flags);
    let m;
    while ((m = g.exec(before)) !== null) {
      if (!best || m.index > best.at) best = { title: m[1].trim(), at: m.index };
    }
  }
  if (best) return best.title; // a markdown-convention hit always wins over the generic fallback
  return genericFallbackTitle(before);
}

// citation shape: { kind: 'arxiv'|'doi', raw, id, claimedTitle? }
export function extractCitations(text) {
  const out = [];
  const seen = new Set();

  for (const m of text.matchAll(ARXIV_PREFIXED_RE)) {
    const id = m[1];
    const key = `arxiv:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'arxiv', raw: m[0], id, claimedTitle: nearestTitleBefore(text, m.index ?? 0) });
  }
  // Bare NNNN.NNNNN with no "arXiv" prefix nearby is too weak a signal on its
  // own (ordinary decimals/version numbers collide with this shape) -- only
  // taken when not already caught by the prefixed pattern, and only when the
  // word "arxiv" appears in the 30 chars immediately before it.
  for (const m of text.matchAll(ARXIV_ID_RE)) {
    const id = m[1];
    const key = `arxiv:${id}`;
    if (seen.has(key)) continue;
    const windowBefore = text.slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0);
    if (!/arxiv/i.test(windowBefore)) continue;
    seen.add(key);
    out.push({ kind: 'arxiv', raw: m[0], id, claimedTitle: nearestTitleBefore(text, m.index ?? 0) });
  }

  for (const m of text.matchAll(DOI_RE)) {
    const id = m[1].replace(/[).,]+$/, ''); // strip trailing prose punctuation the DOI regex over-captures
    const key = `doi:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'doi', raw: m[0], id, claimedTitle: nearestTitleBefore(text, m.index ?? 0) });
  }
  return out;
}

// ── title normalization + comparison ────────────────────────────────────
const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'for', 'in', 'on', 'and', 'or', 'with', 'to', 'via']);

function tokenize(title) {
  return new Set(
    title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
  );
}

// Containment coefficient (|A∩B| / min(|A|,|B|)) rather than Jaccard: a
// claimed title that is a truncated PREFIX of the real one (real titles often
// carry a colon-subtitle a paraphrase drops) still scores 1.0 -- the real
// discriminator here is "every claimed word is really there", not "the two
// sets are the same size".
export function titleSimilarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

export const MATCH_THRESHOLD = 0.5;

// ── cache ────────────────────────────────────────────────────────────────
export function memoryCitationCache() {
  const m = new Map();
  return {
    get: (id) => m.get(id),
    set: (id, v) => void m.set(id, v),
  };
}

// ── fetch (network -- retried, never fabricates a MATCH on failure) ────────
async function fetchArxivTitle(id, opts) {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`;
  return withRetry(async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
    let r;
    try {
      r = await doFetch(url, { signal: ctrl.signal });
    } catch (err) {
      throw new RetryableError(`arXiv API network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) {
      if (isRetryableStatus(r.status)) throw new RetryableError(`arXiv API ${r.status}`, r.status);
      throw new Error(`arXiv API ${r.status}`);
    }
    const xml = await r.text();
    const entry = xml.match(/<entry>([\s\S]*?)<\/entry>/);
    if (!entry) throw new Error(`arXiv has no record for id ${id}`); // not retryable -- a real "not found"
    const titleMatch = entry[1].match(/<title>([\s\S]*?)<\/title>/);
    if (!titleMatch) throw new Error(`arXiv entry for ${id} has no <title>`);
    return titleMatch[1].replace(/\s+/g, ' ').trim();
  });
}

async function fetchDoiTitle(doi, opts) {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `https://doi.org/${encodeURIComponent(doi)}`;
  return withRetry(async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
    let r;
    try {
      r = await doFetch(url, {
        headers: { accept: 'application/vnd.citationstyles.csl+json' },
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new RetryableError(`DOI resolver network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) {
      if (isRetryableStatus(r.status)) throw new RetryableError(`DOI resolver ${r.status}`, r.status);
      throw new Error(`DOI resolver ${r.status}`);
    }
    const d = await r.json();
    if (!d.title) throw new Error(`DOI record for ${doi} has no title`);
    return d.title.replace(/\s+/g, ' ').trim();
  });
}

// Resolve + compare ONE extracted citation. Cache-first. A fetch
// failure/timeout/no-record is UNRESOLVABLE -- this never degrades to a
// false MATCH just because the network is down.
export async function checkCitation(citation, opts = {}) {
  const cache = opts.cache ?? memoryCitationCache();
  let resolved = cache.get(citation.id);
  if (!resolved) {
    try {
      const title = citation.kind === 'arxiv' ? await fetchArxivTitle(citation.id, opts) : await fetchDoiTitle(citation.id, opts);
      resolved = { title };
    } catch (err) {
      resolved = { error: err instanceof Error ? err.message : String(err) };
    }
    cache.set(citation.id, resolved);
  }

  if ('error' in resolved) {
    return { citation, verdict: 'unresolvable', reason: `could not resolve ${citation.kind} ${citation.id}: ${resolved.error}` };
  }
  if (!citation.claimedTitle) {
    return {
      citation,
      verdict: 'unresolvable',
      resolvedTitle: resolved.title,
      reason: `${citation.kind} ${citation.id} resolves to "${resolved.title}" but no claimed title was extracted to compare it against`,
    };
  }
  const similarity = titleSimilarity(citation.claimedTitle, resolved.title);
  if (similarity >= MATCH_THRESHOLD) {
    return {
      citation,
      verdict: 'match',
      resolvedTitle: resolved.title,
      similarity,
      reason: `claimed title matches the real ${citation.kind} record (similarity ${similarity.toFixed(2)})`,
    };
  }
  return {
    citation,
    verdict: 'mismatch',
    resolvedTitle: resolved.title,
    similarity,
    reason: `${citation.kind} ${citation.id} claimed as "${citation.claimedTitle}" but its actual title is "${resolved.title}" (similarity ${similarity.toFixed(2)}, below ${MATCH_THRESHOLD})`,
  };
}

export async function checkCitations(citations, opts = {}) {
  const cache = opts.cache ?? memoryCitationCache();
  const out = [];
  for (const c of citations) out.push(await checkCitation(c, { ...opts, cache }));
  return out;
}
