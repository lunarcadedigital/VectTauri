/**
 * VectTauri - Built-in Similharity Shim
 *
 * Implements the subset of the Similharity plugin's HTTP contract that
 * VectTauri actually consumes (see plan §3), running entirely inside the
 * WebView. Vector data goes through SillyTavern's native /api/vector/* endpoints
 * (in TauriTavern these are answered by the Rust backend: redb storage +
 * on-device candle embeddings). Rich chunk metadata (importance, keywords,
 * conditions, ...) lives in the built-in store, keyed by collection + hash.
 *
 * The public surface is similharityFetch(path, init): a drop-in replacement for
 * the `fetch(getPluginUrl(path), init)` calls that every consumer already uses.
 * It returns a synthetic Response-like object so consumers need zero changes.
 */

import { getRequestHeaders } from '../../../../../script.js';
import { extension_settings } from '../../../../extensions.js';
import { log } from '../core/log.js';
import { applyKeywordBoosts, getOverfetchAmount } from '../core/keyword-boost.js';
import {
    storeSetJson,
    storeGetJson,
    storeDeleteJson,
    storeListKeys,
    storeDropNamespace,
    globalSetJson,
    globalGetJson,
    globalDeleteJson,
    globalListKeys,
} from './builtin-store.js';
import { isQdrantOnlyRoute, isQdrantRequest, listQdrantCollections, qdrantRoute } from './qdrant-rest.js';

export const BUILTIN_PLUGIN_VERSION = '1.0.0-builtin';

const CHUNK_NS_PREFIX = 'chunkmeta::';
const REGISTRY_NS = '__vecttauri_registry';

// Callers (Database Browser, export, delete) may hand the shim a collectionId in
// registry-key form ("builtin:vf_eventbase_...", "vectra:vf_..."). The shim's
// chunk namespaces and its own registry are ALWAYS keyed by the BARE collection ID
// (the exact form insert used). Strip any leading backend label so list/query/
// delete/purge/stats read the same namespace insert wrote — otherwise the prefixed
// ID looks in a namespace that has no data and every route reports 0 chunks.
const BACKEND_PREFIX_RE = /^(standard|vectra|qdrant|builtin):/i;

function bareCollectionId(collectionId) {
    return String(collectionId ?? '').replace(BACKEND_PREFIX_RE, '');
}

// ---------------------------------------------------------------------------
// Response helper — mimics the subset of `fetch` Response consumers rely on:
// ok / status / statusText / json() / text()
// ---------------------------------------------------------------------------

function shimResponse(status, body) {
    const text = body === undefined ? '' : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        json: async () => JSON.parse(text),
        text: async () => text,
    };
}

function ok(body) {
    return shimResponse(200, body ?? { success: true });
}

function fail(status, message) {
    return shimResponse(status, { success: false, error: message });
}

// ---------------------------------------------------------------------------
// Metadata store helpers
// ---------------------------------------------------------------------------

function chunkNamespace(collectionId) {
    return CHUNK_NS_PREFIX + bareCollectionId(collectionId);
}

/**
 * Reads the collection registry entry (model info, counts, timestamps).
 * The registry is GLOBAL (visible from every chat), so it always lives in
 * extension_settings via the global* store functions — TT's store.* is
 * per-chat and would hide collections created in other chats.
 */
async function getRegistryEntry(collectionId) {
    return (await globalGetJson(REGISTRY_NS, bareCollectionId(collectionId))) ?? null;
}

async function setRegistryEntry(collectionId, entry) {
    await globalSetJson(REGISTRY_NS, bareCollectionId(collectionId), entry);
}

async function updateRegistryOnInsert(collectionId, model, source) {
    const entry = (await getRegistryEntry(collectionId)) ?? {
        id: collectionId,
        createdAt: Date.now(),
    };
    entry.lastUsed = Date.now();
    entry.model = model || entry.model || null;
    entry.source = source || entry.source || 'transformers';
    await setRegistryEntry(collectionId, entry);
}

// ---------------------------------------------------------------------------
// Native /api/vector/* bridge (works in both ST and TauriTavern)
// ---------------------------------------------------------------------------

/**
 * Provider fields that the native /api/vector/* routes understand. The plugin
 * contract spreads extra fields (backend, source, model, provider URLs); only
 * these are meaningful to the TT backend — forward them verbatim so URL-based
 * sources (vllm/ollama/llamacpp/koboldcpp) satisfy its "apiUrl is required"
 * validation.
 */
