import { describe, it, expect, vi } from 'vitest';
const cfg = vi.hoisted(() => ({ vf: { vector_backend: 'qdrant', qdrant_host: '127.0.0.1', qdrant_port: 6333, qdrant_use_cloud: true, qdrant_url: 'http://127.0.0.1:6333', qdrant_api_key: 'test-key', embedding_provider: 'ollama', embedding_ollama_url: 'http://fake-ollama', embedding_ollama_model: 'm' } }));
vi.mock('../../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../../extensions.js', () => ({ extension_settings: { vecttauri: cfg.vf } }));
vi.mock('../../../../utils.js', () => ({ getStringHash: () => 999 }));
// Host-dependent modules backends/qdrant.js pulls in.
vi.mock('../core/providers.js', () => ({
    getModelFromSettings: () => 'm',
    resolveProviderApiUrl: () => 'http://fake-ollama',
    resolveOpenAiCompatibleBaseUrl: () => '',
}));
vi.mock('../core/api-keys.js', () => ({ getQdrantApiKey: s => s.qdrant_api_key, getOpenAiCompatibleApiKey: () => '' }));
vi.mock('../core/collection-loader.js', () => ({ registerCollection: () => {} }));
vi.mock('../core/collection-ids.js', () => ({ buildRegistryKey: id => id }));
vi.mock('../core/tokenizer-lock.js', () => ({ detectTokenizerMismatch: async () => null, showTokenizerMismatchModal: () => {}, applyTokenizerRevert: () => {}, openCjkTokenizerSetting: () => {} }));
const realFetch = globalThis.fetch;
const vec = t => [t.includes('cat') ? 1 : 0.1, t.includes('car') ? 1 : 0.1, 0.1, 0.1];
vi.stubGlobal('fetch', async (url, init) => String(url).startsWith('http://fake-ollama')
    ? new Response(JSON.stringify({ data: JSON.parse(init.body).input.map((t, index) => ({ index, embedding: vec(t) })) }))
    : realFetch(url, init));
import { QdrantBackend } from '../backends/qdrant.js';
import { builtinFetch } from '../utils/builtin-similharity.js';
import { encodeSparseVector, encodeSparseQuery } from '../core/sparse-vector-encoder.js';

