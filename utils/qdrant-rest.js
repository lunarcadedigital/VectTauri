/**
 * VectTauri - Qdrant over its REST API
 *
 * The Qdrant half of the built-in Similharity shim: it answers the plugin routes
 * backends/qdrant.js calls, by talking to the user's Qdrant server directly.
 *
 * The point layout follows the Similharity plugin (KritBlade, MIT): the point ID
 * is the chunk hash, the chunk and its metadata are the payload, collections
 * carry a `text_sparse` named vector for hybrid search, and multitenancy keeps
 * every logical collection in `vecttauri_main`, told apart by `content_type`.
 *
 * Qdrant cannot embed text, and TauriTavern's native store never hands vectors
 * back, so only sources VectTauri can call itself work: custom, electronhub,
 * ollama and vllm.
 */

import { extension_settings } from '../../../../extensions.js';
import { createOpenAiCompatibleEmbeddings } from '../core/embeddings-openai.js';
import { userFetch } from './user-fetch.js';

const PREFIX = '/api/plugins/similharity';
const SHARED_COLLECTION = 'vecttauri_main';
const TENANT = 'content_type';
const SENTINEL_ID = '00000000-0000-0000-0000-0000feedf00d';
const SENTINEL_TYPE = '_vecttauri_meta';
const OWN_PREFIX = 'vf_';
const EMBED_BATCH = 32;
const TIMEOUT_MS = 60_000;