const NATIVE_PROVIDER_FIELDS = [
    'source', 'model', 'apiUrl', 'keep', 'extrasUrl', 'extrasKey', 'api',
    'vertexai_auth_mode', 'vertexai_region', 'vertexai_express_project_id',
    'workers_ai_account_id', 'siliconflow_endpoint', 'embeddings', 'is_query',
];

function nativeBody(body) {
    const out = {};
    for (const field of NATIVE_PROVIDER_FIELDS) {
        if (body?.[field] !== undefined) out[field] = body[field];
    }
    return out;
}

async function nativeVector(endpoint, body) {
    const response = await fetch(`/api/vector/${endpoint}`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body ?? {}),
    });
    const raw = await response.text().catch(() => '');
    if (!response.ok) {
        const errBody = raw.slice(0, 200) || '(no body)';
        throw new Error(`/api/vector/${endpoint} failed: ${response.status} ${errBody}`);
    }
    // TT answers SUCCESSFUL insert/delete/purge with an EMPTY body
    // (Response(null) via empty_response()). Blindly calling .json() there
    // throws SyntaxError ("Unexpected end of input" on older Android WebViews),
    // which this shim then reported as a 500 — turning successful writes into
    // "insert failed after 3 retries" mid-vectorization.
    if (!raw.trim()) return {};
    try {
        return JSON.parse(raw);
    } catch (e) {
        log.warn(`[builtin] /api/vector/${endpoint} returned a non-JSON 200 body (${e.message}); treating as empty`);
        return {};
    }
}

// Sources embedded client-side by the extension itself (core/embeddings-openai.js).
// Their base URL is unknown to the native store, so the native store cannot
// (re-)embed their text; the vector persisted in the shim store is the only copy.
const CLIENT_SIDE_SOURCES = ['electronhub', 'custom'];

// ---------------------------------------------------------------------------
// Endpoint implementations
// ---------------------------------------------------------------------------

/**
 * POST /chunks/insert
 * Body: { backend, collectionId, items: [{hash, text, index, vector, metadata}] }
 * Vectors go to the native API; rich metadata goes to the built-in store.
 */
async function handleInsert(body) {
    const { items, source, model } = body ?? {};
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId || !Array.isArray(items)) {
        return fail(400, 'chunks/insert: collectionId and items[] are required');
    }

    try {
        // Client-side sources: a native insert would fail (see CLIENT_SIDE_SOURCES) —
        // the vector persisted below is the only copy, and handleQuery scores it
        // client-side with cosine.
        const skipNativeInsert = CLIENT_SIDE_SOURCES.includes(source);

        if (!skipNativeInsert) {
            await nativeVector('insert', {
                ...nativeBody(body),
                collectionId,
                items: items.map(it => ({ hash: it.hash, text: it.text || '', index: it.index ?? 0 })),
            });
        } else {
            log.verbose(`[builtin] insert: ${items.length} pre-embedded item(s) for ${collectionId} — native insert skipped (source=${source})`);
        }

        // Rich metadata: keep the vector here too, so builtin query can score
        // even when the native query path lacks the same model subfolder.
        const ns = chunkNamespace(collectionId);
        for (const it of items) {
            const existing = (await storeGetJson(ns, it.hash)) ?? {};
            await storeSetJson(ns, it.hash, {
                ...existing,
                hash: it.hash,
                text: it.text || '',
                index: it.index ?? 0,
                vector: Array.isArray(it.vector) ? it.vector : existing.vector,
                metadata: { ...(existing.metadata ?? {}), ...(it.metadata ?? {}) },
            });
        }

        await updateRegistryOnInsert(collectionId, model, source);
        return ok({ success: true, inserted: items.length });
    } catch (e) {
        log.error(`[builtin] insert failed for ${collectionId}: ${e.message}`);
        return fail(500, e.message);
    }
}

/**
 * POST /chunks/list
 * Body: { backend, collectionId, source, model, offset, limit, includeVectors }
 * Consumers accept {items|chunks|results: [...]}.
 */
