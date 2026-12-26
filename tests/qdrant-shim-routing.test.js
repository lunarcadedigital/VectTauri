import { describe, it, expect, vi, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({ vf: {} }));
vi.mock('../../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../../extensions.js', () => ({ extension_settings: { vecttauri: cfg.vf } }));

import { builtinFetch, isBuiltinRoute } from '../utils/builtin-similharity.js';

const H = '/api/plugins/similharity';
const post = (path, body) => builtinFetch(H + path, { method: 'POST', body: JSON.stringify(body) });

describe('Qdrant routes in the built-in shim', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('serves the routes backends/qdrant.js calls (issue #2)', () => {
        for (const route of ['/backend/init/qdrant', '/backend/health/qdrant', '/chunks/hybrid-query']) {
            expect(isBuiltinRoute(H + route)).toBe(true);
        }
    });

    it('leaves the Standard backend embedding route alone while Qdrant is selected', async () => {
        cfg.vf.vector_backend = 'qdrant';
        const r = await post('/get-embedding', { text: 'x', source: 'transformers' });
        expect(r.status).toBe(501);
        delete cfg.vf.vector_backend;
    });

    it('does not answer key-status', () => {
        // An ok answer makes the key migration delete the key from settings,
        // the only place the app can read it from.
        expect(isBuiltinRoute(H + '/qdrant/key-status')).toBe(false);
    });

    it('sends the Cloud URL and the saved API key to Qdrant', async () => {
        const fetchMock = vi.fn(async () => new Response('{"result":{"collections":[]}}'));
        vi.stubGlobal('fetch', fetchMock);
        cfg.vf.qdrant_api_key = 'saved-key';
        const r = await post('/backend/init/qdrant', { url: 'https://x.cloud.qdrant.io/', apiKey: null });
        expect(r.ok).toBe(true);
        expect(fetchMock.mock.calls[0][0]).toBe('https://x.cloud.qdrant.io/collections');
        expect(fetchMock.mock.calls[0][1].headers['api-key']).toBe('saved-key');
    });

    it('refuses a provider whose vectors cannot be obtained, and says so', async () => {
        const r = await post('/chunks/insert', { backend: 'qdrant', collectionId: 'vf_chat_a', source: 'transformers', items: [{ hash: 1, text: 'x' }] });
        expect(r.status).toBe(400);
        expect((await r.json()).error).toMatch(/cannot be used with the "transformers"/);
    });

    it('will not purge the shared collection without a tenant', async () => {
        const r = await post('/chunks/purge', { backend: 'qdrant', collectionId: 'vecttauri_main' });
        expect(r.status).toBe(400);
    });
});