const KEYWORD_INDEXES = [
    TENANT, 'type', 'sourceId', 'embeddingSource', 'embeddingModel', 'characterName', 'chatId',
    'keywords', 'characters', 'locations', 'factions', 'concepts', 'items', 'event_type',
];
const INTEGER_INDEXES = ['hash', 'timestamp', 'importance', 'source_window_end', 'timeline_sort_key'];
const ANY_FILTERS = {
    characters_any: 'characters',
    locations_any: 'locations',
    factions_any: 'factions',
    concepts_any: 'concepts',
    items_any: 'items',
    event_type_any: 'event_type',
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const settings = () => extension_settings?.vecttauri ?? {};

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

function connection(config) {
    const s = settings();
    const cloud = config ? Boolean(config.url) : Boolean(s.qdrant_use_cloud);
    if (cloud) {
        const url = String(config?.url ?? s.qdrant_url ?? '').trim().replace(/\/+$/, '');
        if (!url) throw new HttpError(400, 'Qdrant Cloud URL is not set');
        return { url, apiKey: String(config?.apiKey || s.qdrant_api_key || '').trim() };
    }
    const host = String(config?.host || s.qdrant_host || '127.0.0.1').trim().replace(/\/+$/, '');
    const port = config?.port || s.qdrant_port || 6333;
    const url = /^https?:\/\//i.test(host) ? host : `http://${host}:${port}`;
    return { url, apiKey: '' };
}

async function qdrant(method, path, body, { config, missingOk = false } = {}) {
    const { url, apiKey } = connection(config);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['api-key'] = apiKey;

    let response;
    try {
        response = await userFetch(`${url}${path}`, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (e) {
        throw new HttpError(502, `No answer from Qdrant at ${url}: ${e?.message || e}`);
    }
    const text = await response.text().catch(() => '');
    if (response.status === 404 && missingOk) return null;
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* reported below */ }
    if (!response.ok) {
        const message = data?.status?.error || data?.message || text.slice(0, 300) || response.statusText;
        throw new HttpError(response.status, `Qdrant ${method} ${path} failed: ${response.status} ${message}`);
    }
    if (text && !data) throw new HttpError(502, `${url} did not answer like a Qdrant server`);
    return data;
}

// ---------------------------------------------------------------------------
// Collections, tenants, filters
// ---------------------------------------------------------------------------

const collectionPath = (name) => `/collections/${encodeURIComponent(name)}`;

const collectionInfo = async (name) => (await qdrant('GET', collectionPath(name), null, { missingOk: true }))?.result ?? null;

const stripPrefix = (id) => String(id ?? '').replace(/^(standard|vectra|qdrant|builtin):/i, '');

/** The Qdrant collection a request is about, and the tenant inside the shared one. */
function target(body) {
    const id = stripPrefix(body.collectionId);
    if (!id) throw new HttpError(400, 'collectionId is required');
    if (!settings().qdrant_multitenancy && id !== SHARED_COLLECTION) return { id, name: id, tenant: null };

    const tenant = body.filter?.must?.find(c => c.key === TENANT)?.match?.value
        ?? body.filters?.[TENANT]
        ?? body.filters?.sourceId
        ?? (id === SHARED_COLLECTION ? null : id);
    return { id, name: SHARED_COLLECTION, tenant };
}

/** A Qdrant filter for one collection (or tenant) that leaves the sentinel out. */
function buildFilter(tenant, filters = {}, extraMust = []) {
    const must = [...extraMust];
    if (tenant) must.push({ key: TENANT, match: { value: tenant } });
    for (const key of ['characterName', 'chatId', 'embeddingSource']) {
        if (filters[key]) must.push({ key, match: { value: filters[key] } });
    }
    for (const key of ['minImportance', 'importance_gte']) {
        if (typeof filters[key] === 'number') must.push({ key: 'importance', range: { gte: filters[key] } });
    }
    if (typeof filters.timestampAfter === 'number') must.push({ key: 'timestamp', range: { gte: filters.timestampAfter } });

    const filter = { must_not: [{ key: 'type', match: { value: SENTINEL_TYPE } }] };
    if (must.length) filter.must = must;
    const should = Object.entries(ANY_FILTERS)
        .filter(([name]) => Array.isArray(filters[name]) && filters[name].length)
        .map(([name, key]) => ({ key, match: { any: filters[name] } }));
    if (should.length) filter.should = should;
    return filter;
}

async function ensureCollection(name, size) {
    const info = await collectionInfo(name);
    if (info) {
        const stored = info.config?.params?.vectors?.size;
        if (stored && stored !== size) {
            throw new HttpError(400, `Vector dimension error: expected dim: ${stored}, got ${size}`);
        }
        return Boolean(info.config?.params?.sparse_vectors?.text_sparse);
    }
    try {
        await qdrant('PUT', collectionPath(name), {
            vectors: { size, distance: 'Cosine' },
            sparse_vectors: { text_sparse: { modifier: 'idf' } },
        });
    } catch (e) {
        if (e.status !== 409) throw e;
    }
    const indexes = [
        ...KEYWORD_INDEXES.map(f => [f, 'keyword']),
        ...INTEGER_INDEXES.map(f => [f, 'integer']),
        ['should_persist', 'bool'],
    ];
    for (const [field_name, field_schema] of indexes) {
        await qdrant('PUT', `${collectionPath(name)}/index?wait=true`, { field_name, field_schema });
    }
    return true;
}

/** Every point matching the filter; none when the collection does not exist. */
async function scroll(name, filter, { withVector = false } = {}) {
    const points = [];
    let offset;
    do {
        const data = await qdrant('POST', `${collectionPath(name)}/points/scroll`, {
            filter, limit: 256, with_payload: true, with_vector: withVector, offset,
        }, { missingOk: true });
        points.push(...(data?.result?.points ?? []));
        offset = data?.result?.next_page_offset;
    } while (offset !== null && offset !== undefined);
    return points;
}

const denseVector = (vector) => (Array.isArray(vector) ? vector : vector?.['']);

/** Whole non-negative hashes are the point ID; anything else becomes a UUID made from it. */
function pointId(hash) {
    const n = Number(hash);
    if (Number.isSafeInteger(n) && n >= 0) return n;
    const hex = Array.from(String(hash), c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').slice(-32).padStart(32, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const hashClause = (hash) => ({ has_id: [pointId(hash)] });

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

async function embed(texts, body) {
    const source = body.source || settings().embedding_provider || 'transformers';
    if (source === 'custom' || source === 'electronhub') {
        const map = await createOpenAiCompatibleEmbeddings(texts, { ...settings(), embedding_provider: source });
        return texts.map(t => map[t]);
    }
    if (source !== 'ollama' && source !== 'vllm') {
        throw new HttpError(400, `Qdrant cannot be used with the "${source}" embedding provider on TauriTavern. Choose Custom, Electron Hub, Ollama or vLLM, or switch the backend to Standard.`);
    }
    const base = String(body.apiUrl || settings()[`embedding_${source}_url`] || '').replace(/\/+$/, '').replace(/(\/v1)?(\/embeddings)?$/, '');
    const model = body.model || settings()[`embedding_${source}_model`];
    if (!base) throw new HttpError(400, `${source}: server URL is not set`);

    const vectors = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const input = texts.slice(i, i + EMBED_BATCH);
        const response = await userFetch(`${base}/v1/embeddings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, input }),
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new HttpError(response.status, `${source} embeddings failed: ${response.status} ${detail.slice(0, 300)}`);
        }
        const rows = (await response.json())?.data;
        if (!Array.isArray(rows) || rows.length !== input.length) {
            throw new HttpError(502, `${source} embeddings returned an unexpected body`);
        }
        vectors.push(...rows.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(r => r.embedding));
    }
    return vectors;
}

const queryVectorOf = async (body) => (body.queryVector?.length ? body.queryVector : (await embed([body.searchText], body))[0]);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function init(body) {
    await qdrant('GET', '/collections', null, { config: body });
    return { success: true, message: 'Qdrant initialized' };
}

async function health() {
    try {
        await qdrant('GET', '/collections');
        return { healthy: true };
    } catch (e) {
        return { healthy: false, error: e.message };
    }
}

async function insert(body) {
    const { items = [] } = body;
    if (!items.length) return { success: true, inserted: 0 };
    const { id, name, tenant } = target(body);

    const missing = items.filter(it => !Array.isArray(it.vector) || !it.vector.length);
    const embedded = missing.length ? await embed(missing.map(it => it.text || ''), body) : [];
    const vectorOf = new Map(missing.map((it, i) => [it, embedded[i]]));
    const vectors = items.map(it => vectorOf.get(it) ?? it.vector);

    const hasSparse = await ensureCollection(name, vectors[0].length);
    const logical = tenant ?? id;
    const [, type = 'chat', ...rest] = logical.startsWith(OWN_PREFIX) ? logical.split('_') : [];
    const points = items.map((it, i) => ({
        id: pointId(it.hash),
        vector: hasSparse && it.sparseVector ? { '': vectors[i], text_sparse: it.sparseVector } : vectors[i],
        payload: {
            ...it.metadata,
            text: it.text || '',
            hash: it.hash,
            type,
            sourceId: rest.join('_') || logical,
            embeddingSource: body.source || 'transformers',
            embeddingModel: body.model || '',
            timestamp: it.metadata?.timestamp || Date.now(),
            messageIndex: it.index ?? it.metadata?.messageIndex ?? null,
            ...(tenant ? { [TENANT]: tenant } : {}),
        },
    }));
    await qdrant('PUT', `${collectionPath(name)}/points?wait=true`, { points });

    if (body.cjkTokenizerMode && !(await sentinel(name))) {
        const zero = new Array(vectors[0].length).fill(0);
        await qdrant('PUT', `${collectionPath(name)}/points?wait=true`, {
            points: [{
                id: SENTINEL_ID,
                vector: hasSparse ? { '': zero } : zero,
                payload: { type: SENTINEL_TYPE, cjk_tokenizer_mode: body.cjkTokenizerMode, updated_at: Date.now() },
            }],
        });
    }
    return { success: true, inserted: items.length };
}

async function sentinel(name) {
    const data = await qdrant('POST', `${collectionPath(name)}/points`, { ids: [SENTINEL_ID], with_payload: true }, { missingOk: true });
    return data?.result?.[0]?.payload ?? null;
}

async function list(body) {
    const { name, tenant } = target(body);
    const offset = Math.max(0, Number(body.offset) || 0);
    const limit = Math.max(0, Number(body.limit) || 0);
    const points = await scroll(name, buildFilter(tenant), { withVector: Boolean(body.includeVectors) });
    const page = points.slice(offset, limit ? offset + limit : undefined);
    return {
        success: true,
        total: points.length,
        offset,
        limit,
        hasMore: limit > 0 && offset + limit < points.length,
        items: page.map(p => ({
            hash: p.payload.hash,
            text: p.payload.text,
            index: p.payload.messageIndex ?? 0,
            vector: body.includeVectors ? denseVector(p.vector) : undefined,
            metadata: p.payload,
        })),
    };
}

const asResults = (points) => points.map(p => ({ hash: p.payload.hash, text: p.payload.text, score: p.score, metadata: p.payload }));

async function query(body) {
    const { name, tenant } = target(body);
    if (!body.queryVector?.length && !body.searchText) throw new HttpError(400, 'queryVector or searchText is required');
    if (!(await collectionInfo(name))) return { success: true, count: 0, results: [] };

    const data = await qdrant('POST', `${collectionPath(name)}/points/search`, {
        vector: await queryVectorOf(body),
        limit: body.topK || 10,
        score_threshold: body.threshold || undefined,
        with_payload: true,
        filter: buildFilter(tenant, body.filters),
    });
    const results = asResults(data.result ?? []);
    return { success: true, count: results.length, results };
}

async function hybridQuery(body) {
    const { name, tenant } = target(body);
    if (!(await collectionInfo(name))) return { success: true, count: 0, results: [] };

    const topK = body.topK || 10;
    const limit = body.hybridOptions?.prefetchLimit || topK * 4;
    const fusion = body.hybridOptions?.fusionMethod === 'dbsf' ? 'dbsf' : 'rrf';
    const filter = buildFilter(tenant, body.filters);
    const data = await qdrant('POST', `${collectionPath(name)}/points/query`, {
        prefetch: [
            { query: await queryVectorOf(body), limit, filter },
            { query: body.sparseQueryVector, using: 'text_sparse', limit, filter },
        ],
        query: { fusion },
        limit: topK,
        with_payload: true,
    });
    const results = asResults(data.result?.points ?? []).map(r => ({ ...r, fusionMethod: fusion }));
    return { success: true, count: results.length, results };
}

async function remove(body) {
    const { name, tenant } = target(body);
    const ids = (body.hashes ?? []).map(pointId);
    if (ids.length) {
        const must = [{ has_id: ids }, ...(tenant ? [{ key: TENANT, match: { value: tenant } }] : [])];
        await qdrant('POST', `${collectionPath(name)}/points/delete?wait=true`, { filter: { must } }, { missingOk: true });
    }
    return { success: true, deleted: ids.length };
}

async function purge(body) {
    const { name, tenant } = target(body);
    if (name !== SHARED_COLLECTION) {
        await qdrant('DELETE', collectionPath(name), null, { missingOk: true });
    } else if (tenant) {
        // Only this tenant's points: the shared collection holds everyone else's too.
        await qdrant('POST', `${collectionPath(name)}/points/delete?wait=true`, {
            filter: { must: [{ key: TENANT, match: { value: tenant } }] },
        }, { missingOk: true });
    } else {
        throw new HttpError(400, 'Refusing to purge the shared collection without naming what to delete');
    }
    return { success: true };
}

async function stats(body) {
    const { id, name, tenant } = target(body);
    const info = await collectionInfo(name);
    const points = info ? await scroll(name, buildFilter(tenant)) : [];
    const totalCharacters = points.reduce((n, p) => n + (p.payload.text?.length || 0), 0);
    const sources = {};
    for (const p of points) {
        const source = p.payload.embeddingSource || 'unknown';
        sources[source] = (sources[source] || 0) + 1;
    }
    return {
        success: true,
        backend: 'qdrant',
        collectionId: id,
        stats: {
            collectionId: id,
            chunkCount: points.length,
            totalCharacters,
            totalSize: totalCharacters,
            totalTokens: Math.ceil(totalCharacters / 4),
            avgChunkSize: points.length ? Math.round(totalCharacters / points.length) : 0,
            embeddingDimensions: info?.config?.params?.vectors?.size ?? 0,
            messageCount: new Set(points.map(p => p.payload.originalMessageHash).filter(h => h !== undefined && h !== null)).size,
            sources,
            storageSize: 0,
            backend: 'qdrant',
            model: points[0]?.payload.embeddingModel ?? null,
            source: points[0]?.payload.embeddingSource ?? null,
            exists: points.length > 0,
        },
    };
}

async function collectionMetadata(body) {
    const { name } = target(body);
    return { success: true, payload: await sentinel(name) };
}

async function findPoint(body, hash, options) {
    const { name, tenant } = target(body);
    const points = await scroll(name, buildFilter(tenant, {}, [hashClause(hash)]), options);
    if (!points.length) throw new HttpError(404, 'Chunk not found');
    return { name, point: points[0] };
}

async function getChunk(body, hash) {
    const { point } = await findPoint(body, hash);
    const { payload } = point;
    return { success: true, chunk: { hash: payload.hash, text: payload.text, index: payload.messageIndex ?? 0, metadata: payload } };
}

async function patchMetadata(body, hash) {
    const { name, point } = await findPoint(body, hash);
    const patch = { ...body.metadata };
    delete patch.hash;
    delete patch.text;
    delete patch[TENANT];
    await qdrant('POST', `${collectionPath(name)}/points/payload?wait=true`, { payload: patch, points: [point.id] });
    return { success: true, backend: 'qdrant', hash: point.payload.hash, metadata: { ...point.payload, ...patch } };
}

async function patchText(body, hash) {
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) throw new HttpError(400, 'non-empty text is required');
    const { name, point } = await findPoint(body, hash);
    const { getStringHash } = await import('../../../../utils.js');
    const oldHash = point.payload.hash;
    const newHash = getStringHash(text);
    if (String(newHash) !== String(oldHash)) {
        const [vector] = await embed([text], body);
        const { encodeSparseVector } = await import('../core/sparse-vector-encoder.js');
        const hasSparse = await ensureCollection(name, vector.length);
        // New point first, so a failure midway leaves a duplicate instead of losing the chunk.
        await qdrant('PUT', `${collectionPath(name)}/points?wait=true`, {
            points: [{
                id: pointId(newHash),
                vector: hasSparse ? { '': vector, text_sparse: encodeSparseVector(text) } : vector,
                payload: { ...point.payload, text, hash: newHash },
            }],
        });
        await qdrant('POST', `${collectionPath(name)}/points/delete?wait=true`, { points: [point.id] });
    }
    return { success: true, backend: 'qdrant', oldHash, newHash, text };
}

async function sharedInfo() {
    const info = await collectionInfo(SHARED_COLLECTION);
    return {
        success: true,
        exists: Boolean(info),
        pointsCount: info?.points_count ?? 0,
        dimension: info?.config?.params?.vectors?.size ?? 0,
    };
}

async function purgeShared() {
    await qdrant('DELETE', collectionPath(SHARED_COLLECTION), null, { missingOk: true });
    return { success: true };
}

/**
 * VectTauri's own collections on the server, for the collection list. Other
 * collections on the same server are never listed, so nothing ever purges them.
 */
export async function listQdrantCollections() {
    const names = (await qdrant('GET', '/collections'))?.result?.collections?.map(c => c.name) ?? [];
    const found = [];
    for (const name of names.filter(n => n.startsWith(OWN_PREFIX))) {
        const info = await collectionInfo(name);
        const sample = (await qdrant('POST', `${collectionPath(name)}/points/scroll`, { filter: buildFilter(null), limit: 1, with_payload: true }))?.result?.points?.[0];
        const count = (await qdrant('POST', `${collectionPath(name)}/points/count`, { filter: buildFilter(null), exact: true }))?.result?.count;
        if (info) found.push({ id: name, source: sample?.payload.embeddingSource ?? 'transformers', backend: 'qdrant', chunkCount: count ?? 0, modelCount: sample?.payload.embeddingModel ? 1 : 0, model: sample?.payload.embeddingModel ?? '' });
    }
    if (names.includes(SHARED_COLLECTION)) {
        const tenants = new Map();
        for (const p of await scroll(SHARED_COLLECTION, buildFilter(null))) {
            const id = p.payload[TENANT];
            if (!id) continue;
            const entry = tenants.get(id) ?? { id, source: p.payload.embeddingSource ?? 'transformers', backend: 'qdrant', chunkCount: 0, model: p.payload.embeddingModel ?? '' };
            entry.chunkCount++;
            tenants.set(id, entry);
        }
        found.push(...tenants.values());
    }
    return found;
}

const POST_ROUTES = {
    '/backend/init/qdrant': init,
    '/backend/qdrant/purge-collection': purgeShared,
    '/chunks/insert': insert,
    '/chunks/list': list,
    '/chunks/query': query,
    '/chunks/hybrid-query': hybridQuery,
    '/chunks/delete': remove,
    '/chunks/purge': purge,
    '/chunks/stats': stats,
    '/chunks/collection-metadata': collectionMetadata,
};
const GET_ROUTES = {
    '/backend/health/qdrant': health,
    '/backend/qdrant/collection-info': sharedInfo,
};
const CHUNK_RE = /^\/chunks\/(-?\d+)(\/text|\/metadata)?(?:\?(.*))?$/;

/** Routes that exist only for Qdrant, whatever the request body says. */
export function isQdrantOnlyRoute(path) {
    const route = path.slice(PREFIX.length);
    return route === '/backend/init/qdrant' || route.startsWith('/backend/qdrant/')
        || route === '/backend/health/qdrant' || route === '/chunks/hybrid-query';
}

/** True when the request is for Qdrant rather than the built-in store. */
export function isQdrantRequest(path, body) {
    if (isQdrantOnlyRoute(path)) return true;
    if (path === `${PREFIX}/get-embedding`) return settings().vector_backend === 'qdrant';
    const chunk = CHUNK_RE.exec(path.slice(PREFIX.length));
    if (chunk?.[3]) return new URLSearchParams(chunk[3]).get('backend') === 'qdrant';
    return body?.backend === 'qdrant';
}

/**
 * @returns {Promise<{status: number, body: object}>}
 */
export async function qdrantRoute(path, method, body) {
    const route = path.slice(PREFIX.length);
    try {
        if (route === '/get-embedding') {
            const [embedding] = await embed([body.text], body);
            return { status: 200, body: { success: true, embedding } };
        }
        const chunk = CHUNK_RE.exec(route);
        if (chunk) {
            const [, hash, suffix, query] = chunk;
            const request = query ? Object.fromEntries(new URLSearchParams(query)) : body;
            if (!suffix && method === 'GET') return { status: 200, body: await getChunk(request, hash) };
            if (suffix === '/metadata' && method === 'PATCH') return { status: 200, body: await patchMetadata(request, hash) };
            if (suffix === '/text' && method === 'PATCH') return { status: 200, body: await patchText(request, hash) };
            throw new HttpError(405, `${method} not supported for ${path}`);
        }
        const handler = GET_ROUTES[route] ?? POST_ROUTES[route];
        if (!handler) throw new HttpError(404, `builtin shim: no route for ${path}`);
        return { status: 200, body: await handler(body) };
    } catch (e) {
        return { status: e.status ?? 500, body: { success: false, error: e.message } };
    }
}
