'use strict';
/* background.js から importScripts される:
 * 履歴の自動保存 / ブックマーク自動スナップショット / クイック保存 / クリップ / 魚拓 / omnibox */

const V = self.BmtVault;
const DEFAULT_PREFS = {
    saveHistory: true,       // 閲覧履歴を無期限に保存
    textBookmarked: true,    // ブックマーク済みページは開いた時に本文を保存
    textAll: false,          // 全閲覧ページの本文を保存
    weeklyFile: true,        // 週1回 ダウンロード/BookmarkSuite/ にHTMLを自動書き出し
    ctrlD: true              // Ctrl+D をこの拡張の保存パネルにする
};
const getPrefs = async () => ({ ...DEFAULT_PREFS, ...(await chrome.storage.local.get('vaultPrefs')).vaultPrefs });

const isWeb = url => /^https?:/i.test(url || '');

// ── 閲覧履歴 ──────────────────────────────────────────────

async function recordHistory({ url, title, visitCount, lastVisitTime }) {
    if (!isWeb(url) || !(await getPrefs()).saveHistory) return;
    const old = await V.get('history', url);
    await V.put('history', {
        url,
        title: title || old?.title || '',
        count: Math.max(visitCount || 0, (old?.count || 0) + 1),
        first: old?.first || lastVisitTime || Date.now(),
        last: lastVisitTime || Date.now()
    });
}

async function importBrowserHistory() {
    const items = await chrome.history.search({ text: '', startTime: 0, maxResults: 100000 });
    const known = new Map((await V.getAll('history')).map(h => [h.url, h]));
    await V.putMany('history', items.filter(i => isWeb(i.url)).map(i => {
        const old = known.get(i.url);
        return {
            url: i.url,
            title: i.title || old?.title || '',
            count: Math.max(i.visitCount || 1, old?.count || 0),
            first: old?.first || i.lastVisitTime,
            last: Math.max(i.lastVisitTime || 0, old?.last || 0)
        };
    }));
    return items.length;
}

chrome.history.onVisited.addListener(item => recordHistory(item).catch(console.warn));

// ── 開いたページの本文保存 ────────────────────────────────

function readPageText() {
    const meta = document.querySelector('meta[name="description"],meta[property="og:description"]');
    const main = document.querySelector('article') || document.querySelector('main') || document.body;
    return {
        title: document.title,
        description: meta?.content || '',
        keywords: [
            ...[...document.querySelectorAll('meta[property="article:tag"],meta[property="video:tag"]')].map(m => m.content),
            ...(document.querySelector('meta[name="keywords"]')?.content || '').split(/[,、]/)
        ].map(k => String(k || '').trim()).filter(k => k && k.length <= 30).slice(0, 15),
        text: (main?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 12000)
    };
}

async function capturePageText(tabId, url) {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: readPageText });
    if (res?.result?.text) await V.put('pages', { url: V.urlKey(url), ...res.result, at: Date.now() });
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
    if (!isWeb(tab.url) || tab.incognito) return;
    try {
        if (info.title) {
            const h = await V.get('history', tab.url);
            if (h) await V.put('history', { ...h, title: info.title });
        }
        if (info.status !== 'complete') return;
        const prefs = await getPrefs();
        if (prefs.textAll || (prefs.textBookmarked && (await chrome.bookmarks.search({ url: tab.url })).length)) {
            await capturePageText(tabId, tab.url);
        }
    } catch (e) { console.debug('page text skipped:', e.message); }
});

// ── 自動スナップショット ──────────────────────────────────

const scheduleSnapshot = () => chrome.alarms.create('vault-snapshot', { delayInMinutes: 1 });
for (const ev of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered']) {
    chrome.bookmarks[ev]?.addListener(scheduleSnapshot);
}

