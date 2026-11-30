/* 埋め込み（Embedding）エンジン（UI非依存）
 *
 * 責務:
 *   - llama.cpp サーバー（/v1/embeddings）呼び出しとバッチ化
 *   - ベクトルの IndexedDB キャッシュ（モデル別・正規化済み Float32Array）
 *   - 意味検索 search() とテーマ分け cluster()（k-means / コサイン）
 *   - Native Messaging 経由のサーバー起動・停止（background.js が中継）
 * DOM には一切触れない。app.js / popup.js は BmtEmbed.create(deps) の API だけを使う。
 *
 * EmbeddingGemma の推奨プロンプト形式に合わせ、
 *   文書: "title: {タイトル} | text: {本文}"
 *   検索語: "task: search result | query: {検索語}"
 * を付けて埋め込む。
 */
(function (root) {
    'use strict';

    const CONFIG_KEY = 'bmt_embed_config';
    const DB_NAME = 'bmt_embeddings';
    const STORE = 'vec';
    const BATCH = 32;
    const MAX_TEXT = 3000;
    const BATCH_CHARS = 24000;

    const DEFAULT_CONFIG = Object.freeze({
        endpoint: 'http://127.0.0.1:8080',
        timeoutMs: 60000
    });

    // ── ベクトル演算 ───────────────────────────────────────────────

    function normalize(vec) {
        const out = Float32Array.from(vec);
        let norm = 0;
        for (let i = 0; i < out.length; i++) norm += out[i] * out[i];
        norm = Math.sqrt(norm) || 1;
        for (let i = 0; i < out.length; i++) out[i] /= norm;
        return out;
    }

    function dot(a, b) {
        let s = 0;
        for (let i = 0; i < a.length; i++) s += a[i] * b[i];
        return s;
    }

    // 決定的な乱数（同じ入力なら同じクラスタ結果になるように）
    function seededRandom(seed) {
        let s = seed >>> 0 || 1;
        return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    }

    function kmeans(vectors, k, { iterations = 25, seed = 42 } = {}) {
        const n = vectors.length;
        const dim = vectors[0].length;
        const rand = seededRandom(seed);

        // k-means++ 初期化
        const centroids = [vectors[Math.floor(rand() * n)]];
        const dist = new Float64Array(n).fill(Infinity);
        while (centroids.length < k) {
            const last = centroids[centroids.length - 1];
            let total = 0;
            for (let i = 0; i < n; i++) {
                dist[i] = Math.min(dist[i], Math.max(0, 1 - dot(vectors[i], last)));
                total += dist[i];
            }
            if (total <= 0) break;
            let r = rand() * total;
            let pick = n - 1;
            for (let i = 0; i < n; i++) { r -= dist[i]; if (r <= 0) { pick = i; break; } }
            centroids.push(vectors[pick]);
        }

        const assign = new Int32Array(n).fill(-1);
        for (let iter = 0; iter < iterations; iter++) {
            let changed = 0;
            for (let i = 0; i < n; i++) {
                let best = 0, bestSim = -Infinity;
                for (let c = 0; c < centroids.length; c++) {
                    const sim = dot(vectors[i], centroids[c]);
                    if (sim > bestSim) { bestSim = sim; best = c; }
                }
                if (assign[i] !== best) { assign[i] = best; changed++; }
            }
            if (!changed) break;
            for (let c = 0; c < centroids.length; c++) {
                const sum = new Float32Array(dim);
                let count = 0;
                for (let i = 0; i < n; i++) {
                    if (assign[i] !== c) continue;
                    count++;
                    for (let d = 0; d < dim; d++) sum[d] += vectors[i][d];
                }
                if (count) centroids[c] = normalize(sum);
            }
        }
        return { assign, centroids };
    }

    // ── テーマ名の自動命名（タグ → 語 → ドメインの順に頻出度で） ─────

    const STOPWORDS = new Set(('the a an and or of to in for on with by from at is are be this that it as how what your you my ' +
        'com www http https html php jp net org co io index page home top official site blog ' +
        'の に は を が と で た て も な から まで こと する ます です より について 一覧 ページ 公式 サイト トップ ホーム').split(/\s+/));

    const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('ja', { granularity: 'word' }) : null;

    function tokens(text) {
        const s = String(text || '').toLowerCase();
        const words = segmenter
            ? [...segmenter.segment(s)].filter(w => w.isWordLike).map(w => w.segment)
            : s.split(/[^\p{L}\p{N}]+/u);
        return words.filter(w => w.length >= 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
    }

    function labelGroups(groups, { getTags, getDomain }) {
        // 文書頻度（全体）で割って「そのグループらしい」語を優先する
        const df = new Map();
        const groupTerms = groups.map(nodes => nodes.map(node => new Set(tokens(node.title))));
        for (const sets of groupTerms) for (const set of sets) for (const t of set) df.set(t, (df.get(t) || 0) + 1);
        const total = groups.reduce((s, g) => s + g.length, 0);

        const used = new Set();
        return groups.map((nodes, gi) => {
            const count = (values) => {
                const m = new Map();
                for (const v of values) if (v) m.set(v, (m.get(v) || 0) + 1);
                return [...m.entries()].sort((a, b) => b[1] - a[1]);
            };
            const share = n => n / nodes.length;

            const tags = count(nodes.flatMap(n => getTags(n)));
            if (tags.length && share(tags[0][1]) >= 0.4 && !used.has(tags[0][0])) {
                used.add(tags[0][0]);
                return tags[0][0];
            }

            const tf = new Map();
            for (const set of groupTerms[gi]) for (const t of set) tf.set(t, (tf.get(t) || 0) + 1);
            const scored = [...tf.entries()]
                .filter(([, c]) => c >= 2 || nodes.length <= 3)
                .map(([t, c]) => [t, c * Math.log(1 + total / (df.get(t) || 1))])
                .sort((a, b) => b[1] - a[1])
                .slice(0, 2)
                .map(([t]) => t);
            const domains = count(nodes.map(n => getDomain(n.url)));
            let label = scored.length ? scored.join('・') : (domains[0]?.[0] || `テーマ ${gi + 1}`);
            if (used.has(label)) label = `${label} (${gi + 1})`;
            used.add(label);
            return label;
        });
    }

    // ── 本体 ───────────────────────────────────────────────────────

    function create({ getDomain = url => { try { return new URL(url).hostname; } catch { return ''; } }, normalizeTags = t => t || [] } = {}) {
        let dbPromise = null;
        let modelKey = null;

        function getConfig() {
            try { return { ...DEFAULT_CONFIG, ...(JSON.parse(localStorage.getItem(CONFIG_KEY)) || {}) }; }
            catch { return { ...DEFAULT_CONFIG }; }
        }
        function setConfig(cfg) {
            localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...getConfig(), ...cfg }));
            modelKey = null;
        }
        const base = () => getConfig().endpoint.replace(/\/+$/, '');

        // ── IndexedDB キャッシュ ──
        function openDb() {
            if (dbPromise) return dbPromise;
            dbPromise = new Promise((resolve, reject) => {
                const req = indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = () => req.result.createObjectStore(STORE);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            }).catch(err => { dbPromise = null; throw err; });
            return dbPromise;
        }
        async function cacheGetMany(keys) {
            const db = await openDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readonly');
                const store = tx.objectStore(STORE);
                const out = new Array(keys.length);
                keys.forEach((k, i) => { const r = store.get(k); r.onsuccess = () => { out[i] = r.result; }; });
                tx.oncomplete = () => resolve(out);
                tx.onerror = () => reject(tx.error);
            });
        }
        async function cachePutMany(entries) {
            const db = await openDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                for (const [k, v] of entries) store.put(v, k);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
        }
        async function clearCache() {
            const db = await openDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).clear();
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
        }
        async function cacheCount() {
            const db = await openDb();
            return new Promise((resolve, reject) => {
                const r = db.transaction(STORE, 'readonly').objectStore(STORE).count();
                r.onsuccess = () => resolve(r.result);
                r.onerror = () => reject(r.error);
            });
        }

        // ── サーバー ──
        async function fetchJson(path, body, timeoutMs = getConfig().timeoutMs) {
            const res = await fetch(base() + path, {
                method: body ? 'POST' : 'GET',
                headers: body ? { 'Content-Type': 'application/json' } : undefined,
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
            return res.json();
        }

        async function health() {
            try {
                const j = await fetchJson('/health', null, 2000);
                return j?.status === 'ok';
            } catch { return false; }
        }

        async function getModelKey() {
            if (modelKey) return modelKey;
            try {
                const j = await fetchJson('/v1/models', null, 3000);
                const id = j?.data?.[0]?.id || j?.models?.[0]?.model || '';
                modelKey = String(id).split(/[\\/]/).pop() || base();
            } catch { modelKey = base(); }
            return modelKey;
        }

        /** サーバーの上限超過時は、束を割る → 1件なら本文を半分に切る、で必ず通す */
        async function embedRaw(texts, signal) {
            let j;
            try {
                // 切り詰めで割れた絵文字が残っていると llama-server が落ちる
                j = await fetchJson('/v1/embeddings', { input: texts.map(t => t.toWellFormed()) });
            } catch (e) {
                if (!/too large|exceed|context|batch size|HTTP 413/i.test(e.message)) throw e;
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                if (texts.length > 1) {
                    const mid = Math.ceil(texts.length / 2);
                    return [...await embedRaw(texts.slice(0, mid), signal), ...await embedRaw(texts.slice(mid), signal)];
                }
                if (texts[0].length <= 100) throw e;
                return embedRaw([texts[0].slice(0, Math.floor(texts[0].length / 2))], signal);
            }
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const data = [...(j?.data || [])].sort((a, b) => a.index - b.index);
            if (data.length !== texts.length) throw new Error('埋め込みの件数がリクエストと一致しません');
            return data.map(d => normalize(d.embedding));
        }

        /** テキスト配列 → 正規化済みベクトル配列（キャッシュ優先・不足分だけサーバーへ） */
        async function embedTexts(texts, { signal, onProgress } = {}) {
            const key = await getModelKey();
            const keys = texts.map(t => key + '\u0001' + t);
            let cached = [];
            try { cached = await cacheGetMany(keys); } catch (e) { console.warn('embed cache read failed:', e); }
            const out = texts.map((_, i) => (cached[i] instanceof Float32Array ? cached[i] : null));

            const missing = [];
            out.forEach((v, i) => { if (!v) missing.push(i); });
            let done = texts.length - missing.length;
            onProgress?.(done, texts.length);

            for (let s = 0; s < missing.length;) {
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                // 件数と合計文字数の両方で束を区切る
                const idx = [];
                for (let chars = 0; s < missing.length && idx.length < BATCH && (!idx.length || chars + texts[missing[s]].length <= BATCH_CHARS); s++) {
                    chars += texts[missing[s]].length;
                    idx.push(missing[s]);
                }
                const vecs = await embedRaw(idx.map(i => texts[i]), signal);
                idx.forEach((i, j) => { out[i] = vecs[j]; });
                try { await cachePutMany(idx.map((i, j) => [keys[i], vecs[j]])); } catch (e) { console.warn('embed cache write failed:', e); }
                done += idx.length;
                onProgress?.(done, texts.length);
            }
            return out;
        }

        function docText(node) {
            const tags = normalizeTags(node.tags);
            let path = '';
            try { const u = new URL(node.url); path = decodeURIComponent(u.pathname).replace(/[/_\-.]+/g, ' ').trim(); } catch { /* noop */ }
            const body = [getDomain(node.url), path, tags.length ? 'tags: ' + tags.join(', ') : '', node.description || '', node.pageText || '']
                .filter(Boolean).join(' ');
            return `title: ${node.title || 'none'} | text: ${body}`.slice(0, MAX_TEXT);
        }

        /** 保存済みの本文があれば埋め込みに含める（元のノードは変更しない） */
        async function withPageText(nodes) {
            if (!root.BmtVault) return nodes;
            try {
                const pages = new Map((await root.BmtVault.getAll('pages')).map(p => [p.url, p.text]));
                return nodes.map(n => n.pageText !== undefined ? n : { ...n, pageText: pages.get(root.BmtVault.urlKey(n.url)) || '' });
            } catch { return nodes; }
        }

        const queryText = q => `task: search result | query: ${q}`.slice(0, MAX_TEXT);

        /** 意味検索。nodes をクエリとの類似度順に返す */
        async function search(query, nodes, { signal, onProgress, limit = 200, minScore = 0 } = {}) {
            const [qv] = await embedTexts([queryText(query)], { signal });
            const vecs = await embedTexts((await withPageText(nodes)).map(docText), { signal, onProgress });
            return nodes
                .map((node, i) => ({ node, score: dot(qv, vecs[i]) }))
                .filter(r => r.score >= minScore)
                .sort((a, b) => b.score - a.score)
                .slice(0, limit);
        }

        /** 意味の近さでテーマ分け。k 省略時は件数から自動決定 */
        async function cluster(nodes, { k, signal, onProgress } = {}) {
            if (nodes.length < 2) return [{ label: 'テーマ 1', nodes: [...nodes] }];
            const vecs = await embedTexts((await withPageText(nodes)).map(docText), { signal, onProgress });
            const kk = Math.max(2, Math.min(k || Math.round(Math.sqrt(nodes.length / 2)), 15, nodes.length));
            const { assign } = kmeans(vecs, kk);
            const groups = Array.from({ length: kk }, () => []);
            nodes.forEach((n, i) => groups[assign[i]].push(n));
            const nonEmpty = groups.filter(g => g.length).sort((a, b) => b.length - a.length);
            const labels = labelGroups(nonEmpty, { getTags: n => normalizeTags(n.tags), getDomain });
            return nonEmpty.map((g, i) => ({ label: labels[i], nodes: g }));
        }

        // ── Native Messaging（background.js 経由）でのサーバー操作 ──
        async function serverControl(action, extra = {}) {
            if (!root.chrome?.runtime?.sendMessage) {
                return { ok: false, error: '拡張機能のページ以外からは起動できません', code: 'no-extension' };
            }
            try {
                const res = await chrome.runtime.sendMessage({ type: 'llama-server', action, ...extra });
                return res || { ok: false, error: '応答がありません' };
            } catch (e) {
                return { ok: false, error: e?.message || String(e) };
            }
        }

        return {
            DEFAULT_CONFIG,
            getConfig, setConfig, health, getModelKey,
            embedTexts, search, cluster, docText,
            clearCache, cacheCount,
            serverStatus: () => serverControl('status'),
            serverStart: () => serverControl('start'),
            serverStop: () => serverControl('stop')
        };
    }

    root.BmtEmbed = { create, kmeans, normalize, labelGroups, DEFAULT_CONFIG };
})(typeof window !== 'undefined' ? window : globalThis);