const H = '/api/plugins/similharity';
async function call(path, body, method = 'POST') {
    const r = await builtinFetch(H + path, { method, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json();
    if (!r.ok) throw new Error(`${path} ${r.status} ${data.error}`);
    return data;
}

// Needs a throwaway Qdrant on 127.0.0.1:6333 started with API key "test-key":
//   QDRANT_LIVE=1 QDRANT__SERVICE__API_KEY=test-key npx vitest run tests/qdrant-live
const live = Boolean(process.env.QDRANT_LIVE);

describe.skipIf(!live).each([false, true])('live Qdrant, multitenancy %s', (multi) => {
    it('runs the whole chunk life cycle', async () => {
        cfg.vf.qdrant_multitenancy = multi;
        const id = `vf_lorebook_live_${multi}`, other = `vf_lorebook_other_${multi}`;
        const base = { backend: 'qdrant', source: 'ollama', model: 'm' };
        const real = c => ({ ...base, collectionId: multi ? 'vecttauri_main' : c, filter: multi ? { must: [{ key: 'content_type', match: { value: c } }] } : undefined });
        const item = (hash, text) => ({ hash, text, index: 1, metadata: {}, sparseVector: encodeSparseVector(text) });
        for (const c of [id, other]) {
            const items = [item(c === id ? 11 : 21, 'a cat sleeps'), item(c === id ? 12 : 22, 'a car drives')];
            if (multi) items.forEach(i => { i.metadata.content_type = c; });
            await call('/chunks/insert', { ...real(c), items, nativeSparse: true, cjkTokenizerMode: 'intl' });
        }
        await call('/backend/init/qdrant', { url: 'http://127.0.0.1:6333', apiKey: null });
        expect((await call('/backend/health/qdrant', null, 'GET')).healthy).toBe(true);
        expect((await call('/chunks/list', real(id))).items.map(i => i.hash).sort()).toEqual([11, 12]);
        expect((await call('/chunks/query', { ...real(id), searchText: 'cat', topK: 1 })).results[0].hash).toBe(11);
        expect((await call('/get-embedding', { backend: 'qdrant', text: 'cat', source: 'ollama', model: 'm' })).embedding).toHaveLength(4);
        const hybrid = await call('/chunks/hybrid-query', { ...base, collectionId: real(id).collectionId, searchText: 'car', sparseQueryVector: encodeSparseQuery('car'), topK: 2, filters: multi ? { content_type: id } : {} });
        expect(hybrid.results[0].hash).toBe(12);
        expect((await call('/chunks/collection-metadata', { backend: 'qdrant', collectionId: real(id).collectionId })).payload.cjk_tokenizer_mode).toBe('intl');
        expect((await call(`/chunks/11?backend=qdrant&collectionId=${id}`, null, 'GET')).chunk.text).toBe('a cat sleeps');
        await call('/chunks/11/metadata', { ...base, collectionId: id, metadata: { importance: 7 } }, 'PATCH');
        await call('/chunks/11/text', { ...base, collectionId: id, text: 'a cat wakes' }, 'PATCH');
        expect((await call('/chunks/999/metadata', { ...base, collectionId: id, metadata: { x: 1 } }, 'PATCH')).metadata.importance).toBe(7);
        expect((await call('/chunks/stats', { ...base, collectionId: id })).stats.chunkCount).toBe(2);
        const listed = (await call('/collections', null, 'GET'));
        expect(listed.qdrantScanned).toBe(true);
        expect(listed.collections.find(c => c.id === id)).toMatchObject({ backend: 'qdrant', chunkCount: 2 });
        await call('/chunks/delete', { ...real(id), hashes: [12] });
        expect((await call('/chunks/list', real(id))).total).toBe(1);
        await call('/chunks/purge', { ...base, collectionId: real(id).collectionId, filters: multi ? { sourceId: id } : {} });
        expect((await call('/chunks/list', real(id))).total).toBe(0);
        expect((await call('/chunks/list', real(other))).total).toBe(2);
        await expect(call('/chunks/insert', { ...real(other), source: 'transformers', items: [item(31, 'x')] })).rejects.toThrow(/cannot be used/);
    }, 30000);
});

describe.skipIf(!live).each([false, true])('live QdrantBackend, multitenancy %s', (multi) => {
    it('works through the methods the extension calls', async () => {
        const s = { ...cfg.vf, qdrant_multitenancy: multi };
        cfg.vf.qdrant_multitenancy = multi;
        const id = `vf_lorebook_backend_${multi}`;
        const backend = new QdrantBackend();
        await backend.initialize(s);
        expect(await backend.healthCheck()).toBe(true);
        await backend.insertVectorItems(id, [{ hash: 41, text: 'a cat naps', index: 0 }, { hash: 42, text: 'a car stops', index: 1 }], s);
        expect((await backend.getSavedHashes(id, s)).sort()).toEqual([41, 42]);
        const vector = await backend.embedQuery('cat', s);
        expect((await backend.queryCollection(id, 'cat', 1, s, vector)).hashes).toEqual([41]);
        expect((await backend.hybridQuery(id, 'car', 2, s, {}, {}, vector)).hashes).toContain(42);
        expect((await backend.hybridQueryWithRerank(id, 'car', 2, s, {}, {}, {}, vector)).hashes).toContain(42);
        expect((await backend.getChunk(id, 41, s)).text).toContain('a cat naps');
        await backend.updateChunkMetadata(id, 41, { importance: 3 }, s);
        expect((await backend.getStats(id, s)).chunkCount).toBe(2);
        await backend.deleteVectorItems(id, [42], s);
        expect((await backend.listChunks(id, s)).total).toBe(1);
        await backend.purgeVectorIndex(id, s);
        expect(await backend.getSavedHashes(id, s)).toEqual([]);
    }, 30000);
});

describe.skipIf(!live)('wrong key', () => {
    it('is reported', async () => {
        await expect(call('/backend/init/qdrant', { url: 'http://127.0.0.1:6333', apiKey: 'nope' })).rejects.toThrow(/401|403/);
    });
});
