/* コレクションタブ: pixiv などサイトごとの保存物をまとめて管理する */
(() => {
    'use strict';
    const C = window.BmtCollections;
    const S = window.BmtSearch;
    const { V, h, link, safeHref, invalidate } = window.BmtHub;
    const $ = sel => document.querySelector(sel);
    const PAGE = 60;

    let site = '';
    let shown = PAGE;
    let abort = null;
    const selected = new Set();
    const status = t => { $('#col-status').textContent = t; };

    // pixiv の画像はリファラが無いと表示できないので、この拡張からの読み込みにだけ付ける
    async function allowPixivImages() {
        await chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [1],
            addRules: [{
                id: 1,
                action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: 'https://www.pixiv.net/' }] },
                condition: { urlFilter: '||i.pximg.net^', initiatorDomains: [chrome.runtime.id], resourceTypes: ['image', 'xmlhttprequest'] }
            }]
        });
    }

    const toDataUrl = blob => new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(blob);
    });

    /** 作品が消されても見返せるように、サムネイルを手元に残す */
    async function keepThumbs(signal) {
        const need = (await V.getAll('items')).filter(i => i.site === 'pixiv' && i.thumb && !i.thumbData && !i.gone);
        for (let i = 0; i < need.length && !signal.aborted; i += 4) {
            await Promise.all(need.slice(i, i + 4).map(async item => {
                try {
                    const res = await fetch(item.thumb, { signal });
                    const blob = await res.blob();
                    if (res.ok && blob.type.startsWith('image/') && blob.size < 400000) {
                        const fresh = await V.get('items', item.key);
                        await V.put('items', { ...fresh, thumbData: await toDataUrl(blob) });
                    }
                } catch (e) { console.debug('thumb skipped:', e.message); }
            }));
            status(`サムネイルを保存中 ${Math.min(i + 4, need.length)}/${need.length}`);
        }
    }

    async function visible() {
        const query = S.parse($('#col-q').value);
        const mode = $('#col-filter').value;
        const docs = (await V.getAll('items'))
            .filter(i => !i.hidden && (!site || i.site === site))
            .filter(i => mode === 'all' || (mode === 'gone' ? i.gone : mode === 'unlisted' ? i.unlisted : mode === 'untagged' ? !i.myTags?.length : i.isPrivate))
            .map(i => S.prepare({
                kind: 'item', item: i, url: i.url, title: i.title || `(削除された作品 ${i.id})`, author: i.author,
                tags: [...(i.myTags || []), ...(i.tags || [])], body: `${i.note || ''} ${i.note0 || ''}`, at: i.savedAt
            }));
        return S.search(docs, query).hits.map(x => x.d);
    }

    function card(d) {
        const item = d.item;
        const check = h('input', { type: 'checkbox', checked: selected.has(item.key), title: '選択' });
        check.addEventListener('change', () => { check.checked ? selected.add(item.key) : selected.delete(item.key); drawBulk(); });
        const image = item.thumbData || (/^https:/.test(item.thumb) ? item.thumb : '');
        return h('div', { className: 'card-item' },
            h('a', { href: safeHref(item.url), target: '_blank', rel: 'noopener', className: 'pic' },
                image ? h('img', { src: image, alt: '', loading: 'lazy' }) : h('span', { className: 'muted', textContent: C.labelOf(item.site) })),
            h('label', { className: 'pick' }, check),
            link(item.url, d.title),
            h('div', { className: 'meta', textContent: [item.author, C.labelOf(item.site), item.isPrivate ? '非公開' : '', item.gone ? '元の作品は削除/非公開' : '', item.unlisted ? 'サイト側では解除済み' : ''].filter(Boolean).join(' · ') }),
            h('div', { className: 'meta wraps' },
                ...(item.myTags || []).map(t => h('button', { type: 'button', className: 'tag mine', textContent: '#' + t, onclick: () => filterBy('#' + t) })),
                ...(item.tags || []).slice(0, 5).map(t => h('button', { type: 'button', className: 'tag', textContent: t, onclick: () => filterBy('#' + (/\s/.test(t) ? `"${t}"` : t)) })),
                item.author ? h('button', { type: 'button', className: 'tag host', textContent: '作者で絞る', onclick: () => filterBy(`by:"${item.author}"`) }) : null),
            item.note ? h('div', { className: 'meta', textContent: item.note }) : null);
    }

    function filterBy(token) {
        $('#col-q').value = `${$('#col-q').value.trim()} ${token}`.trim();
        shown = PAGE;
        draw();
    }

    function drawBulk() {
        $('#col-bulk').hidden = !selected.size;
        $('#col-selected').textContent = `${selected.size} 件を選択中`;
    }

    async function draw() {
        const all = await V.getAll('items');
        const counts = new Map();
        for (const i of all) if (!i.hidden) counts.set(i.site, (counts.get(i.site) || 0) + 1);
        const chip = (id, text) => h('button', { type: 'button', className: site === id ? 'small on' : 'small', textContent: text, onclick: () => { site = id; shown = PAGE; selected.clear(); draw(); } });
        $('#col-sites').replaceChildren(
            chip('', `すべて ${[...counts.values()].reduce((a, b) => a + b, 0)}`),
            ...[...counts].map(([id, n]) => chip(id, `${C.labelOf(id)} ${n}`)));
        const docs = await visible();
        $('#col-grid').replaceChildren(...docs.slice(0, shown).map(card));
        $('#col-more').hidden = docs.length <= shown;
        $('#col-count').textContent = docs.length ? `${docs.length.toLocaleString()} 件` : 'まだありません。下の「サイトとつなぐ」で取り込めます';
        drawBulk();
    }

    async function chosenItems() {
        return (await V.getAll('items')).filter(i => selected.has(i.key));
    }

    async function bulk(fn, message) {
        const items = await chosenItems();
        for (const item of items) await fn(item);
        selected.clear();
        invalidate();
        await draw();
        status(`${items.length} 件${message}`);
    }

    $('#col-tag').addEventListener('click', () => {
        const tags = prompt('付けるタグ（スペース区切り）。先頭に - を付けると外します');
        if (!tags) return;
        const list = tags.split(/[\s,、]+/).filter(Boolean);
        const add = list.filter(t => !t.startsWith('-')).map(V.cleanTag);
        const drop = new Set(list.filter(t => t.startsWith('-')).map(t => V.cleanTag(t.slice(1))));
        bulk(item => V.put('items', { ...item, myTags: [...new Set([...(item.myTags || []), ...add])].filter(t => !drop.has(t)) }), 'のタグを更新しました');
    });
    $('#col-note').addEventListener('click', () => {
        const note = prompt('メモ（選択した全件に設定。空にすると消去）');
        if (note !== null) bulk(item => V.put('items', { ...item, note }), 'にメモを設定しました');
    });
    $('#col-bookmark').addEventListener('click', async () => {
        const roots = await V.getRoots();
        const folder = await chrome.bookmarks.create({ parentId: roots.other, title: `${C.labelOf(site || 'コレクション')} ${new Date().toLocaleDateString('ja-JP')}` });
        bulk(item => chrome.bookmarks.create({ parentId: folder.id, url: item.url, title: V.buildTitle(item.title || item.id, item.myTags || []) }), `を「${folder.title}」に追加しました`);
    });
    $('#col-delete').addEventListener('click', () => {
        if (confirm(`${selected.size} 件をこの一覧から削除しますか？（サイト側のブックマークは変わりません）`)) bulk(C.remove, 'を削除しました');
    });
    $('#col-select-all').addEventListener('click', async () => {
        (await visible()).forEach(d => selected.add(d.item.key));
        draw();
    });
    $('#col-clear').addEventListener('click', () => { selected.clear(); draw(); });
    $('#col-export').addEventListener('click', async () => {
        const items = (await visible()).map(d => d.item);
        const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(items, null, 2)], { type: 'application/json' })), download: `collection_${site.replace(':', '_') || 'all'}_${new Date().toISOString().slice(0, 10)}.json` });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    });

    // ── サイトとの接続 ──

    async function drawConnections() {
        const settings = await C.getSettings();
        $('#col-connect').replaceChildren(...Object.entries(C.SITES).map(([id, adapter]) => {
            const s = settings[id] || {};
            const account = h('input', { type: 'text', value: s.account || '', placeholder: adapter.accountLabel });
            const auto = h('input', { type: 'checkbox', checked: !!s.auto });
            const save = () => C.setSettings(id, { account: account.value.trim(), auto: auto.checked });
            account.addEventListener('change', async () => { await C.setSettings(id, { complete: false }); await save(); });
            auto.addEventListener('change', save);
            const go = full => async () => {
                await save();
                abort?.abort();
                const controller = abort = new AbortController();
                $('#col-cancel').hidden = false;
                try {
                    await allowPixivImages();
                    const r = await C.sync(id, { full, signal: controller.signal, onProgress: (n, added) => status(`${adapter.label}: ${n} 件確認（新規 ${added}）`) });
                    if (id === 'pixiv') await keepThumbs(controller.signal);
                    status(`${adapter.label}: ${r.seen} 件確認、新規 ${r.added} 件`);
                } catch (e) {
                    status(controller.signal.aborted ? '中止しました（取り込んだ分は残ります）' : `${adapter.label}: ${e.message}`);
                } finally {
                    $('#col-cancel').hidden = true;
                    invalidate();
                    draw();
                    drawConnections();
                }
            };
            return h('div', { className: 'card' },
                h('b', { textContent: adapter.label }),
                h('div', { className: 'row' }, account),
                h('div', { className: 'row wrap' },
                    h('button', { type: 'button', className: 'small primary', textContent: '新着を取り込む', onclick: go(false) }),
                    h('button', { type: 'button', className: 'small', textContent: '全件を照合', title: 'サイト側で解除されたものも印を付けます', onclick: go(true) }),
                    h('label', { className: 'check' }, auto, id === 'pixiv' ? 'pixiv を開いた時に自動' : '自動（1日数回）')),
                h('div', { className: 'muted', textContent: s.error ? `前回の失敗: ${s.error}` : s.at ? `最終取り込み ${new Date(s.at).toLocaleString('ja-JP')}` : '未接続' }));
        }));
    }

    // ── 対応していないサイト: 開いている一覧ページから取り込む ──

    /** ページ内で実行: 形の似たリンクの集まり（＝一覧の項目）を見つける */
    async function scanPage() {
        for (let i = 0, last = 0; i < 15; i++) {
            window.scrollTo(0, document.body.scrollHeight);
            await new Promise(r => setTimeout(r, 700));
            if (document.body.scrollHeight === last) break;
            last = document.body.scrollHeight;
        }
        const groups = new Map();
        for (const a of document.querySelectorAll('a[href]')) {
            if (!/^https?:/.test(a.href) || a.closest('nav,header,footer')) continue;
            const u = new URL(a.href);
            const parts = u.pathname.split('/').filter(Boolean);
            if (!parts.length) continue;
            const shape = u.host + '/' + parts.map((p, i) => /\d{3,}|^[A-Za-z0-9_-]{9,}$/.test(p) || i === parts.length - 1 ? '*' : p).join('/') + (u.searchParams.has('id') ? '?id=*' : u.searchParams.has('v') ? '?v=*' : '');
            const card = a.closest('li,article,[class*="item"],[class*="card"]') || a;
            const img = a.querySelector('img') || card.querySelector('img');
            const title = (a.getAttribute('title') || a.innerText || img?.alt || card.querySelector('h1,h2,h3,h4,[class*="title"]')?.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 200);
            const group = groups.get(shape) || new Map();
            const old = group.get(a.href) || { url: a.href, title: '', thumb: '' };
            group.set(a.href, { url: a.href, title: title.length > old.title.length ? title : old.title, thumb: old.thumb || img?.currentSrc || img?.src || '' });
            groups.set(shape, group);
        }
        return [...groups].map(([shape, m]) => ({ shape, items: [...m.values()].filter(i => i.title || i.thumb) }))
            .filter(g => g.items.length >= 3)
            // 画像と題名がそろった項目が多い集まりを先に
            .sort((a, b) => b.items.filter(i => i.thumb && i.title).length - a.items.filter(i => i.thumb && i.title).length || b.items.length - a.items.length)
            .slice(0, 6);
    }

    $('#col-scan').addEventListener('click', async () => {
        const box = $('#col-scan-result');
        try {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (!/^https?:/.test(tab?.url || '')) throw new Error('取り込みたい一覧ページを表示した状態で、サイドパネルから実行してください');
            box.replaceChildren(h('p', { className: 'muted', textContent: 'ページを下まで読み込んで調べています…' }));
            const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: scanPage });
            const host = new URL(tab.url).hostname.replace(/^www\./, '');
            box.replaceChildren(...(r.result.length ? r.result.map(group => h('div', { className: 'card' },
                h('b', { textContent: `${group.items.length} 件` }),
                h('div', { className: 'meta', textContent: group.shape }),
                h('div', { className: 'meta', textContent: group.items.slice(0, 3).map(i => i.title || i.url).join(' / ') }),
                h('button', {
                    type: 'button', className: 'small primary', textContent: 'これを取り込む',
                    onclick: async () => {
                        const added = await C.upsert(group.items.map(i => ({
                            key: `web:${host}:${V.urlKey(i.url)}`, site: `web:${host}`, id: i.url, url: i.url,
                            title: i.title || i.url, author: '', tags: [], thumb: /^https:/.test(i.thumb) ? i.thumb : ''
                        })));
                        box.replaceChildren();
                        invalidate();
                        site = `web:${host}`;
                        await draw();
                        status(`${host}: 新規 ${added} 件を取り込みました`);
                    }
                }))) : [h('p', { className: 'muted', textContent: '一覧らしいリンクの集まりが見つかりませんでした' })]));
        } catch (e) {
            box.replaceChildren(h('p', { className: 'muted', textContent: e.message }));
        }
    });

    $('#col-cancel').addEventListener('click', () => abort?.abort());
    let typing;
    $('#col-q').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { shown = PAGE; draw(); }, 200); });
    $('#col-filter').addEventListener('change', () => { shown = PAGE; draw(); });
    $('#col-more').addEventListener('click', () => { shown += PAGE * 2; draw(); });
    document.querySelector('[data-tab=collect]').addEventListener('click', async () => {
        await allowPixivImages();
        await C.mirrorLegacy();
        await Promise.all([draw(), drawConnections()]);
    });
    allowPixivImages().catch(console.warn);
    C.mirrorLegacy().then(invalidate).catch(console.warn);
})();