async function handleList(body) {
    // Plugin parity: limit 0 / absent means "everything"; the response carries
    // offset/limit/hasMore so a paginating caller can tell when it is done.
    const { includeVectors = false } = body ?? {};
    const offset = Math.max(0, Number(body?.offset) || 0);
    const limit = Math.max(0, Number(body?.limit) || 0);
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId) return fail(400, 'chunks/list: collectionId is required');

    try {
        const ns = chunkNamespace(collectionId);
        const keys = await storeListKeys(ns);
        const sorted = keys.slice().sort();
        const page = limit > 0 ? sorted.slice(offset, offset + limit) : sorted.slice(offset);

        const items = [];
        for (const hash of page) {
            const rec = await storeGetJson(ns, hash);
            if (!rec) continue;
            items.push({
                hash: rec.hash ?? hash,
                text: rec.text ?? '',
                index: rec.index ?? 0,
                vector: includeVectors ? (rec.vector ?? null) : undefined,
                metadata: rec.metadata ?? {},
            });
        }
        return ok({
            success: true,
            total: sorted.length,
            offset,
            limit,
            hasMore: limit > 0 && offset + limit < sorted.length,
            items,
        });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * Cosine similarity for dense vectors (client-side scoring for builtin mode).
 */
function cosine(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if (na === 0 || nb === 0) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * POST /chunks/query
 * Body: { backend, collectionId, topK, threshold, source, model, queryVector?, searchText? }
 * Returns { success, results: [{hash, score, text, metadata}] }.
 *
 * Strategy (hybrid, client-side):
 *  1. Dense scoring — cosine against stored vectors (queryVector) or via the
 *     native on-device embedding query (searchText).
 *  2. Keyword boost — the same additive keyword-boost math used by bridge mode
 *     (core/keyword-boost.js): chunk keywords matched against the query text
 *     lift their score, with diminishing returns and a per-keyword cap.
 *  3. Merge + rank — boosted scores re-sorted before the topK cut.
 */
async function handleQuery(body) {
    const { topK = 10, threshold = 0, queryVector, searchText, source, model } = body ?? {};
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId) return fail(400, 'chunks/query: collectionId is required');

    try {
        const ns = chunkNamespace(collectionId);
        const keys = await storeListKeys(ns);
        const records = [];
        for (const hash of keys) {
            const rec = await storeGetJson(ns, hash);
            if (rec) records.push(rec);
        }

        let results = [];
        // True when at least one hit got a rank-derived score instead of a real cosine.
        // TauriTavern's /api/vector/query computes cosine internally but returns only
        // hashes + metadata, so today every native-path score is synthetic: the ORDER
        // and the threshold cut are real, the score magnitudes are not.
        let usedSyntheticScores = false;

        if (Array.isArray(queryVector) && queryVector.length > 0) {
            // Fully client-side dense scoring.
            for (const rec of records) {
                const score = cosine(queryVector, rec.vector);
                if (score >= threshold) {
                    results.push({
                        hash: rec.hash ?? null,
                        score,
                        text: rec.text ?? '',
                        metadata: rec.metadata ?? {},
                    });
                }
            }
            results.sort((a, b) => b.score - a.score);
        } else if (searchText) {
            // Native query embeds searchText on-device/server-side and returns hashes/scores.
            // Overfetch so keyword-boosted items below the cut can resurface.
            const overfetch = getOverfetchAmount(topK);
            const native = await nativeVector('query', {
                ...nativeBody(body),
                collectionId,
                searchText,
                topK: overfetch,
                threshold,
            });
            // TauriTavern's native query answers { hashes: [i64, ...], metadata: [...] }:
            // the hashes are NUMBERS and there is no score field. The old code assumed
            // strings or objects and read `.hash` off a number (undefined), so every
            // hit was dropped and retrieval always looked like "no events matched".
            const nativeHashes = Array.isArray(native)
                ? native
                : (native?.hashes ?? native?.results ?? []);
            const nativeMeta = Array.isArray(native?.metadata) ? native.metadata : [];
            const nativeScores = Array.isArray(native?.scores) ? native.scores : null;
            // Store keys are strings while native hashes are numbers — normalize both
            // so the lookup cannot silently miss on a number-vs-string mismatch.
            const byHash = new Map(records.map(r => [String(r.hash), r]));
            nativeHashes.forEach((raw, i) => {
                const isObject = raw !== null && typeof raw === 'object';
                const rawHash = isObject ? (raw.hash ?? raw.id ?? nativeMeta[i]?.hash) : raw;
                if (rawHash === undefined || rawHash === null) return;
                const rec = byHash.get(String(rawHash));
                if (!rec) return;
                // Native results are already threshold-filtered and ordered by
                // similarity (desc). /api/vector/query does not expose scores, so
                // synthesize a monotonic ramp that preserves that ordering.
                // If a future TauriTavern returns real scores (`scores: [...]` parallel to
                // `hashes`, or `score` on each hit) they are used as-is — see
                // nativeScoresAvailable below.
                const explicitScore = isObject && typeof raw.score === 'number'
                    ? raw.score
                    : (typeof nativeScores?.[i] === 'number' ? nativeScores[i] : null);
                if (explicitScore === null) usedSyntheticScores = true;
                const score = explicitScore !== null
                    ? explicitScore
                    : 1 - (i / Math.max(nativeHashes.length, 1)) * 0.5;
                results.push({
                    hash: rec.hash ?? rawHash,
                    score,
                    text: rec.text ?? '',
                    metadata: rec.metadata ?? {},
                });
            });
        } else {
            return fail(400, 'chunks/query: queryVector or searchText is required');
        }

        // Hybrid stage: keyword boost against the query text, then topK cut.
        const queryText = searchText || body?.query || '';
        if (queryText && results.length > 0) {
            try {
                results = applyKeywordBoosts(results, queryText, topK);
            } catch (boostErr) {
                // Boost is an enhancement — a failure must not break retrieval.
                log.warn(`[builtin] keyword boost skipped: ${boostErr.message}`);
            }
        }

        results = results.slice(0, topK);
        return ok({ success: true, count: results.length, scoresSynthetic: usedSyntheticScores, results });
    } catch (e) {
        log.error(`[builtin] query failed for ${collectionId}: ${e.message}`);
        return fail(500, e.message);
    }
}

/**
 * POST /chunks/delete — native delete + drop stored metadata per hash.
 */
async function handleDelete(body) {
    const { hashes, source, model } = body ?? {};
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId || !Array.isArray(hashes)) {
        return fail(400, 'chunks/delete: collectionId and hashes[] are required');
    }
    try {
        await nativeVector('delete', { collectionId, source: source || 'transformers', model, hashes });
        const ns = chunkNamespace(collectionId);
        for (const hash of hashes) {
            await storeDeleteJson(ns, hash);
        }
        return ok({ success: true, deleted: hashes.length });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * POST /chunks/purge — native purge + drop the whole metadata namespace.
 */
async function handlePurge(body) {
    const { source, model } = body ?? {};
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId) return fail(400, 'chunks/purge: collectionId is required');
    // Always drop the local metadata + registry, even when the native vector purge
    // fails. Previously a native failure aborted before the metadata was removed,
    // so a half-deleted collection stayed in the Database Browser forever and every
    // retry failed the same way ("Vectors: purge failed"). Report the native error
    // as a warning instead of hiding it.
    let nativeError = null;
    try {
        await nativeVector('purge', { collectionId, source: source || 'transformers', model });
    } catch (e) {
        nativeError = e?.message || String(e);
    }
    try {
        await storeDropNamespace(chunkNamespace(collectionId));
        await globalDeleteJson(REGISTRY_NS, collectionId);
    } catch (e) {
        return fail(500, `local purge failed: ${e?.message || e}`);
    }
    if (nativeError) {
        return ok({ success: true, warning: `native vector purge failed: ${nativeError}` });
    }
    return ok({ success: true });
}

/**
 * POST /purge-all — wipes every builtin namespace and the native vectors.
 */
async function handlePurgeAll() {
    try {
        await nativeVector('purge-all', {});
        const regKeys = await globalListKeys(REGISTRY_NS);
        for (const collectionId of regKeys) {
            await storeDropNamespace(chunkNamespace(collectionId));
        }
        for (const id of regKeys) {
            await globalDeleteJson(REGISTRY_NS, id);
        }
        return ok({ success: true });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * POST /chunks/stats — aggregates from the metadata store.
 * Consumers read `data.stats`.
 */
async function handleStats(body) {
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId) return fail(400, 'chunks/stats: collectionId is required');
    try {
        const ns = chunkNamespace(collectionId);
        const keys = await storeListKeys(ns);
        let totalChars = 0;
        let dimensions = 0;
        const messages = new Set();
        for (const hash of keys) {
            const rec = await storeGetJson(ns, hash);
            if (!rec) continue;
            totalChars += (rec.text || '').length;
            if (!dimensions && Array.isArray(rec.vector)) dimensions = rec.vector.length;
            const origin = rec.metadata?.originalMessageHash;
            if (origin !== undefined && origin !== null) messages.add(String(origin));
        }
        const reg = await getRegistryEntry(collectionId);
        const source = reg?.source ?? 'transformers';
        return ok({
            success: true,
            backend: 'vectra',
            collectionId,
            stats: {
                collectionId,
                chunkCount: keys.length,
                // Plugin-shaped fields. totalTokens is the same rough chars/4 estimate
                // the plugin uses. embeddingDimensions is only known when the vector
                // is kept here (client-side sources); native vectors are not readable.
                totalCharacters: totalChars,
                totalTokens: Math.ceil(totalChars / 4),
                avgChunkSize: keys.length ? Math.round(totalChars / keys.length) : 0,
                embeddingDimensions: dimensions,
                messageCount: messages.size,
                sources: keys.length ? { [source]: keys.length } : {},
                storageSize: 0,
                backend: 'vectra',
                // Legacy builtin fields — kept for existing consumers.
                totalSize: totalChars,
                model: reg?.model ?? null,
                source,
                exists: keys.length > 0,
            },
        });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * POST /chunks/collection-metadata
 * Consumers read fields like totalChunks / models.
 */
async function handleCollectionMetadata(body) {
    const collectionId = bareCollectionId(body?.collectionId);
    if (!collectionId) return fail(400, 'collection-metadata: collectionId is required');
    try {
        const keys = await storeListKeys(chunkNamespace(collectionId));
        const reg = await getRegistryEntry(collectionId);
        return ok({
            success: true,
            exists: keys.length > 0,
            info: {
                id: collectionId,
                exists: keys.length > 0,
                totalChunks: keys.length,
                models: reg?.model ? [{ name: reg.model, size: null }] : [],
            },
        });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * GET /collections — unified collection list from the registry.
 * Consumers read {success, collections:[{id, source, backend, chunkCount, modelCount}]}.
 */
async function handleCollections() {
    try {
        const ids = await globalListKeys(REGISTRY_NS);
        const collections = [];
        for (const id of ids) {
            const reg = await getRegistryEntry(id);
            const chunkCount = (await storeListKeys(chunkNamespace(id))).length;
            collections.push({
                id,
                source: reg?.source ?? 'transformers',
                backend: 'builtin',
                chunkCount,
                modelCount: reg?.model ? 1 : 0,
            });
        }

        // With Qdrant in use, its collections are listed too. `qdrantScanned` tells
        // discovery whether a Qdrant entry missing from this list is really gone.
        let qdrantScanned = false;
        if (extension_settings?.vecttauri?.vector_backend === 'qdrant') {
            try {
                collections.push(...await listQdrantCollections());
                qdrantScanned = true;
            } catch (e) {
                log.warn(`[builtin] Qdrant collections not listed: ${e.message}`);
            }
        }
        return ok({ success: true, count: collections.length, collections, qdrantScanned });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * POST /chunks/ensure-eventbase-indexes — no-op in builtin mode
 * (the metadata store needs no manual index creation).
 */
async function handleEnsureIndexes() {
    return ok({ success: true });
}

/**
 * POST /get-embedding
 * Builtin mode has no standalone embedding route; consumers that can pass a
 * pre-computed queryVector should do so. Return a clear error otherwise.
 */
async function handleGetEmbedding() {
    return fail(501, 'get-embedding is not available in builtin mode; pass queryVector instead');
}

// ---------------------------------------------------------------------------
// Per-chunk routes: GET /chunks/:hash, PATCH /chunks/:hash/text, PATCH /chunks/:hash/metadata
// ---------------------------------------------------------------------------

// Hashes are integers (possibly negative); matching only those keeps the fixed
// routes (/chunks/insert, /chunks/list, ...) from ever being read as a hash.
const CHUNK_ROUTE_RE = /^\/api\/plugins\/similharity\/chunks\/(-?\d+)(\/text|\/metadata)?(?:\?(.*))?$/;

// A text edit changes the hash (it is the hash OF the text). Callers such as the
// chunk visualizer save text and then metadata in one pass using the OLD hash, so
// remember old -> new for a short while and resolve it, instead of 404-ing the
// metadata write that follows a successful text write.
const HASH_ALIAS_TTL_MS = 60_000;
const _hashAliases = new Map();

function _aliasKey(collectionId, hash) {
    return `${collectionId}::${hash}`;
}

/** Finds a stored chunk by hash, following a recent text-edit alias. */
async function loadChunk(collectionId, hash) {
    const ns = chunkNamespace(collectionId);
    const direct = await storeGetJson(ns, String(hash));
    if (direct) return { rec: direct, hash: String(hash) };

    const alias = _hashAliases.get(_aliasKey(collectionId, hash));
    if (alias && Date.now() - alias.ts <= HASH_ALIAS_TTL_MS) {
        const moved = await storeGetJson(ns, String(alias.newHash));
        if (moved) return { rec: moved, hash: String(alias.newHash) };
    }
    return null;
}

/** GET /chunks/:hash?collectionId=… → { success, chunk } */
async function handleGetChunk(hash, query) {
    const collectionId = bareCollectionId(new URLSearchParams(query || '').get('collectionId'));
    if (!collectionId) return fail(400, 'chunks/:hash: collectionId is required');
    try {
        const found = await loadChunk(collectionId, hash);
        if (!found) return fail(404, 'Chunk not found');
        const { rec } = found;
        return ok({
            success: true,
            chunk: {
                hash: rec.hash ?? found.hash,
                text: rec.text ?? '',
                index: rec.index ?? 0,
                metadata: rec.metadata ?? {},
            },
        });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * PATCH /chunks/:hash/metadata — shallow-merge metadata, no re-embedding.
 * `hash` and `text` belong to the chunk itself and are never overwritten.
 */
async function handlePatchMetadata(hash, body) {
    const collectionId = bareCollectionId(body?.collectionId);
    const patch = body?.metadata;
    if (!collectionId || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return fail(400, 'chunks/:hash/metadata: collectionId and metadata{} are required');
    }
    try {
        const found = await loadChunk(collectionId, hash);
        if (!found) return fail(404, 'Chunk not found');
        const incoming = { ...patch };
        delete incoming.hash;
        delete incoming.text;
        const merged = { ...(found.rec.metadata ?? {}), ...incoming };
        await storeSetJson(chunkNamespace(collectionId), found.hash, { ...found.rec, metadata: merged });
        return ok({ success: true, backend: 'vectra', hash: found.hash, metadata: merged });
    } catch (e) {
        return fail(500, e.message);
    }
}

/**
 * PATCH /chunks/:hash/text — replace the text and re-embed.
 * The new hash is the hash of the new text (clients must follow `newHash`).
 * The new point is written BEFORE the old one is removed, so a failure midway
 * leaves a duplicate rather than losing the chunk.
 */
async function handlePatchText(hash, body) {
    const collectionId = bareCollectionId(body?.collectionId);
    const text = typeof body?.text === 'string' ? body.text : '';
    if (!collectionId || !text.trim()) {
        return fail(400, 'chunks/:hash/text: collectionId and non-empty text are required');
    }
    if (CLIENT_SIDE_SOURCES.includes(body?.source)) {
        // The native store cannot embed these sources, and this route has no way to
        // receive a vector. Fail clearly instead of writing a chunk with no vector.
        return fail(501, `chunks/:hash/text: re-embedding is not supported for source "${body.source}" in builtin mode — delete and re-insert the chunk instead`);
    }
    try {
        const found = await loadChunk(collectionId, hash);
        if (!found) return fail(404, 'Chunk not found');
        const { rec } = found;
        const oldHash = rec.hash ?? found.hash;
        // Loaded lazily: the host's own hash must match what the extension computes for
        // new chunks, and a static import would pull SillyTavern's utils into every
        // module that merely loads this shim.
        const { getStringHash } = await import('../../../../utils.js');
        const newHash = getStringHash(text);
        if (String(newHash) === String(oldHash)) {
            return ok({ success: true, backend: 'vectra', oldHash, newHash, text });
        }

        const ns = chunkNamespace(collectionId);
        const index = rec.index ?? 0;
        await nativeVector('insert', {
            ...nativeBody(body),
            collectionId,
            items: [{ hash: newHash, text, index }],
        });
        // The stored vector (if any) belonged to the old text — drop it.
        await storeSetJson(ns, newHash, { hash: newHash, text, index, metadata: rec.metadata ?? {} });
        await nativeVector('delete', {
            collectionId,
            source: body?.source || 'transformers',
            model: body?.model,
            hashes: [oldHash],
        });
        await storeDeleteJson(ns, found.hash);

        _hashAliases.set(_aliasKey(collectionId, hash), { newHash, ts: Date.now() });
        return ok({ success: true, backend: 'vectra', oldHash, newHash, text });
    } catch (e) {
        log.error(`[builtin] chunk text update failed for ${collectionId}: ${e.message}`);
        return fail(500, e.message);
    }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const POST_ROUTES = [
    { match: p => p === '/api/plugins/similharity/chunks/insert', handler: handleInsert },
    { match: p => p === '/api/plugins/similharity/chunks/list', handler: handleList },
    { match: p => p === '/api/plugins/similharity/chunks/query', handler: handleQuery },
    { match: p => p === '/api/plugins/similharity/chunks/delete', handler: handleDelete },
    { match: p => p === '/api/plugins/similharity/chunks/purge', handler: handlePurge },
    { match: p => p === '/api/plugins/similharity/chunks/stats', handler: handleStats },
    { match: p => p === '/api/plugins/similharity/chunks/collection-metadata', handler: handleCollectionMetadata },
    { match: p => p === '/api/plugins/similharity/chunks/ensure-eventbase-indexes', handler: handleEnsureIndexes },
    { match: p => p === '/api/plugins/similharity/purge-all', handler: handlePurgeAll },
    { match: p => p === '/api/plugins/similharity/get-embedding', handler: handleGetEmbedding },
];

/**
 * True when the request targets a Similharity path this shim can serve.
 * @param {string} path
 * @returns {boolean}
 */
export function isBuiltinRoute(path) {
    if (typeof path !== 'string') return false;
    if (path === '/api/plugins/similharity/health') return true;
    if (path === '/api/plugins/similharity/collections') return true;
    if (CHUNK_ROUTE_RE.test(path)) return true;
    if (path.startsWith('/api/plugins/similharity/') && isQdrantOnlyRoute(path)) return true;
    return POST_ROUTES.some(r => r.match(path));
}

/**
 * Handles a request inside the builtin shim.
 * @param {string} path - e.g. '/api/plugins/similharity/chunks/query'
 * @param {RequestInit|undefined} init - original fetch init (body is parsed)
 * @returns {Promise<object>} Synthetic Response-like object
 */
export async function builtinFetch(path, init) {
    // Health: always green in builtin mode.
    if (path === '/api/plugins/similharity/health') {
        return ok({
            status: 'ok',
            plugin: 'similharity-builtin',
            version: BUILTIN_PLUGIN_VERSION,
            features: ['builtin-metadata', 'native-vector', 'collection-browser', 'chunk-edit'],
        });
    }

    if (path === '/api/plugins/similharity/collections') {
        return handleCollections();
    }

    let parsed = {};
    if (init?.body) {
        try {
            parsed = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
        } catch {
            return fail(400, 'invalid JSON body');
        }
    }
    if (isQdrantRequest(path, parsed)) {
        const { status, body: result } = await qdrantRoute(path, String(init?.method || 'GET').toUpperCase(), parsed);
        return shimResponse(status, result);
    }

    const chunkRoute = CHUNK_ROUTE_RE.exec(path);
    if (chunkRoute) {
        const [, hash, suffix, query] = chunkRoute;
        const method = String(init?.method || 'GET').toUpperCase();
        if (!suffix && method === 'GET') return handleGetChunk(hash, query);

        if (suffix === '/metadata' && method === 'PATCH') return handlePatchMetadata(hash, parsed);
        if (suffix === '/text' && method === 'PATCH') return handlePatchText(hash, parsed);
        return fail(405, `builtin shim: ${method} not supported for ${path}`);
    }

    for (const route of POST_ROUTES) {
        if (route.match(path)) {
            return route.handler(parsed);
        }
    }

    return fail(404, `builtin shim: no route for ${path}`);
}
