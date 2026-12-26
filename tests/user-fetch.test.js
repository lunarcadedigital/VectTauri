import { describe, it, expect, vi, afterEach } from 'vitest';
import { userFetch } from '../utils/user-fetch.js';

const reply = (status, type) => ({ status, headers: new Headers({ 'content-type': type }) });

describe('userFetch', () => {
    afterEach(() => {
        delete globalThis.__TAURITAVERN__;
        vi.unstubAllGlobals();
    });

    it('fetches directly outside TauriTavern', async () => {
        const fetchMock = vi.fn(async () => reply(200, 'application/json'));
        vi.stubGlobal('fetch', fetchMock);
        await userFetch('http://192.168.1.5:6333/collections');
        expect(fetchMock.mock.calls[0][0]).toBe('http://192.168.1.5:6333/collections');
    });

    it('goes through the TauriTavern proxy, keeping the whole URL', async () => {
        globalThis.__TAURITAVERN__ = {};
        const fetchMock = vi.fn(async () => reply(200, 'application/json'));
        vi.stubGlobal('fetch', fetchMock);
        const url = 'http://192.168.1.5:8000/v1/models?output_modalities=embeddings';
        await userFetch(url, { method: 'GET' });
        expect(fetchMock.mock.calls[0]).toEqual([`/proxy/${encodeURIComponent(url)}`, { method: 'GET' }]);
    });

    it('falls back to a direct fetch when the host has no proxy route', async () => {
        globalThis.__TAURITAVERN__ = {};
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(reply(200, 'text/html'))
            .mockResolvedValueOnce(reply(200, 'application/json'));
        vi.stubGlobal('fetch', fetchMock);
        await userFetch('https://api.example.com/v1/embeddings');
        expect(fetchMock.mock.calls[1][0]).toBe('https://api.example.com/v1/embeddings');
    });
});
