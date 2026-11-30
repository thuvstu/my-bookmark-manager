/* 拡張ページ専用: 公開ページを取得して本文を抽出し、vault の pages に保存する */
(function (root) {
    'use strict';
    const V = root.BmtVault;
    const MAX_BYTES = 800000;
    const MAX_TEXT = 12000;
    const TTL = 30 * 86400000;

    async function readLimited(res) {
        const reader = res.body.getReader();
        const parts = [];
        let size = 0;
        while (size < MAX_BYTES) {
            const { value, done } = await reader.read();
            if (done) break;
            parts.push(value);
            size += value.length;
        }
        reader.cancel().catch(() => {});
        return new Uint8Array(await new Blob(parts).arrayBuffer());
    }

    function decode(bytes, contentType) {
        const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
        const cs = (head.match(/<meta[^>]+charset=["']?\s*([\w-]+)/i) || contentType.match(/charset=([\w-]+)/i) || [])[1];
        try { return new TextDecoder(cs || 'utf-8').decode(bytes); } catch { return new TextDecoder().decode(bytes); }
    }

    function extract(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html'); // スクリプトは実行されない
        const meta = sel => doc.querySelector(sel)?.getAttribute('content')?.trim() || '';
        const title = doc.title.trim() || meta('meta[property="og:title"]');
        const description = meta('meta[name="description"]') || meta('meta[property="og:description"]');
        const keywords = [
            ...[...doc.querySelectorAll('meta[property="article:tag"],meta[property="video:tag"]')].map(m => m.content),
            ...(meta('meta[name="keywords"]').split(/[,、]/))
        ].map(k => String(k || '').trim()).filter(k => k && k.length <= 30).slice(0, 15);
        doc.querySelectorAll('script,style,noscript,template,svg,nav,header,footer,aside,form,iframe').forEach(e => e.remove());
        const main = doc.querySelector('article') || doc.querySelector('main') || doc.body;
        // ブロック要素の境目で語が連結しないように区切りを入れる
        main?.querySelectorAll('p,div,li,h1,h2,h3,h4,td,th,br,pre,section').forEach(e => e.append(' '));
        const text = (main?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
        return { title: title.slice(0, 300), description: description.slice(0, 600), text, keywords: [...new Set(keywords)] };
    }

    /** @returns {Promise<{url,title,description,text,at,error?}>} 失敗も記録して再取得を抑える */
    async function fetchPage(rawUrl, { force = false, signal } = {}) {
        const url = V.urlKey(rawUrl);
        const cached = await V.get('pages', url);
        if (!force && cached && Date.now() - cached.at < (cached.error ? 86400000 : TTL)) return cached;
        const page = { url, title: '', description: '', text: '', at: Date.now() };
        try {
            if (!V.isPublicHttpUrl(url)) throw new Error('公開HTTP(S)ページではありません');
            const timeout = AbortSignal.timeout(10000);
            const res = await fetch(url, { credentials: 'omit', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
            page.status = res.status;
            if (res.url && !V.isPublicHttpUrl(res.url)) throw new Error('リダイレクト先が内部アドレスです');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const type = res.headers.get('content-type') || '';
            if (!/html|text\/plain/i.test(type)) throw new Error('HTMLではありません');
            Object.assign(page, extract(decode(await readLimited(res), type)));
        } catch (e) {
            if (signal?.aborted) throw e;
            page.error = e.message || String(e);
        }
        // 閲覧中に取り込んだ本文を、失敗した取得で消さない
        if (page.error && cached?.text) return cached;
        await V.put('pages', page);
        return page;
    }

    async function fetchMany(urls, { concurrency = 4, signal, onProgress, force } = {}) {
        let next = 0, done = 0, failed = 0;
        const worker = async () => {
            while (next < urls.length && !signal?.aborted) {
                const url = urls[next++];
                try { if ((await fetchPage(url, { signal, force })).error) failed++; }
                catch { failed++; }
                onProgress?.(++done, urls.length, failed);
            }
        };
        await Promise.all(Array.from({ length: concurrency }, worker));
        return { done, failed };
    }

    root.BmtPages = { fetchPage, fetchMany };
})(window);
