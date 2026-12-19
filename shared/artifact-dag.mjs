/**
 * MaiLuo artifact dependency DAG, content-addressed hashing, lineage, and staleness tracking.
 *
 * Isomorphic pure ESM (runs identically in Node.js and Vite browser renderer, zero dependencies).
 */

import { STAGE_ORDER, STAGE_REGISTRY } from './contracts.mjs';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}

/** Derived from STAGE_REGISTRY (single source of truth). */
export const ARTIFACT_DAG = Object.freeze(
  Object.fromEntries(
    STAGE_ORDER.map(key => [key, Object.freeze([...(STAGE_REGISTRY[key]?.dependsOn || [])])])
  )
);

const STAGE_RANK = new Map(STAGE_ORDER.map((k, i) => [k, i]));

function rankOf(stage) {
  return STAGE_RANK.has(stage) ? STAGE_RANK.get(stage) : Number.MAX_SAFE_INTEGER;
}

/* ---------------- Deterministic Canonical JSON + SHA-256 ---------------- */

function serializeCanonical(value, seen) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';

  const t = typeof value;
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (t === 'bigint') return JSON.stringify(value.toString());
  if (t !== 'object') return 'null';

  if (typeof value.toJSON === 'function') {
    return serializeCanonical(value.toJSON(), seen);
  }

  if (seen.has(value)) {
    throw new TypeError('Circular structure in artifact cannot be hashed');
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const items = value.map(item => {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          return 'null';
        }
        return serializeCanonical(item, seen);
      });
      return `[${items.join(',')}]`;
    }

    const keys = Object.keys(value)
      .filter(k => {
        const v = value[k];
        return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
      })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const pairs = keys.map(k => `${JSON.stringify(k)}:${serializeCanonical(value[k], seen)}`);
    return `{${pairs.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Deterministic canonical JSON string with lexicographically sorted object keys.
 */
export function canonicalJson(value) {
  return serializeCanonical(value, new Set());
}

/**
 * Content-addressed SHA-256 hex digest of any JSON-serializable artifact.
 */
export function hashArtifact(value) {
  return sha256Hex(canonicalJson(value));
}

/* ---------------- Lineage & Staleness ---------------- */

function normalizeHead(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.head && typeof raw.head === 'object' ? raw.head : raw;

  const revisionId = src.revisionId ?? raw.revisionId ?? null;
  const rawVer = src.version ?? raw.version;
  const version = typeof rawVer === 'number' && Number.isFinite(rawVer)
    ? rawVer
    : (rawVer != null && rawVer !== '' && Number.isFinite(Number(rawVer)) ? Number(rawVer) : null);

  let hash = src.hash ?? raw.hash ?? null;
  if (hash == null && raw.data != null) {
    hash = hashArtifact(raw.data);
  }

  if (revisionId == null && version == null && hash == null) return null;
  return { revisionId, version, hash };
}

/**
 * Capture the upstream dependency lineage snapshot for a newly generated stage artifact.
 */
export function createLineage(stage, upstreamHeads = {}, meta = {}) {
  if (!Object.hasOwn(ARTIFACT_DAG, stage)) {
    throw new Error(`Unknown stage: ${String(stage)}`);
  }
  const upstream = {};
  for (const upStage of ARTIFACT_DAG[stage]) {
    const head = normalizeHead(upstreamHeads?.[upStage]);
    if (head) upstream[upStage] = head;
  }
  return {
    upstream,
    codebaseCommit: meta?.codebaseCommit ?? null,
    schemaBaselineHash: meta?.schemaBaselineHash ?? null,
  };
}

function headsDiffer(recorded, current) {
  if (recorded.hash != null && current.hash != null) {
    return recorded.hash !== current.hash;
  }
  if ((recorded.hash == null) !== (current.hash == null)) {
    return true;
  }
  return recorded.version !== current.version || recorded.revisionId !== current.revisionId;
}

/**
 * Evaluate whether `stageRecord` is missing, fresh, or stale relative to `currentHeads`.
 */
export function computeStageStaleness(stage, stageRecord, currentHeads = {}) {
  if (!Object.hasOwn(ARTIFACT_DAG, stage)) {
    throw new Error(`Unknown stage: ${String(stage)}`);
  }

  const hasArtifact = !!(
    stageRecord &&
    typeof stageRecord === 'object' &&
    (stageRecord.data != null ||
      stageRecord.lineage != null ||
      stageRecord.hash != null ||
      stageRecord.revisionId != null)
  );

  if (!hasArtifact) {
    return { status: 'missing', reasons: [] };
  }

  const recordedUpstream = stageRecord.lineage?.upstream && typeof stageRecord.lineage.upstream === 'object'
    ? stageRecord.lineage.upstream
    : {};

  const reasons = [];
  for (const upStage of ARTIFACT_DAG[stage]) {
    const recorded = normalizeHead(recordedUpstream[upStage]);
    const current = normalizeHead(currentHeads?.[upStage]);

    if (!recorded && !current) continue;

    if (!recorded && current) {
      reasons.push({
        upstreamStage: upStage,
        fromVersion: null,
        toVersion: current.version,
        fromHash: null,
        toHash: current.hash,
      });
      continue;
    }

    if (recorded && !current) {
      reasons.push({
        upstreamStage: upStage,
        fromVersion: recorded.version,
        toVersion: null,
        fromHash: recorded.hash,
        toHash: null,
      });
      continue;
    }

    if (headsDiffer(recorded, current)) {
      reasons.push({
        upstreamStage: upStage,
        fromVersion: recorded.version,
        toVersion: current.version,
        fromHash: recorded.hash,
        toHash: current.hash,
      });
    }
  }

  return {
    status: reasons.length > 0 ? 'stale' : 'fresh',
    reasons,
  };
}

/* ---------------- Graph Traversals ---------------- */

function buildDependentsMap() {
  const map = new Map();
  for (const stage of Object.keys(ARTIFACT_DAG)) {
    map.set(stage, []);
  }
  for (const [stage, deps] of Object.entries(ARTIFACT_DAG)) {
    for (const dep of deps) {
      if (!map.has(dep)) map.set(dep, []);
      map.get(dep).push(stage);
    }
  }
  return map;
}

const DEPENDENTS_MAP = buildDependentsMap();

function topoSortSubset(nodes) {
  const subset = new Set(nodes);
  const inDegree = new Map();
  const adj = new Map();

  for (const n of subset) {
    inDegree.set(n, 0);
    adj.set(n, []);
  }

  for (const n of subset) {
    for (const dep of ARTIFACT_DAG[n] || []) {
      if (subset.has(dep)) {
        adj.get(dep).push(n);
        inDegree.set(n, inDegree.get(n) + 1);
      }
    }
  }

  const ready = [...subset].filter(n => inDegree.get(n) === 0).sort((a, b) => rankOf(a) - rankOf(b));
  const ordered = [];

  while (ready.length > 0) {
    const cur = ready.shift();
    ordered.push(cur);
    for (const next of adj.get(cur)) {
      const deg = inDegree.get(next) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        ready.sort((a, b) => rankOf(a) - rankOf(b));
      }
    }
  }

  return ordered;
}

/**
 * Transitive closure of all stages downstream of `stage`, in topological order.
 */
export function downstreamStagesOf(stage) {
  if (!Object.hasOwn(ARTIFACT_DAG, stage)) return [];
  const visited = new Set();
  const queue = [...(DEPENDENTS_MAP.get(stage) || [])];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const next of DEPENDENTS_MAP.get(cur) || []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return topoSortSubset(visited);
}

/**
 * Transitive closure of all stages upstream of `stage`, in topological order.
 */
export function upstreamStagesOf(stage) {
  if (!Object.hasOwn(ARTIFACT_DAG, stage)) return [];
  const visited = new Set();
  const queue = [...(ARTIFACT_DAG[stage] || [])];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const dep of ARTIFACT_DAG[cur] || []) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }
  return topoSortSubset(visited);
}
