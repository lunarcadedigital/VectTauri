/**
 * VectTauri - fetch for URLs the user typed
 *
 * The WebView's own fetch can be refused for such a URL: the release Android
 * build of TauriTavern does not allow plain http:// (which most LAN and IP
 * addresses use), and servers without CORS headers are blocked. TauriTavern's
 * `/proxy/<url>` route sends the request from the native side instead, after
 * asking the user once per address.
 */

/**
 * @param {string} url - Absolute http(s) URL entered by the user
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function userFetch(url, init) {
    if (!globalThis.__TAURITAVERN__ || !/^https?:\/\//i.test(url)) return fetch(url, init);

    const response = await fetch(`/proxy/${encodeURIComponent(url)}`, init);
    // A TauriTavern build without the proxy route answers with its own index.html.
    const type = response.headers?.get?.('content-type') || '';
    if (response.status === 200 && /text\/html/i.test(type)) return fetch(url, init);
    return response;
}