async function writeWeeklyFile() {
    if (!(await getPrefs()).weeklyFile) return;
    const { weeklyFileAt = 0 } = await chrome.storage.local.get('weeklyFileAt');
    if (Date.now() - weeklyFileAt < 7 * 86400000) return;
    const html = V.toNetscapeHtml(await chrome.bookmarks.getTree());
    await chrome.downloads.download({
        url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html),
        filename: `BookmarkSuite/bookmarks_${new Date().toISOString().slice(0, 10)}.html`,
        conflictAction: 'overwrite',
        saveAs: false
    });
    await chrome.storage.local.set({ weeklyFileAt: Date.now(), lastBackupAt: Date.now() });
}

chrome.alarms.onAlarm.addListener(async alarm => {
    try {
        if (alarm.name === 'vault-snapshot') await V.takeSnapshot('変更');
        if (alarm.name === 'vault-daily') { await V.takeSnapshot('定期'); await writeWeeklyFile(); }
    } catch (e) { console.warn('auto backup failed:', e); }
});

async function ensureAlarms() {
    if (!(await chrome.alarms.get('vault-daily'))) {
        await chrome.alarms.create('vault-daily', { delayInMinutes: 2, periodInMinutes: 360 });
    }
}
ensureAlarms();

// ── 魚拓（自己完結HTML） ──────────────────────────────────

/** ページ内で実行: DOM を静的化し、外部アセットはプレースホルダにする */
function serializePage() {
    const assets = [];
    const token = url => {
        let i = assets.indexOf(url);
        if (i < 0) i = assets.push(url) - 1;
        return `__BSASSET${i}__`;
    };
    const absolutize = (css, base) => css.replace(/url\(\s*(['"]?)(?!data:|#)([^'")]+)\1\s*\)/g, (m, q, u) => {
        try { return `url("${new URL(u, base).href}")`; } catch { return m; }
    });
    const liveImages = [...document.images];
    const clone = document.documentElement.cloneNode(true);

    clone.querySelectorAll('img').forEach((img, i) => {
        const src = liveImages[i]?.currentSrc || liveImages[i]?.src;
        img.removeAttribute('srcset');
        img.removeAttribute('loading');
        if (src && !src.startsWith('data:')) img.setAttribute('src', token(src));
    });
    clone.querySelectorAll('script,noscript,iframe,object,embed,source,base,meta[http-equiv],link[rel~="preload"],link[rel~="modulepreload"],link[rel~="prefetch"],#bs-quicksave-host').forEach(e => e.remove());
    clone.querySelectorAll('*').forEach(e => {
        for (const a of [...e.attributes]) if (/^on/i.test(a.name)) e.removeAttribute(a.name);
    });

    // CSS: 読める stylesheet は中身を、読めないものは href を後で取得
    let css = '';
    const remote = [];
    for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) {
        try { css += absolutize([...sheet.cssRules].map(r => r.cssText).join('\n'), sheet.href || location.href) + '\n'; }
        catch { if (sheet.href) remote.push(sheet.href); }
    }
    clone.querySelectorAll('style,link[rel~="stylesheet"]').forEach(e => e.remove());
    clone.querySelectorAll('a[href]').forEach(a => { try { a.setAttribute('href', new URL(a.getAttribute('href'), location.href).href); a.setAttribute('target', '_blank'); } catch {} });

    // フォーム入力値は保存しない（パスワードや個人情報の混入を防ぐ）
    clone.querySelectorAll('input').forEach(i => i.removeAttribute('value'));
    clone.querySelectorAll('textarea').forEach(t => { t.textContent = ''; });

    const head = clone.querySelector('head') || clone.insertBefore(document.createElement('head'), clone.firstChild);
    const metaCharset = document.createElement('meta');
    metaCharset.setAttribute('charset', 'utf-8');
    head.prepend(metaCharset);
    remote.forEach(href => {
        const s = document.createElement('style');
        s.textContent = `/*__BSCSS__${href}*/`;
        head.appendChild(s);
    });
    const style = document.createElement('style');
    style.textContent = css;
    head.appendChild(style);

    return {
        html: '<!DOCTYPE html>\n' + clone.outerHTML,
        assets,
        remote,
        title: document.title,
        url: location.href,
        text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 12000)
    };
}

