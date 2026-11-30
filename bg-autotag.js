'use strict';
/* 自動タグ付け（service worker）
 * 新しいブックマークは追加の少し後に、確実と判定できるタグだけを付ける。
 * 付けた記録を残し、取り消されたタグは同じページに二度と付けない。 */

const AT = { V: self.BmtVault, T: self.BmtTagger, M: self.BmtAutoModel };
const AT_DEFAULTS = { enabled: true, target: 0.97, startServer: true, backfill: false };
const AT_EMBED = 'http://127.0.0.1:8080';
const AT_MAX_PER_BOOKMARK = 4;

const atPrefs = async () => ({ ...AT_DEFAULTS, ...(await chrome.storage.local.get('autoTag')).autoTag });
const atGet = async (key, fallback) => (await chrome.storage.local.get(key))[key] ?? fallback;
const atSet = (key, value) => chrome.storage.local.set({ [key]: value });
const atStatus = text => atSet('autoTagStatus', { text, at: Date.now() });
/** 長い計算の途中で service worker が止められないようにする */
const atKeepAlive = () => chrome.runtime.getPlatformInfo();

// 同時に走ると記録が壊れるので、直列に実行する
let atChain = Promise.resolve();
const atLock = fn => {
    const next = atChain.then(fn);
    atChain = next.catch(e => { console.warn('autotag:', e); return atStatus('失敗: ' + e.message); });
    return next;
};

// 待ち行列は短い読み書きが続けて来るので、専用に直列化する（上書きで取りこぼさないように）
let atQueueChain = Promise.resolve();
const atUpdateQueue = change => (atQueueChain = atQueueChain
    .then(async () => atSet('autoTagQueue', change(await atGet('autoTagQueue', [])).slice(-5000)))
    .catch(e => console.warn('autotag queue:', e)));

// ── 埋め込み ──────────────────────────────────────────────

const atHealth = () => fetch(AT_EMBED + '/health', { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false);

/** サーバーを用意して fn を実行する。自分で起動した場合は終わったら止める */
async function atWithServer(fn) {
    if (await atHealth()) return fn();
    if (!(await atPrefs()).startServer) return null;
    const res = await llamaServerControl({ action: 'start' });
    for (let i = 0; i < 60 && res.ok && !(await atHealth()); i++) await new Promise(r => setTimeout(r, 1000));
    if (!(await atHealth())) return null;
    try { return await fn(); }
    finally { await llamaServerControl({ action: 'stop' }); }
}

const atHash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36) + ':' + s.length; };

/** 文字列を埋め込む（結果は保存して使い回す） */
async function atEmbed(texts) {
    const store = (await AT.V.get('models', 'vectors')) || { id: 'vectors', map: new Map() };
    const keys = texts.map(atHash);
    const missing = keys.map((k, i) => i).filter(i => !store.map.has(keys[i]));
    for (let s = 0; s < missing.length; s += 8) {
        const chunk = missing.slice(s, s + 8);
        const send = async inputs => {
            const res = await fetch(AT_EMBED + '/v1/embeddings', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                // 割れた絵文字が残っていると llama-server が落ちる
                body: JSON.stringify({ input: inputs.map(t => t.toWellFormed()) }), signal: AbortSignal.timeout(120000)
            });
            if (res.ok) return (await res.json()).data.sort((a, b) => a.index - b.index).map(x => x.embedding);
            // 上限を超えた場合は半分の長さで通す
            if (inputs.some(t => t.length > 200)) return send(inputs.map(t => t.slice(0, Math.floor(t.length / 2))));
            throw new Error('埋め込みに失敗しました (HTTP ' + res.status + ')');
        };
        const vectors = await send(chunk.map(i => texts[i]));
        chunk.forEach((i, j) => {
            const v = Float32Array.from(vectors[j]);
            const norm = Math.hypot(...v) || 1;
            store.map.set(keys[i], v.map(x => x / norm));
        });
        await atKeepAlive();
        if (s % 80 === 0) await atStatus(`埋め込み中 ${Math.min(s + 8, missing.length)}/${missing.length}`);
    }
    const out = keys.map(k => store.map.get(k));
    if (missing.length) {
        for (const k of [...store.map.keys()].slice(0, Math.max(0, store.map.size - 16000))) store.map.delete(k);
        await AT.V.put('models', store);
    }
    return out;
}

// ── 文書の用意 ────────────────────────────────────────────

