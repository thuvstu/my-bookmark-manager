/* サイトごとの「ブックマーク/いいね/スター」をまとめて保存する層（service worker と拡張ページの両方で動く）
 * item: {key, site, id, url, title, author, tags[], thumb, thumbData, note, myTags[], savedAt, gone, unlisted, hidden} */
(function (root) {
    'use strict';
    const V = root.BmtVault;
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    const decodeXml = s => String(s || '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

    async function getJson(url, signal, headers) {
        const res = await fetch(url, { headers, signal });
        if (res.status === 403 || res.status === 429) throw new Error(`回数制限です。時間をおいて再実行してください (HTTP ${res.status})`);
        if (res.status === 404) throw new Error('ユーザーが見つかりません');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    // ── pixiv（ログイン中のタブの中から同一オリジンで取得する） ──

    function parsePixivWork(w, type, isPrivate) {
        const id = String(w.id);
        const gone = !!w.isMasked || String(w.userId) === '0' || w.title === '-----';
        return {
            key: `pixiv:${type}:${id}`, site: 'pixiv', id,
            url: type === 'novel' ? `https://www.pixiv.net/novel/show.php?id=${id}` : `https://www.pixiv.net/artworks/${id}`,
            title: gone ? '' : w.title,
            author: gone ? '' : w.userName,
            tags: gone ? [] : [...(w.tags || [])],
            thumb: gone ? '' : (w.url || w.cover?.urls?.['240mw'] || ''),
            kind: type === 'novel' ? '小説' : 'イラスト・漫画',
            isPrivate, gone
        };
    }

    /** ページ内で実行する関数（pixiv.net の Cookie がそのまま使われる） */
    async function fetchInPage(path) {
        const res = await fetch(path, { headers: { Accept: 'application/json' } });
        return { status: res.status, userId: res.headers.get('x-userid'), json: await res.json().catch(() => null) };
    }

    async function withPixivTab(preferred, fn) {
        let tab = preferred ? await chrome.tabs.get(preferred) : (await chrome.tabs.query({ url: 'https://www.pixiv.net/*' })).find(t => t.status === 'complete');
        let created = false;
        if (!tab) {
            tab = await chrome.tabs.create({ url: 'https://www.pixiv.net/', active: false });
            created = true;
            for (let i = 0; i < 60 && (await chrome.tabs.get(tab.id)).status !== 'complete'; i++) await sleep(500);
        }
        const call = async path => {
            const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: fetchInPage, args: [path] });
            return r.result;
        };
        try { return await fn(call); }
        finally { if (created) await chrome.tabs.remove(tab.id).catch(() => {}); }
    }

    async function syncPixiv(ctx) {
        await withPixivTab(ctx.tabId, async call => {
            let userId = (ctx.account || '').match(/\d+/)?.[0];
            if (!userId) userId = (await call('/ajax/user/extra?lang=ja'))?.userId;
            if (!userId) throw new Error('pixiv にログインしてから実行してください（または自分のユーザーIDを入力）');
            for (const type of ['illusts', 'novels']) {
                for (const rest of ['show', 'hide']) {
                    for (let offset = 0, total = 1; offset < total; offset += 48) {
                        ctx.signal?.throwIfAborted();
                        const r = await call(`/ajax/user/${userId}/${type}/bookmarks?tag=&offset=${offset}&limit=48&rest=${rest}&lang=ja`);
                        if (r?.status !== 200 || r.json?.error) throw new Error(`pixiv: ${r?.json?.message || 'HTTP ' + r?.status}`);
                        total = r.json.body.total;
                        const items = r.json.body.works.map(w => parsePixivWork(w, type === 'novels' ? 'novel' : 'illust', rest === 'hide'));
                        // 取り込み済みのページに着いたら、この区分はそこで終わり
                        if (await ctx.emit(items)) break;
                        await sleep(800);
                    }
                }
            }
        });
    }

    // ── 公開 API / RSS ──

    function parseGithub(row) {
        const repo = row.repo || row;
        return {
            key: `github:${repo.full_name}`, site: 'github', id: repo.full_name, url: repo.html_url,
            title: repo.full_name, author: repo.owner?.login || '', note0: repo.description || '',
            tags: [...(repo.topics || []), ...(repo.language ? [repo.language] : [])],
            thumb: repo.owner?.avatar_url || '', savedAt: Date.parse(row.starred_at) || undefined
        };
    }

    const parseQiita = row => ({
        key: `qiita:${row.id}`, site: 'qiita', id: row.id, url: row.url, title: row.title,
        author: row.user?.id || '', tags: (row.tags || []).map(t => t.name), thumb: row.user?.profile_image_url || ''
    });

    function parseHatenaRss(xml) {
        return [...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map(([, body]) => {
            const pick = tag => decodeXml(body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1]);
            const url = pick('link');
            return {
                key: `hatena:${url}`, site: 'hatena', id: url, url, title: pick('title'), author: '',
                note0: pick('description'),
                tags: [...body.matchAll(/<dc:subject>([\s\S]*?)<\/dc:subject>/g)].map(m => decodeXml(m[1])),
                thumb: '', savedAt: Date.parse(pick('dc:date')) || undefined
            };
        }).filter(i => i.url);
    }

    async function paged(ctx, load, { start = 1, delay = 1000, max = 200 } = {}) {
        for (let page = start; page < start + max; page++) {
            ctx.signal?.throwIfAborted();
            const items = await load(page);
            if (!items.length || await ctx.emit(items)) return;
            await sleep(delay);
        }
    }

    const user = ctx => {
        const name = (ctx.account || '').trim().replace(/^@/, '');
        if (!/^[\w.-]{1,64}$/.test(name)) throw new Error('ユーザー名を入力してください');
        return name;
    };

    const SITES = {
        pixiv: { label: 'pixiv', accountLabel: 'ユーザーID（空欄ならログイン中の自分）', optional: true, sync: syncPixiv },
        github: {
            label: 'GitHub スター', accountLabel: 'ユーザー名',
            sync: ctx => paged(ctx, async page => (await getJson(`https://api.github.com/users/${user(ctx)}/starred?per_page=100&page=${page}`, ctx.signal, { Accept: 'application/vnd.github.star+json' })).map(parseGithub))
        },
        qiita: {
            label: 'Qiita ストック', accountLabel: 'ユーザーID',
            sync: ctx => paged(ctx, async page => (await getJson(`https://qiita.com/api/v2/users/${user(ctx)}/stocks?per_page=100&page=${page}`, ctx.signal)).map(parseQiita), { max: 100 })
        },
        hatena: {
            label: 'はてなブックマーク', accountLabel: 'はてなID',
            sync: ctx => paged(ctx, async page => {
                const res = await fetch(`https://b.hatena.ne.jp/${user(ctx)}/bookmark.rss?page=${page}`, { signal: ctx.signal });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return parseHatenaRss(await res.text());
            })
        }
    };
    // 既存の「いいね」コレクター（chrome.storage に溜まる分）も同じ一覧で扱う
    const LEGACY = { youtube: ['ytLiked', 'YouTube 高評価'], x: ['xLiked', 'X いいね'], nico: ['nicoLiked', 'ニコニコ いいね'] };

    const labelOf = site => SITES[site]?.label || LEGACY[site]?.[1] || site.replace(/^web:/, '');

    /** 同じ項目は更新する。自分で付けた情報と、削除された作品の元の情報は残す */
    async function upsert(items, order = { n: 0 }) {
        let added = 0;
        const merged = [];
        const oldKeys = new Set();
        for (const item of items) {
            const old = await V.get('items', item.key);
            if (!old) added++;
            else oldKeys.add(item.key);
            const keep = old && item.gone;
            merged.push({
                myTags: [], note: '', ...old, ...item,
                title: keep ? old.title : item.title,
                author: keep ? old.author : item.author,
                tags: keep ? old.tags : (item.tags || []),
                thumb: keep ? old.thumb : (item.thumb || old?.thumb || ''),
                savedAt: old?.savedAt || item.savedAt || Date.now() - order.n++,
                unlisted: false
            });
        }
        await V.putMany('items', merged);
        // PE へ: 新しく増えたものだけ(既存分は設定の「今ある分も送る」で)
        root.BmtPeSync?.queueCollectionItems(merged.filter(m => !oldKeys.has(m.key))).catch(() => {});
        return added;
    }

    async function getSettings() {
        return (await chrome.storage.local.get('collections')).collections || {};
    }
    async function setSettings(site, patch) {
        const all = await getSettings();
        all[site] = { ...all[site], ...patch };
        await chrome.storage.local.set({ collections: all });
    }

    /**
     * full=false は新着だけ（既知のページに当たったら止まる）。
     * full=true は全件を見て、サイト側で外されたものに unlisted を付ける。
     */
    async function sync(site, { full = false, signal, tabId, onProgress } = {}) {
        const adapter = SITES[site];
        if (!adapter) throw new Error('未対応のサイトです: ' + site);
        const settings = (await getSettings())[site] || {};
        const existing = (await V.getAll('items')).filter(i => i.site === site);
        // 一度も最後まで取り込めていない間は、途中で打ち切らない
        const incremental = !full && settings.complete;
        const known = new Set(existing.map(i => i.key));
        const seen = new Set();
        const order = { n: 0 };
        let added = 0;
        await adapter.sync({
            account: settings.account, signal, tabId,
            emit: async items => {
                items.forEach(i => seen.add(i.key));
                added += await upsert(items, order);
                onProgress?.(seen.size, added);
                return incremental && items.length > 0 && items.every(i => known.has(i.key));
            }
        });
        if (full) await V.putMany('items', existing.filter(i => !seen.has(i.key)).map(i => ({ ...i, unlisted: true })));
        await setSettings(site, { at: Date.now(), complete: true, error: '' });
        return { seen: seen.size, added };
    }

    /** 自動同期。失敗しても他に影響させず、理由は設定に残す */
    async function autoSync(site, { tabId, minInterval = 6 * 3600000 } = {}) {
        const s = (await getSettings())[site];
        if (!s?.auto || Date.now() - (s.tried || 0) < minInterval) return null;
        await setSettings(site, { tried: Date.now() });
        try { return await sync(site, { tabId }); }
        catch (e) { await setSettings(site, { error: e.message }); return null; }
    }

    /** chrome.storage の「いいね」を items に反映（解除されたものは消す） */
    async function mirrorLegacy() {
        const store = await chrome.storage.local.get(Object.values(LEGACY).map(v => v[0]));
        const all = await V.getAll('items');
        for (const [site, [storageKey]] of Object.entries(LEGACY)) {
            const list = Array.isArray(store[storageKey]) ? store[storageKey] : [];
            const keys = new Set();
            const items = list.map(v => {
                const key = `${site}:${v.id}`;
                keys.add(key);
                return {
                    key, site, id: String(v.id), url: v.url, title: v.title || String(v.id), author: v.channel || '', tags: [],
                    thumb: v.thumb || (site === 'youtube' ? `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg` : ''),
                    savedAt: v.likedAt
                };
            });
            await upsert(items);
            for (const old of all) if (old.site === site && !keys.has(old.key)) await V.del('items', old.key);
        }
    }

    async function remove(item) {
        const legacy = LEGACY[item.site];
        if (legacy) {
            const list = (await chrome.storage.local.get(legacy[0]))[legacy[0]] || [];
            await chrome.storage.local.set({ [legacy[0]]: list.filter(v => String(v.id) !== item.id) });
            await V.del('items', item.key);
        } else if (item.site.startsWith('web:')) {
            await V.del('items', item.key);
        } else {
            // 同期で復活しないように、消さずに隠す
            await V.put('items', { ...item, hidden: true });
        }
    }

    root.BmtCollections = {
        SITES, LEGACY, labelOf, sync, autoSync, upsert, remove, mirrorLegacy, getSettings, setSettings,
        parsePixivWork, parseGithub, parseQiita, parseHatenaRss
    };
})(typeof window !== 'undefined' ? window : globalThis);
