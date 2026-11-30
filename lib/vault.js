/* 共有保存層（IndexedDB）と共通ヘルパー
 * service worker (importScripts) と拡張ページ (<script>) の両方から BmtVault として使う。
 */
(function (root) {
    'use strict';

    const DB_NAME = 'bmt_vault';
    const STORES = {
        pages: { keyPath: 'url' },                          // 本文キャッシュ
        history: { keyPath: 'url' },                        // 自動保存した閲覧履歴
        clips: { keyPath: 'id', autoIncrement: true },      // 気に入ったデータ
        archives: { keyPath: 'id', autoIncrement: true },   // 魚拓の一覧情報
        archiveBodies: { keyPath: 'id' },                   // 魚拓の本体
        snapshots: { keyPath: 'id', autoIncrement: true },  // ブックマーク自動スナップショット
        items: { keyPath: 'key' },                          // サイトごとのブックマーク/いいね
        models: { keyPath: 'id' }                           // 自動タグ付けの学習結果
    };

    let dbPromise = null;
    function open() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 3);
            req.onupgradeneeded = () => {
                for (const [name, opts] of Object.entries(STORES)) {
                    if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, opts);
                }
            };
            req.onsuccess = () => {
                // 別の画面が新しい版を開けるように、古い接続は閉じる
                req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
                resolve(req.result);
            };
            req.onerror = () => reject(req.error);
        }).catch(err => { dbPromise = null; throw err; });
        return dbPromise;
    }

    async function run(store, mode, fn) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(store, mode);
            const req = fn(tx.objectStore(store));
            tx.oncomplete = () => resolve(req?.result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    const get = (store, key) => run(store, 'readonly', s => s.get(key));
    const getAll = store => run(store, 'readonly', s => s.getAll());
    const put = (store, value) => run(store, 'readwrite', s => s.put(value));
    const putMany = (store, values) => run(store, 'readwrite', s => { for (const v of values) s.put(v); });
    const del = (store, key) => run(store, 'readwrite', s => s.delete(key));
    const count = store => run(store, 'readonly', s => s.count());
    const clear = store => run(store, 'readwrite', s => s.clear());

    // ── タグ/評価はタイトル末尾の "#tag #⭐⭐" 形式（エディタ app.js と同じ規約） ──
    // " #" で区切られた末尾部分だけを解釈する（"C#" や "Issue #12" の途中は壊さない）
    function parseTitle(full) {
        let title = String(full ?? '').trim();
        const tags = [];
        let rating = 0;
        let m;
        while ((m = title.match(/(^|\s)#([^\s#]+)$/u))) {
            if (/^[⭐★]+$/u.test(m[2])) rating = Math.min(5, [...m[2]].length);
            else tags.unshift(m[2]);
            title = title.slice(0, m.index).trim();
        }
        return { title, tags, rating };
    }

    const cleanTag = t => String(t ?? '').normalize('NFKC').replace(/^#+/, '').replace(/[\s#]+/g, '_').trim().slice(0, 64);

    function buildTitle(title, tags = [], rating = 0) {
        const seen = new Set();
        const parts = [String(title ?? '').trim()];
        for (const t of tags.map(cleanTag)) {
            if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); parts.push('#' + t); }
        }
        const r = Math.max(0, Math.min(5, Number(rating) || 0));
        if (r) parts.push('#' + '⭐'.repeat(r));
        return parts.filter(Boolean).join(' ');
    }

    function urlKey(raw) {
        try {
            const u = new URL(raw);
            u.hash = '';
            for (const p of [...u.searchParams.keys()]) {
                if (/^(utm_|gclid|fbclid|mc_|igshid|_ga)/i.test(p)) u.searchParams.delete(p);
            }
            return u.href;
        } catch { return String(raw || ''); }
    }

    function isPublicHttpUrl(raw) {
        let u;
        try { u = new URL(raw); } catch { return false; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const h = u.hostname.toLowerCase();
        if (h === 'localhost' || /\.(local|lan|internal|intranet|home|localhost)$/.test(h)) return false;
        if (h.startsWith('[')) return !/^\[(::|fe80|fc|fd)/.test(h);
        const m = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
        if (m) {
            const a = +m[1], b = +m[2];
            if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
            if ((a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return false;
        }
        return true;
    }

    /** chrome.bookmarks のツリー → [{id,url,title,tags,rating,path,parentId,dateAdded}] */
    function flattenBookmarks(tree) {
        const links = [], folders = [];
        const walk = (node, path) => {
            if (node.url) {
                links.push({ id: node.id, parentId: node.parentId, url: node.url, rawTitle: node.title, ...parseTitle(node.title), path: path.join(' / '), dateAdded: node.dateAdded || 0 });
                return;
            }
            const next = node.parentId === undefined ? path : [...path, node.title];
            if (node.parentId !== undefined) folders.push({ id: node.id, parentId: node.parentId, title: node.title, path: next.join(' / ') });
            (node.children || []).forEach(c => walk(c, next));
        };
        (tree || []).forEach(n => walk(n, []));
        return { links, folders };
    }

    const escapeHtml = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function toNetscapeHtml(tree) {
        const walk = n => n.url
            ? `<DT><A HREF="${escapeHtml(n.url)}" ADD_DATE="${Math.floor((n.dateAdded || 0) / 1000)}">${escapeHtml(n.title)}</A>\n`
            : `<DT><H3>${escapeHtml(n.title || 'Folder')}</H3>\n<DL><p>\n${(n.children || []).map(walk).join('')}</DL><p>\n`;
        return '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n' +
            (tree?.[0]?.children || []).map(walk).join('') + '</DL><p>\n';
    }

    /** 最上位フォルダ。ID はブラウザで違うので決め打ちしない（Brave の「その他」は 2 とは限らない） */
    async function getRoots() {
        const list = ((await chrome.bookmarks.getTree())[0]?.children || []).filter(n => !n.url && !n.unmodifiable);
        const bar = list.find(n => n.folderType === 'bookmarks-bar') || list.find(n => n.id === '1') || list[0];
        const other = list.find(n => n.folderType === 'other') || list.find(n => n !== bar) || bar;
        return { bar: bar.id, other: other.id, ids: list.map(n => n.id) };
    }

    // ── ブックマークのスナップショット ──
    function hashString(s) {
        let h = 2166136261;
        for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
        return (h >>> 0).toString(16) + ':' + s.length;
    }

    /** 直近50件 + それ以前は1日1件（最大60日分）だけ残す */
    async function pruneSnapshots() {
        const all = (await getAll('snapshots')).sort((a, b) => b.at - a.at);
        const days = new Set();
        for (let i = 50; i < all.length; i++) {
            const day = new Date(all[i].at).toDateString();
            if (days.has(day) || days.size >= 60) await del('snapshots', all[i].id);
            else days.add(day);
        }
    }

    async function takeSnapshot(reason = 'auto') {
        const tree = await chrome.bookmarks.getTree();
        const links = flattenBookmarks(tree).links.length;
        const hash = hashString(toNetscapeHtml(tree));
        const all = await getAll('snapshots');
        const last = all.sort((a, b) => b.at - a.at)[0];
        if (last && last.hash === hash) return { skipped: true, id: last.id, links };
        const id = await put('snapshots', { at: Date.now(), reason, links, hash, tree });
        await pruneSnapshots();
        return { id, links };
    }

    root.BmtVault = {
        get, getAll, put, putMany, del, count, clear,
        parseTitle, buildTitle, cleanTag, urlKey, isPublicHttpUrl,
        flattenBookmarks, toNetscapeHtml, escapeHtml, takeSnapshot, getRoots
    };
})(typeof window !== 'undefined' ? window : globalThis);