async function toDataUrl(url, budget) {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'force-cache' });
    const blob = await res.blob();
    if (!res.ok || !/^image\//.test(blob.type) || blob.size > 3e6 || blob.size > budget.left) return null;
    budget.left -= blob.size;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:${blob.type};base64,${btoa(bin)}`;
}

async function archiveTab(tab) {
    if (!isWeb(tab?.url)) throw new Error('このページは魚拓できません');
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: serializePage });
    const page = res.result;
    let html = page.html;

    for (const href of page.remote) {
        let css = '';
        try {
            const r = await fetch(href, { signal: AbortSignal.timeout(8000) });
            if (r.ok) css = (await r.text()).slice(0, 2e6)
                .replace(/url\(\s*(['"]?)(?!data:|#)([^'")]+)\1\s*\)/g, (m, q, u) => `url("${new URL(u, href).href}")`)
                .replace(/<\/style/gi, '<\\/style');
        } catch { /* 取得できないCSSは省く */ }
        html = html.replace(`/*__BSCSS__${href}*/`, () => css);
    }

    const budget = { left: 20e6 };
    const data = [];
    for (let i = 0; i < page.assets.length; i += 6) {
        data.push(...await Promise.all(page.assets.slice(i, i + 6)
            .map(u => toDataUrl(u, budget).catch(() => null))));
    }
    html = html.replace(/__BSASSET(\d+)__/g, (_, i) => data[i] || V.escapeHtml(page.assets[i]));

    let shot = '';
    try { if (tab.active) shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 60 }); }
    catch (e) { console.debug('screenshot skipped:', e.message); }

    const id = await V.put('archives', { url: page.url, title: page.title || page.url, text: page.text, size: html.length, at: Date.now() });
    await V.put('archiveBodies', { id, html, shot });
    return { id, size: html.length };
}

// ── ブックマーク保存 / クリップ ────────────────────────────

async function quickSaveState(url, title) {
    const { links, folders } = V.flattenBookmarks(await chrome.bookmarks.getTree());
    const hit = links.find(l => V.urlKey(l.url) === V.urlKey(url));
    const { lastFolderId } = await chrome.storage.local.get('lastFolderId');
    const tagCount = new Map();
    for (const l of links) for (const t of l.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    const base = hit || { ...V.parseTitle(title), parentId: folders.some(f => f.id === lastFolderId) ? lastFolderId : (await V.getRoots()).bar };
    const key = V.urlKey(url);
    const [page, items, stored] = await Promise.all([V.get('pages', key), V.getAll('items'), chrome.storage.local.get(['tagAlias', 'tagRejected'])]);
    const model = self.BmtTagger.buildModel(links, { userAlias: stored.tagAlias, rejected: stored.tagRejected });
    const suggested = self.BmtTagger.suggestCheap({
        url, title: base.title || title, keywords: page?.keywords,
        siteTags: items.find(i => V.urlKey(i.url) === key)?.tags
    }, model).map(s => s.tag).filter(t => !base.tags.includes(t));
    return {
        ok: true,
        suggested,
        exists: !!hit,
        id: hit?.id,
        title: base.title,
        tags: base.tags,
        rating: base.rating,
        folderId: base.parentId,
        folders: folders.map(f => ({ id: f.id, path: f.path })),
        topTags: [...tagCount].sort((a, b) => b[1] - a[1]).slice(0, 12).map(e => e[0])
    };
}

async function quickSave({ id, url, title, tags, rating, folderId, note }) {
    const full = V.buildTitle(title || url, tags, rating);
    if (id) {
        const [node] = await chrome.bookmarks.get(id);
        await chrome.bookmarks.update(id, { title: full });
        if (folderId && node.parentId !== folderId) await chrome.bookmarks.move(id, { parentId: folderId });
    } else {
        id = (await chrome.bookmarks.create({ parentId: folderId, title: full, url })).id;
    }
    await chrome.storage.local.set({ lastFolderId: folderId });
    if (note) await addClip({ type: 'メモ', url, title, content: note });
    return { ok: true, id };
}

const addClip = ({ type, url, title, content }) =>
    V.put('clips', { type, url: url || '', title: title || url || '', content: String(content || '').slice(0, 100000), at: Date.now() });

async function flash(text, tabId) {
    await chrome.action.setBadgeBackgroundColor({ color: text === '!' ? '#c62828' : '#2e7d32' });
    await chrome.action.setBadgeText({ text, tabId });
    setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }).catch(() => {}), 2500);
}

const openHubTab = (hash = '') => chrome.tabs.create({ url: chrome.runtime.getURL('hub.html') + hash });

// ── サイトのブックマーク/いいねの自動取り込み ──────────────

const C = self.BmtCollections;

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.status === 'complete' && tab.url?.startsWith('https://www.pixiv.net/') && !tab.incognito) {
        C.autoSync('pixiv', { tabId }).catch(console.warn);
    }
});

chrome.alarms.onAlarm.addListener(async alarm => {
    if (alarm.name !== 'vault-daily') return;
    for (const site of ['github', 'qiita', 'hatena']) await C.autoSync(site).catch(console.warn);
});

// ── 右クリックメニュー ────────────────────────────────────

const MENUS = [
    { id: 'bs-save', title: 'ブックマークに保存（タグ・メモ）', contexts: ['page'] },
    { id: 'bs-archive', title: '魚拓を取る（ページを丸ごと保存）', contexts: ['page'] },
    { id: 'bs-clip-text', title: '選択テキストを保存', contexts: ['selection'] },
    { id: 'bs-clip-image', title: 'この画像を保存', contexts: ['image'] },
    { id: 'bs-clip-link', title: 'このリンクを保存', contexts: ['link'] },
    { id: 'bs-hub', title: 'Bookmark Suite を横に開く', contexts: ['page', 'action'] },
    // C26: PE の受信箱へ送る(承認は PE 側で人が行う)
    { id: 'bs-pe-page', title: 'このページを PE に送る', contexts: ['page'] },
    { id: 'bs-pe-link', title: 'このリンクを PE に送る', contexts: ['link'] }
];

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === 'bs-hub') {
        chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.warn); // await より前に呼ぶ
        return;
    }
    try {
        const base = { url: tab?.url, title: tab?.title };
        if (info.menuItemId === 'bs-save') {
            await chrome.tabs.sendMessage(tab.id, { type: 'bs-open-quicksave' });
            return;
        }
        if (info.menuItemId === 'bs-pe-page' || info.menuItemId === 'bs-pe-link') {
            const isLink = info.menuItemId === 'bs-pe-link';
            const n = await BmtPeSync.queueClip({
                url: isLink ? info.linkUrl : tab?.url,
                title: isLink ? (info.linkText || info.linkUrl) : tab?.title,
                note: info.selectionText || null
            });
            await flash(n ? 'PE' : '×', tab.id);
            return;
        }
        if (info.menuItemId === 'bs-archive') { await flash('…', tab.id); await archiveTab(tab); }
        if (info.menuItemId === 'bs-clip-text') await addClip({ ...base, type: 'テキスト', content: info.selectionText });
        if (info.menuItemId === 'bs-clip-link') await addClip({ ...base, type: 'リンク', content: info.linkUrl });
        if (info.menuItemId === 'bs-clip-image') {
            const data = await toDataUrl(info.srcUrl, { left: 5e6 }).catch(() => null);
            await addClip({ ...base, type: '画像', content: data && data.length <= 100000 ? data : info.srcUrl });
            if (data && data.length > 100000) {
                await chrome.downloads.download({ url: info.srcUrl, saveAs: false });
            }
        }
        await flash('✓', tab.id);
    } catch (e) {
        console.warn('menu action failed:', e);
        await flash('!', tab?.id);
        await notify('Bookmark Suite', `保存できませんでした: ${e.message}`);
    }
});

// ── アドレスバー: "b 検索語" ─────────────────────────────

chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
    const q = text.trim().toLowerCase();
    if (!q) return;
    const terms = q.split(/\s+/);
    const match = s => terms.every(t => s.toLowerCase().includes(t));
    const { links } = V.flattenBookmarks(await chrome.bookmarks.getTree());
    const hist = (await V.getAll('history')).sort((a, b) => b.last - a.last);
    const xml = s => V.escapeHtml(s);
    const seen = new Set();
    const out = [];
    for (const [mark, item] of [...links.map(l => ['★', l]), ...hist.map(h => ['履歴', h])]) {
        if (out.length >= 8) break;
        if (seen.has(item.url) || !match(`${item.rawTitle || item.title} ${item.url}`)) continue;
        seen.add(item.url);
        out.push({ content: item.url, description: `${mark} ${xml(item.title || item.url)} <url>${xml(item.url)}</url>` });
    }
    suggest(out);
});

chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
    const url = isWeb(text) ? text : chrome.runtime.getURL('hub.html') + '#q=' + encodeURIComponent(text);
    if (disposition === 'currentTab') await chrome.tabs.update({ url });
    else await chrome.tabs.create({ url, active: disposition === 'newForegroundTab' });
});

// ── ショートカット「このページを保存」──────────────────────
// chrome://extensions/shortcuts で割り当てたキーはページより先に Chrome が受け取るので、ここで同じパネルを開く

chrome.commands.onCommand.addListener(async (command, tab) => {
    if (command !== 'quick-save' || !tab) return;
    try {
        await chrome.tabs.sendMessage(tab.id, { type: 'bs-open-quicksave' });
    } catch {
        // パネルを出せないページ（chrome:// など）は、そのまま保存してバッジで知らせる
        try {
            const state = await quickSaveState(tab.url, tab.title || '');
            if (!state.exists) await chrome.bookmarks.create({ parentId: state.folderId, title: tab.title || tab.url, url: tab.url });
            await flash('✓', tab.id);
        } catch (e) {
            await notify('Bookmark Suite', `保存できませんでした: ${e.message}`);
        }
    }
});

// ── メッセージ ────────────────────────────────────────────

async function handleVaultMessage(message, sender) {
    const fromExtension = sender.url?.startsWith(chrome.runtime.getURL(''));
    // content script からの操作は「そのタブ自身」に限定する
    const url = fromExtension ? message.url : sender.tab?.url;
    switch (message.type) {
        case 'qs-state': return quickSaveState(url, sender.tab?.title || message.title || '');
        case 'qs-save': return quickSave({ ...message.data, url });
        case 'qs-remove': {
            const state = await quickSaveState(url, '');
            if (state.exists) { await V.takeSnapshot('削除前'); await chrome.bookmarks.remove(state.id); }
            return { ok: true };
        }
        case 'qs-archive': return { ok: true, ...await archiveTab(sender.tab) };
        case 'qs-prefs': return { ok: true, prefs: await getPrefs() };
        case 'archive-active': {
            if (!fromExtension) return { ok: false };
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            return { ok: true, ...await archiveTab(tab) };
        }
        case 'import-history':
            return fromExtension ? { ok: true, count: await importBrowserHistory() } : { ok: false };
        case 'open-hub':
            await openHubTab(); return { ok: true };
        default: return fromExtension ? (await handleAutoTagMessage(message)) || {} : {};
    }
}

chrome.runtime.onInstalled.addListener(async () => {
    await chrome.contextMenus.removeAll();
    MENUS.forEach(m => chrome.contextMenus.create(m));
    await chrome.alarms.clear('scheduledBackup'); // 旧「バックアップしてね」通知は廃止
    try {
        await V.takeSnapshot('導入時');
        if (!(await V.count('history'))) await importBrowserHistory();
        // 開いているタブにも Ctrl+D を効かせる（再読み込み不要にする）
        for (const tab of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) {
            chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['quicksave.js'] }).catch(() => {});
        }
    } catch (e) { console.warn('initial setup failed:', e); }
});