/** service worker には DOMParser が無いので、正規表現で最低限の本文を取り出す */
async function atFetchPage(url) {
    const key = AT.V.urlKey(url);
    const cached = await AT.V.get('pages', key);
    if (cached) return cached;
    const page = { url: key, title: '', description: '', text: '', keywords: [], at: Date.now() };
    try {
        if (!AT.V.isPublicHttpUrl(key)) throw new Error('対象外のURL');
        const res = await fetch(key, { credentials: 'omit', signal: AbortSignal.timeout(8000) });
        if (!res.ok || !AT.V.isPublicHttpUrl(res.url) || !/html/i.test(res.headers.get('content-type') || '')) throw new Error('HTTP ' + res.status);
        const bytes = new Uint8Array(await res.arrayBuffer()).subarray(0, 600000);
        const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
        const charset = head.match(/<meta[^>]+charset=["']?\s*([\w-]+)/i)?.[1] || res.headers.get('content-type').match(/charset=([\w-]+)/i)?.[1];
        let html;
        try { html = new TextDecoder(charset || 'utf-8').decode(bytes); } catch { html = new TextDecoder().decode(bytes); }
        const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map(m => ({
            name: m[0].match(/(?:name|property)=["']([^"']+)/i)?.[1]?.toLowerCase(),
            content: decodeHtmlEntities(m[0].match(/content=["']([^"']*)/i)?.[1] || '')
        }));
        const meta = name => metas.find(m => m.name === name)?.content || '';
        page.description = (meta('description') || meta('og:description')).slice(0, 600);
        page.keywords = [...metas.filter(m => m.name === 'article:tag').map(m => m.content), ...meta('keywords').split(/[,、]/)]
            .map(k => k.trim()).filter(k => k && k.length <= 30).slice(0, 15);
        const body = html.match(/<(article|main)\b[\s\S]*<\/\1>/i)?.[0] || html.match(/<body\b[\s\S]*/i)?.[0] || '';
        page.text = decodeHtmlEntities(body.replace(/<(script|style|noscript|nav|header|footer|aside|svg)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).slice(0, 12000);
    } catch (e) { page.error = e.message; }
    await AT.V.put('pages', page);
    return page;
}

async function atDocs(links, { fetch: doFetch = false } = {}) {
    const [pages, items] = await Promise.all([AT.V.getAll('pages'), AT.V.getAll('items')]);
    const pageMap = new Map(pages.map(p => [p.url, p]));
    const siteTags = new Map(items.map(i => [AT.V.urlKey(i.url), i.tags || []]));
    const out = [];
    for (const [n, l] of links.entries()) {
        const key = AT.V.urlKey(l.url);
        let page = pageMap.get(key);
        if (!page && doFetch) { page = await atFetchPage(l.url); await atKeepAlive(); if (n % 20 === 0) await atStatus(`本文を取り込み中 ${n}/${links.length}`); }
        out.push({ id: l.id, url: l.url, title: l.title, tags: l.tags, description: page?.description || '', text: page?.text || '', keywords: page?.keywords || [], siteTags: siteTags.get(key) || [] });
    }
    return out;
}

// ── 学習 ──────────────────────────────────────────────────

/** 手で付けたタグだけを手本にする（自動で付けた分を学習すると誤りが強化される） */
async function atTrainingDocs(links) {
    const log = await atGet('autoTagLog', []);
    const auto = new Map();
    for (const e of log) auto.set(e.url, [...(auto.get(e.url) || []), ...e.added.map(AT.T.fold)]);
    const manual = links.map(l => ({ ...l, tags: l.tags.filter(t => !auto.get(l.url)?.includes(AT.T.fold(t))) })).filter(l => l.tags.length);

    // はてなブックマークは本人が付けたタグなので手本に加える
    const have = new Set(manual.map(l => AT.V.urlKey(l.url)));
    const hatena = (await AT.V.getAll('items')).filter(i => i.site === 'hatena' && (i.tags?.length || i.myTags?.length) && !have.has(AT.V.urlKey(i.url)))
        .map(i => ({ url: i.url, title: i.title, tags: [...(i.tags || []), ...(i.myTags || [])] }));
    return (await atDocs([...manual, ...hatena].slice(-3000), { fetch: true })).map(d => ({ ...d, siteTags: [] }));
}

/** 保存した学習結果に、いま選ばれている基準の閾値を当てる */
function atAtLevel(record, target) {
    if (!record?.ready) return record;
    const level = record.levels?.[target];
    return { ...record, threshold: level?.threshold ?? null, stats: { ...record.stats, precision: level?.precision ?? null, coverage: level?.coverage ?? 0 } };
}

async function atTrain({ force = false } = {}) {
    const { links } = AT.V.flattenBookmarks(await chrome.bookmarks.getTree());
    const { target } = await atPrefs();
    const signature = atHash(links.filter(l => l.tags.length).map(l => l.url + l.tags.join(',')).join('|'));
    const old = await AT.V.get('models', 'tags');
    const usable = old && (!old.ready || old.version === AT.M.VERSION);
    if (!force && usable && old.signature === signature) return atAtLevel(old, target);

    const docs = await atTrainingDocs(links);
    let model = { ready: false, size: docs.length };
    if (docs.length >= 40) {
        model = await atWithServer(async () => {
            const reps = await AT.M.embedDocs(atEmbed, docs);
            const tagVectors = await AT.M.embedTags(atEmbed, docs);
            const views = new Map(docs.map((d, i) => [d, reps[i].views]));
            const userAlias = await atGet('tagAlias', {});
            return AT.M.train(docs, reps.map(r => r.x), { userAlias, target, tagVectors, views: d => views.get(d), onProgress: text => { atKeepAlive(); atStatus(text); } });
        });
        if (!model) return usable ? atAtLevel(old, target) : null; // サーバーが使えない時は前の学習結果のまま
    }
    const record = { ...model, id: 'tags', signature, at: Date.now() };
    await AT.V.put('models', record);
    return atAtLevel(record, target);
}

// ── 付与 ──────────────────────────────────────────────────

async function atApply(links, { reason }) {
    if (!links.length) return { checked: 0, tagged: 0, tags: 0 };
    const model = await atTrain();
    const docs = await atDocs(links, { fetch: true });
    const blocked = await atGet('autoTagBlocked', {});
    const alias = await atGet('tagAlias', {});
    const vocabulary = AT.T.buildModel(AT.V.flattenBookmarks(await chrome.bookmarks.getTree()).links).vocabulary;

    let predictions = [];
    if (model?.ready && model.threshold !== null) {
        predictions = (await atWithServer(async () => {
            const reps = await AT.M.embedDocs(atEmbed, docs);
            const out = [];
            for (const [i, d] of docs.entries()) {
                out.push(AT.M.predict(model, d, reps[i].x, reps[i].views));
                if (i % 50 === 49) await atKeepAlive();
            }
            return out;
        })) || [];
    }

    const batch = Date.now();
    const entries = [];
    for (const [i, d] of docs.entries()) {
        const found = new Map();
        const add = (tag, why) => {
            const name = AT.T.canonical(tag, vocabulary, alias);
            const f = AT.T.fold(name);
            if (!d.tags.some(t => AT.T.fold(t) === f) && !blocked[AT.V.urlKey(d.url)]?.includes(f) && !found.has(f)) found.set(f, { tag: name, why });
        };
        for (const p of (predictions[i] || []).filter(p => p.sure)) add(p.tag, `学習 ${Math.round(p.p * 100)}%`);
        for (const tag of AT.T.strictSure(d)) add(tag, '題名と本文に一致');
        const chosen = [...found.values()].slice(0, AT_MAX_PER_BOOKMARK);
        if (!chosen.length) continue;
        try {
            // 計算中に編集されたかもしれないので、今のタイトルに足す
            const [node] = await chrome.bookmarks.get(d.id);
            const now = AT.V.parseTitle(node.title);
            const added = chosen.map(c => c.tag).filter(t => !now.tags.some(x => AT.T.fold(x) === AT.T.fold(t)));
            if (!added.length) continue;
            await chrome.bookmarks.update(d.id, { title: AT.V.buildTitle(now.title, [...now.tags, ...added], now.rating) });
            entries.push({ batch, bookmarkId: d.id, url: d.url, title: now.title, added, why: chosen.map(c => c.why), reason, at: Date.now() });
            // 途中で止められても取り消せるように、こまめに記録する
            if (entries.length % 10 === 0) await atRecord(entries.slice(-10));
        } catch (e) { console.warn('autotag update failed:', e.message); }
    }
    await atRecord(entries.slice(entries.length - entries.length % 10));
    return { checked: docs.length, tagged: entries.length, tags: entries.reduce((a, e) => a + e.added.length, 0), batch };
}

async function atRecord(entries) {
    if (!entries.length) return;
    await atSet('autoTagLog', [...await atGet('autoTagLog', []), ...entries].slice(-3000));
}

/** pick に当たる記録のタグを外し、そのページには二度と付けない */
async function atUndo(pick) {
    const log = await atGet('autoTagLog', []);
    const blocked = await atGet('autoTagBlocked', {});
    const undo = log.filter(pick);
    if (!undo.length) return 0;
    await atSet('autoTagLog', log.filter(e => !pick(e)));
    for (const e of undo) {
        const key = AT.V.urlKey(e.url);
        blocked[key] = [...new Set([...(blocked[key] || []), ...e.added.map(AT.T.fold)])];
    }
    await atSet('autoTagBlocked', blocked);
    for (const e of undo) {
        try {
            const [node] = await chrome.bookmarks.get(e.bookmarkId);
            const now = AT.V.parseTitle(node.title);
            const drop = new Set(e.added.map(AT.T.fold));
            await chrome.bookmarks.update(e.bookmarkId, { title: AT.V.buildTitle(now.title, now.tags.filter(t => !drop.has(AT.T.fold(t))), now.rating) });
        } catch (err) { console.warn('autotag undo failed:', err.message); }
    }
    return undo.length;
}

/** mode: 'queue' 追加されたもの / 'all' 今ある全部 / 'daily' 学習し直し+取りこぼし */
function atRun(mode) {
    return atLock(async () => {
        const prefs = await atPrefs();
        if (!prefs.enabled && mode !== 'all') return null;
        const { links } = AT.V.flattenBookmarks(await chrome.bookmarks.getTree());
        const queue = await atGet('autoTagQueue', []);
        let targets;
        if (mode === 'all') targets = links;
        else if (mode === 'daily') {
            if (!prefs.backfill) { await atTrain(); return atRunQueue(links, queue); }
            const seen = new Set(await atGet('autoTagSeen', []));
            targets = links.filter(l => !l.tags.length && !seen.has(l.id));
        } else return atRunQueue(links, queue);
        return atFinish(targets, mode, queue);
    });
}

const atRunQueue = (links, queue) => atFinish(links.filter(l => queue.includes(l.id)), 'queue', queue);

async function atFinish(targets, mode, queue) {
    if (!targets.length) { await atStatus('対象はありません'); return { checked: 0, tagged: 0, tags: 0 }; }
    if (targets.length > 5) await AT.V.takeSnapshot('自動タグ付けの前');
    const result = await atApply(targets, { reason: mode });
    const done = new Set(targets.map(t => t.id));
    await atUpdateQueue(q => q.filter(id => !done.has(id)));
    await atSet('autoTagSeen', [...new Set([...await atGet('autoTagSeen', []), ...done])].slice(-20000));
    await atStatus(`${result.checked} 件を確認し、${result.tagged} 件に ${result.tags} 個のタグを付けました`);
    return result;
}

// ── きっかけ ──────────────────────────────────────────────

chrome.bookmarks.onCreated.addListener(async (id, node) => {
    if (!node.url || !/^https?:/i.test(node.url) || !(await atPrefs()).enabled) return;
    // 開いているタブがあれば、本文はそこから取る（ログインが必要なページでも読める）
    try {
        const [tab] = (await chrome.tabs.query({})).filter(t => t.url === node.url && !t.incognito);
        if (tab) await capturePageText(tab.id, node.url);
    } catch (e) { console.debug('capture skipped:', e.message); }
    await atUpdateQueue(q => [...new Set([...q, id])]);
    // 保存直後の手直しが終わるのを少し待つ
    await chrome.alarms.create('autotag', { delayInMinutes: 1 });
});

// 手で外されたタグは、二度と自動で付けない
chrome.bookmarks.onChanged.addListener((id, change) => {
    if (change.title === undefined) return;
    atLock(async () => {
        const log = await atGet('autoTagLog', []);
        const mine = log.filter(e => e.bookmarkId === id);
        if (!mine.length) return;
        const now = new Set(AT.V.parseTitle(change.title).tags.map(AT.T.fold));
        const removed = mine.flatMap(e => e.added.map(AT.T.fold)).filter(f => !now.has(f));
        if (!removed.length) return;
        const blocked = await atGet('autoTagBlocked', {});
        const key = AT.V.urlKey(mine[0].url);
        blocked[key] = [...new Set([...(blocked[key] || []), ...removed])];
        await atSet('autoTagBlocked', blocked);
        await atSet('autoTagLog', log.map(e => e.bookmarkId === id ? { ...e, added: e.added.filter(t => !removed.includes(AT.T.fold(t))) } : e).filter(e => e.added.length));
    });
});

chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === 'autotag') atRun('queue').catch(console.warn);
    if (alarm.name === 'vault-daily') atRun('daily').catch(console.warn);
});

async function handleAutoTagMessage(message) {
    switch (message.type) {
        case 'autotag-all': {
            const prefs = await atPrefs();
            await atSet('autoTag', { ...prefs, backfill: true });
            // 時間がかかるので応答を待たせない（経過は autoTagStatus）
            atRun('all').catch(console.warn);
            return { ok: true };
        }
        case 'autotag-train':
            atLock(async () => { await atTrain({ force: true }); await atStatus('学習しました'); }).catch(console.warn);
            return { ok: true };
        case 'autotag-undo':
            return { ok: true, count: await atLock(() => atUndo(e => message.batch ? e.batch === message.batch : e.bookmarkId === message.bookmarkId && e.at === message.at)) };
        case 'autotag-info': {
            const model = atAtLevel(await AT.V.get('models', 'tags'), (await atPrefs()).target);
            return { ok: true, model: model && { ready: model.ready, size: model.size, threshold: model.threshold, stats: model.stats, at: model.at } };
        }
        default: return null;
    }
}
