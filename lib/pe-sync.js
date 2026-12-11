/* PersonalEncyclopedia(PE)への送信層。
 * Google 検索・ブックマーク・いいね/コレクションを送信待ちに貯め、PE のローカルサーバーに届いたら消す。
 * PE につながらない間は貯めたまま(上限つき)。PE 側は同じ id/URL を二重に作らない。
 * 設定: chrome.storage.local.peSync = {enabled, host, port, token}
 * 送信待ち: chrome.storage.local.peSyncQueue = {searches: [], pages: []}
 * service worker でだけ貯める・送る。拡張ページからは runtime メッセージ 'pe-enqueue' で頼む。 */
(function (root) {
    'use strict';

    const QUEUE_KEY = 'peSyncQueue';
    const SETTINGS_KEY = 'peSync';
    const STATUS_KEY = 'peSyncStatus';
    const MAX_QUEUE = 20000;
    const BATCH = 200;
    const isWorker = typeof ServiceWorkerGlobalScope !== 'undefined' && root instanceof ServiceWorkerGlobalScope;

    const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

    async function getSettings() {
        const v = { enabled: false, host: '', port: 8080, token: '', ...((await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {}) };
        // C27: 種類ごとのオンオフ。書いていない種類は送る(今までの動き)
        v.kinds = { ...(v.kinds || {}) };
        return v;
    }

    async function setSettings(patch) {
        const next = { ...(await getSettings()), ...patch };
        await chrome.storage.local.set({ [SETTINGS_KEY]: next });
        return next;
    }

    async function getStatus() {
        const q = (await chrome.storage.local.get(QUEUE_KEY))[QUEUE_KEY] || { searches: [], pages: [] };
        const s = (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY] || {};
        return { waitingSearches: q.searches.length, waitingPages: q.pages.length, ...s };
    }

    // 送信待ちの読み書きは1本の鎖で順番に行う(同時に書いて消えないように)
    let chain = Promise.resolve();
    const serial = fn => (chain = chain.then(fn, fn));

    /** C27: 種類(search・bookmark・clip・サイト名)が設定で切られていなければ true */
    async function kindOn(kind) {
        const k = (await getSettings()).kinds;
        return k[kind] !== false;
    }

    async function filterKinds(items) {
        const out = [];
        for (const it of items) if (await kindOn(it.platform || it.kind)) out.push(it);
        return out;
    }

    async function enqueue(kind, items) {
        if (!items?.length) return 0;
        if (kind === 'searches' ? !(await kindOn('search')) : false) return 0;
        if (kind === 'pages') items = await filterKinds(items);
        if (!items.length) return 0;
        if (!isWorker) {
            return chrome.runtime.sendMessage({ type: 'pe-enqueue', kind, items }).then(r => r?.queued || 0).catch(() => 0);
        }
        return serial(async () => {
            const q = (await chrome.storage.local.get(QUEUE_KEY))[QUEUE_KEY] || { searches: [], pages: [] };
            const list = q[kind];
            list.push(...items);
            // 上限を超えたら古いものから捨てる(PE に長くつながらないときだけ)
            if (list.length > MAX_QUEUE) list.splice(0, list.length - MAX_QUEUE);
            await chrome.storage.local.set({ [QUEUE_KEY]: q });
            scheduleFlush();
            return items.length;
        });
    }

    // ── 取り込む元 ──

    /** Google 検索の URL なら {query, mode} を返す。AI モードは udm=50。 */
    function parseGoogleSearch(url) {
        let u;
        try { u = new URL(url); } catch { return null; }
        if (!/^(www\.)?google\.[a-z.]+$/.test(u.hostname) || u.pathname !== '/search') return null;
        const query = (u.searchParams.get('q') || '').trim();
        if (!query) return null;
        // 画像・ニュースなどのタブ切り替えは同じ語の再検索なので、モードだけ見る
        return { query, mode: u.searchParams.get('udm') === '50' ? 'ai' : 'web' };
    }

    let lastSearch = { query: '', at: 0 };
    function recordSearch(url) {
        const s = parseGoogleSearch(url);
        if (!s) return;
        const now = Date.now();
        // ページ送り・タブ切り替えで同じ語が続いたら1回に数える
        if (s.query === lastSearch.query && now - lastSearch.at < 10 * 60000) return;
        lastSearch = { query: s.query, at: now };
        const clean = new URL('https://www.google.com/search');
        clean.searchParams.set('q', s.query);
        if (s.mode === 'ai') clean.searchParams.set('udm', '50');
        enqueue('searches', [{ id: `s-${uid()}`, query: s.query, mode: s.mode, url: clean.toString(), at: now }]);
    }

    function pageItem(kind, { id, url, title, tags = [], note = null, platform = null, author = null, at = null }) {
        if (!/^https?:\/\//.test(url || '')) return null;
        return { id: String(id), kind, url, title: title || url, tags: [...new Set(tags.filter(Boolean))], note: note || null, platform, author: author || null, at: at || Date.now() };
    }

    /** C26: 右クリックや保存パネルから、このページ(またはリンク)を PE の受信箱へ送る */
    function queueClip({ url, title, note = null, tags = [] }) {
        const item = pageItem('bookmark', { id: `clip:${uid()}`, url, title, note, tags });
        if (item) item.platform = 'clip';
        return item ? enqueue('pages', [item]).then(n => { flush().catch(() => {}); return n; }) : Promise.resolve(0);
    }

    function queueLike(platform, v) {
        const item = pageItem('like', { id: `${platform}:${v.id}`, url: v.url, title: v.title, platform, author: v.channel || v.author, at: v.likedAt || v.savedAt, tags: v.myTags || [] });
        return item ? enqueue('pages', [item]) : Promise.resolve(0);
    }

    /** lib/collections.js の item(pixiv・GitHub・Qiita・はてブ・YouTube など) */
    function collectionItem(it) {
        if (it.hidden || it.gone) return null;
        return pageItem('like', {
            id: it.key, url: it.url, title: it.title, platform: it.site, author: it.author,
            tags: [...(it.tags || []), ...(it.myTags || [])], note: it.note, at: it.savedAt
        });
    }

    function queueCollectionItems(items) {
        return enqueue('pages', items.map(collectionItem).filter(Boolean));
    }

    async function folderPath(parentId) {
        const names = [];
        let id = parentId;
        while (id) {
            const [node] = await chrome.bookmarks.get(id).catch(() => []);
            if (!node || !node.parentId) break;   // 最上位(ブックマークバーなど)は PE 側でも捨てるので含めない
            names.unshift(node.title);
            id = node.parentId;
        }
        return names;
    }

    async function bookmarkItem(node) {
        if (!node?.url) return null;
        return pageItem('bookmark', { id: `bm:${node.id}`, url: node.url, title: node.title, tags: await folderPath(node.parentId), at: node.dateAdded });
    }

    /** 今あるブックマークとコレクションを全部送信待ちに入れる(PE 側で URL の重複は作らない) */
    async function queueBackfill() {
        const out = [];
        const walk = async nodes => {
            for (const n of nodes) {
                if (n.url) { const it = await bookmarkItem(n); if (it) out.push(it); }
                if (n.children) await walk(n.children);
            }
        };
        await walk(await chrome.bookmarks.getTree());
        if (root.BmtVault) {
            const items = await root.BmtVault.getAll?.('items').catch(() => []) || [];
            for (const it of items) { const c = collectionItem(it); if (c) out.push(c); }
        }
        for (let i = 0; i < out.length; i += 1000) await enqueue('pages', out.slice(i, i + 1000));
        return out.length;
    }

    // ── 送る ──

    let flushTimer = null;
    function scheduleFlush(delay = 5000) {
        if (!isWorker) return;
        clearTimeout(flushTimer);
        flushTimer = setTimeout(() => flush().catch(() => {}), delay);
    }

    async function post(settings, path, items) {
        const res = await fetch(`http://${settings.host}:${settings.port}/api/capture/${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.token}` },
            body: JSON.stringify({ items }),
            signal: AbortSignal.timeout(15000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    async function setStatus(patch) {
        const s = (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY] || {};
        await chrome.storage.local.set({ [STATUS_KEY]: { ...s, ...patch } });
    }

    let flushing = false;
    async function flush() {
        if (!isWorker || flushing) return { sent: 0 };
        const settings = await getSettings();
        if (!settings.enabled || !settings.host || !settings.token) return { sent: 0 };
        flushing = true;
        let sent = 0;
        try {
            for (const [kind, path] of [['searches', 'searches'], ['pages', 'pages']]) {
                for (;;) {
                    const q = (await chrome.storage.local.get(QUEUE_KEY))[QUEUE_KEY] || { searches: [], pages: [] };
                    const batch = q[kind].slice(0, BATCH);
                    if (!batch.length) break;
                    await post(settings, path, batch);
                    const ids = new Set(batch.map(b => b.id));
                    await serial(async () => {
                        const cur = (await chrome.storage.local.get(QUEUE_KEY))[QUEUE_KEY] || { searches: [], pages: [] };
                        cur[kind] = cur[kind].filter(b => !ids.has(b.id));
                        await chrome.storage.local.set({ [QUEUE_KEY]: cur });
                    });
                    sent += batch.length;
                }
            }
            await setStatus({ lastOkAt: Date.now(), lastError: '' });
        } catch (e) {
            // つながらないのは普通のこと。送信待ちは残り、次の機会に送る
            await setStatus({ lastErrorAt: Date.now(), lastError: String(e?.message || e) });
        } finally {
            flushing = false;
        }
        return { sent };
    }

    /** C28: サイドパネルの検索から PE のエントリーを引く。つながらなければ {ok:false} */
    async function searchPe(q, limit = 10) {
        const s = await getSettings();
        if (!s.enabled || !s.host || !s.token || !q?.trim()) return { ok: false, results: [] };
        try {
            const res = await fetch(`http://${s.host}:${s.port}/api/search?q=${encodeURIComponent(q.trim())}&limit=${limit}`, {
                headers: { Authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(5000)
            });
            if (!res.ok) return { ok: false, results: [], error: `HTTP ${res.status}` };
            return { ok: true, results: await res.json() };
        } catch (e) {
            return { ok: false, results: [], error: String(e?.message || e) };
        }
    }

    async function testConnection() {
        const s = await getSettings();
        const res = await fetch(`http://${s.host}:${s.port}/health`, {
            headers: { Authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return true;
    }

    // ── service worker への組み込み ──

    if (isWorker) {
        chrome.tabs.onUpdated.addListener((_tabId, info) => {
            if (info.url) recordSearch(info.url);
        });
        chrome.bookmarks.onCreated.addListener(async (_id, node) => {
            const it = await bookmarkItem(node);
            if (it) enqueue('pages', [it]);
        });
        chrome.alarms.create('pe-sync-flush', { periodInMinutes: 5 });
        chrome.alarms.onAlarm.addListener(a => { if (a.name === 'pe-sync-flush') flush().catch(() => {}); });
    }

    /** background.js の onMessage の switch から呼ぶ('pe-' で始まる type) */
    async function handleMessage(msg) {
        switch (msg?.type) {
            case 'pe-enqueue': return { ok: true, queued: await enqueue(msg.kind === 'searches' ? 'searches' : 'pages', msg.items) };
            case 'pe-flush': return { ok: true, ...(await flush()) };
            case 'pe-status': return { ok: true, ...(await getStatus()) };
            case 'pe-test': await testConnection(); return { ok: true };
            case 'pe-clip': return { ok: true, queued: await queueClip(msg) };
            case 'pe-search': return await searchPe(msg.q, msg.limit);
            case 'pe-backfill': return { ok: true, queued: await queueBackfill() };
            default: return { ok: false, error: `unknown ${msg?.type}` };
        }
    }

    root.BmtPeSync = { handleMessage, queueClip, kindOn, getSettings, setSettings, getStatus, enqueue, queueLike, queueCollectionItems, parseGoogleSearch, flush };
})(typeof window !== 'undefined' ? window : globalThis);
