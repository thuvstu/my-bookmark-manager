'use strict';

// ================================================================
// Bookmark Suite – service worker
// ================================================================

importScripts('lib/vault.js', 'lib/topics.js', 'lib/tagger.js', 'lib/automodel.js', 'lib/collections.js', 'bg-vault.js', 'bg-autotag.js', 'lib/pe-sync.js');

const netscapeHead =
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n' +
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n' +
    '<TITLE>Bookmarks</TITLE>\n' +
    '<H1>Bookmarks</H1>\n' +
    '<DL><p>\n';

const escapeText = value => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const notify = async (title, message) => {
    try {
        await chrome.notifications.create({
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title,
            message,
            priority: 1
        });
    } catch (error) {
        console.warn('notify failed:', error);
    }
};

// ── quick backup (bookmarks + reading list → Netscape HTML) ────

async function quickBackup() {
    try {
        const tree = await chrome.bookmarks.getTree();

        let html = netscapeHead;
        let count = 0;

        const walk = node => {
            if (node.url) {
                html +=
                    `        <DT><A HREF="${escapeText(node.url)}" ` +
                    `ADD_DATE="${Math.floor((node.dateAdded || 0) / 1000)}">` +
                    `${escapeText(node.title)}</A>\n`;

                count += 1;
                return;
            }

            html +=
                `    <DT><H3>${escapeText(node.title || 'Folder')}</H3>\n` +
                '    <DL><p>\n';

            for (const child of node.children || []) {
                walk(child);
            }

            html += '    </DL><p>\n';
        };

        for (const child of tree[0]?.children || []) {
            walk(child);
        }

        try {
            const items = await chrome.readingList.query({});

            if (items.length) {
                html += '    <DT><H3>Reading List</H3>\n    <DL><p>\n';

                for (const item of items) {
                    html +=
                        `        <DT><A HREF="${escapeText(item.url)}" ` +
                        `ADD_DATE="${Math.floor((item.creationTime || 0) / 1000)}">` +
                        `${escapeText(item.title)}</A>\n`;

                    count += 1;
                }

                html += '    </DL><p>\n';
            }
        } catch (e) {
            // readingList unavailable – log so failures aren't silent
            console.warn('RL quickBackup query failed:', e?.message || e);
        }

        html += '</DL><p>\n';

        const stamp = new Date()
            .toISOString()
            .slice(0, 19)
            .replace(/[:T]/g, '-');

        await chrome.downloads.download({
            url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html),
            filename: `bookmark_suite_quick_backup_${stamp}.html`,
            saveAs: false,
            conflictAction: 'uniquify'
        });

        await chrome.storage.local.set({ lastBackupAt: Date.now() });

        const settings = await chrome.storage.local.get('cfg-notify');

        if (settings['cfg-notify'] !== false) {
            await notify('Bookmark Suite', `クイックバックアップ完了（${count}件）`);
        }

        await updateStats('bmTotal', count);
    } catch (error) {
        console.error('quickBackup failed:', error);
        await notify('Bookmark Suite', `バックアップ失敗: ${error.message}`);
    }
}

// ── save open tabs into a bookmarks folder ─────────────────────

async function saveOpenTabs() {
    try {
        const tabs = await chrome.tabs.query({ currentWindow: true });

        const targets = tabs.filter(
            tab => tab.url && /^https?:/i.test(tab.url)
        );

        if (!targets.length) {
            await notify('Bookmark Suite', '保存できるタブがありません');
            return;
        }

        const folder = await chrome.bookmarks.create({
            parentId: (await self.BmtVault.getRoots()).other,
            title: `保存したタブ ${new Date().toLocaleString('ja-JP')}`
        });

        let created = 0;

        for (const tab of targets) {
            try {
                await chrome.bookmarks.create({
                    parentId: folder.id,
                    title:
                        (tab.title || tab.url).slice(0, 250),
                    url: tab.url
                });

                created += 1;
            } catch {
                // skip duplicates/errors per tab.
            }
        }

        await notify('Bookmark Suite', `${created}件のタブをブックマークしました`);
        await updateStats('runs', 1);
    } catch (error) {
        console.error('saveOpenTabs failed:', error);
        await notify('Bookmark Suite', `タブ保存失敗: ${error.message}`);
    }
}

chrome.commands?.onCommand.addListener((command, tab) => {
    // sidePanel.open はユーザー操作の直後（await 無し）でないと失敗する
    if (command === 'open-hub' && tab) chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.warn);
});

const openEditor = () => {
    chrome.tabs.create({
        url: chrome.runtime.getURL('index.html')
    });
};

// ── stats helper ───────────────────────────────────────────────

async function updateStat(key, inc) {
    try {
        const { stats } = await chrome.storage.local.get('stats');
        const next = { ...(stats || {}) };

        next[key] = (next[key] || 0) + (inc || 1);
        next.lastRun = Date.now();

        await chrome.storage.local.set({ stats: next });
    } catch {
        // stats are best-effort.
    }
}
const updateStats = updateStat;

// ── keyboard commands ──────────────────────────────────────────

chrome.commands?.onCommand.addListener(command => {
    if (command === 'quick-backup') {
        quickBackup();
    } else if (command === 'save-tabs') {
        saveOpenTabs();
    } else if (command === 'open-editor') {
        openEditor();
    }
});

// ── YouTube 高評価コレクター ──────────────────────────────────
// yt-collector.js から届く「いいね付け/解除」を chrome.storage.local へ追記保存する。
// 「ファイルとして保存」は storage 内データを JSON/HTML でエクスポートする形で実現する。
const YT_LIKED_KEY = 'ytLiked';
const YT_LIKED_LIMIT = 5000;

async function getYtLiked() {
    const { [YT_LIKED_KEY]: list } = await chrome.storage.local.get(YT_LIKED_KEY);
    return Array.isArray(list) ? list : [];
}

async function saveYtLiked(list) {
    // 上限超過時は古いものから切り捨てる
    const capped = list.length > YT_LIKED_LIMIT
        ? list.slice(list.length - YT_LIKED_LIMIT)
        : list;
    await chrome.storage.local.set({ [YT_LIKED_KEY]: capped });
}

async function ytAddLiked(video) {
    if (!video?.id) return { ok: false };
    BmtPeSync.queueLike('youtube', { ...video, url: video.url || '' }).catch(() => {});
    const list = await getYtLiked();
    const existing = list.find(v => v.id === video.id);
    if (existing) {
        existing.title = video.title || existing.title;
        existing.channel = video.channel || existing.channel;
        existing.url = video.url || existing.url;
        existing.likedAt = video.likedAt || Date.now();
    } else {
        list.push({
            id: video.id,
            title: video.title || 'Untitled',
            channel: video.channel || '',
            url: video.url || `https://www.youtube.com/watch?v=${video.id}`,
            likedAt: video.likedAt || Date.now()
        });
    }
    await saveYtLiked(list);
    await updateStat('ytCollected', 0);
    return { ok: true, count: list.length };
}

async function ytRemoveLiked(video) {
    if (!video?.id) return { ok: false };
    const next = (await getYtLiked()).filter(v => v.id !== video.id);
    await saveYtLiked(next);
    return { ok: true, count: next.length };
}

// 既存の高評価リスト等から複数件をまとめて取り込む（重複は統合）
async function ytImportLiked(videos) {
    if (!Array.isArray(videos) || !videos.length) return { ok: false, error: '動画がありません' };
    const list = await getYtLiked();
    const byId = new Map(list.map(v => [v.id, v]));
    let added = 0;
    for (const video of videos) {
        if (!video?.id) continue;
        if (byId.has(video.id)) {
            const e = byId.get(video.id);
            e.title = video.title || e.title;
            e.channel = video.channel || e.channel;
            e.url = video.url || e.url;
        } else {
            byId.set(video.id, {
                id: video.id,
                title: video.title || 'Untitled',
                channel: video.channel || '',
                url: video.url || `https://www.youtube.com/watch?v=${video.id}`,
                likedAt: video.likedAt || Date.now()
            });
            added += 1;
        }
    }
    const next = [...byId.values()];
    await saveYtLiked(next);
    await updateStat('ytCollected', 0);
    return { ok: true, added, count: next.length };
}

// ── X (Twitter) いいねコレクター ──────────────────────────────────
// x-collector.js から届く「いいね付け/解除」を chrome.storage.local へ追記保存する。
// YouTube版（ytLiked）と同構造。JSON/HTML エクスポートはポップアップ側で行う。
const X_LIKED_KEY = 'xLiked';
const X_LIKED_LIMIT = 5000;

async function getXLiked() {
    const { [X_LIKED_KEY]: list } = await chrome.storage.local.get(X_LIKED_KEY);
    return Array.isArray(list) ? list : [];
}

async function saveXLiked(list) {
    // 上限超過時は古いものから切り捨てる
    const capped = list.length > X_LIKED_LIMIT
        ? list.slice(list.length - X_LIKED_LIMIT)
        : list;
    await chrome.storage.local.set({ [X_LIKED_KEY]: capped });
}

async function xAddLiked(post) {
    if (!post?.id) return { ok: false };
    BmtPeSync.queueLike('x', { ...post, url: post.url || '' }).catch(() => {});
    const list = await getXLiked();
    const existing = list.find(v => v.id === post.id);
    if (existing) {
        existing.title = post.title || existing.title;
        existing.channel = post.channel || existing.channel;
        existing.url = post.url || existing.url;
        existing.likedAt = post.likedAt || Date.now();
    } else {
        list.push({
            id: post.id,
            title: post.title || '(本文なし)',
            channel: post.channel || '',
            url: post.url || `https://x.com/i/web/status/${post.id}`,
            likedAt: post.likedAt || Date.now()
        });
    }
    await saveXLiked(list);
    await updateStat('xCollected', 0);
    return { ok: true, count: list.length };
}

async function xRemoveLiked(post) {
    if (!post?.id) return { ok: false };
    const next = (await getXLiked()).filter(v => v.id !== post.id);
    await saveXLiked(next);
    return { ok: true, count: next.length };
}

// 既存の「いいね」ページ等から複数件をまとめて取り込む（重複は統合）
async function xImportLiked(posts) {
    if (!Array.isArray(posts) || !posts.length) return { ok: false, error: 'ポストがありません' };
    const list = await getXLiked();
    const byId = new Map(list.map(v => [v.id, v]));
    let added = 0;
    for (const post of posts) {
        if (!post?.id) continue;
        if (byId.has(post.id)) {
            const e = byId.get(post.id);
            e.title = post.title || e.title;
            e.channel = post.channel || e.channel;
            e.url = post.url || e.url;
        } else {
            byId.set(post.id, {
                id: post.id,
                title: post.title || '(本文なし)',
                channel: post.channel || '',
                url: post.url || `https://x.com/i/web/status/${post.id}`,
                likedAt: post.likedAt || Date.now()
            });
            added += 1;
        }
    }
    const next = [...byId.values()];
    await saveXLiked(next);
    await updateStat('xCollected', 0);
    return { ok: true, added, count: next.length };
}

// ── ニコニコ動画 「いいね！」コレクター ────────────────────────────
// nico-collector.js から届く「いいね！付け/解除」を chrome.storage.local へ追記保存する。
// YouTube版（ytLiked）・X版（xLiked）と同構造。エクスポートはポップアップ側で行う。
const NICO_LIKED_KEY = 'nicoLiked';
const NICO_LIKED_LIMIT = 5000;

async function getNicoLiked() {
    const { [NICO_LIKED_KEY]: list } = await chrome.storage.local.get(NICO_LIKED_KEY);
    return Array.isArray(list) ? list : [];
}

async function saveNicoLiked(list) {
    // 上限超過時は古いものから切り捨てる
    const capped = list.length > NICO_LIKED_LIMIT
        ? list.slice(list.length - NICO_LIKED_LIMIT)
        : list;
    await chrome.storage.local.set({ [NICO_LIKED_KEY]: capped });
}

async function nicoAddLiked(video) {
    if (!video?.id) return { ok: false };
    BmtPeSync.queueLike('niconico', { ...video, url: video.url || '' }).catch(() => {});
    const list = await getNicoLiked();
    const existing = list.find(v => v.id === video.id);
    if (existing) {
        existing.title = video.title || existing.title;
        existing.channel = video.channel || existing.channel;
        existing.url = video.url || existing.url;
        existing.thumb = video.thumb || existing.thumb;
        existing.likedAt = video.likedAt || Date.now();
    } else {
        list.push({
            id: video.id,
            title: video.title || 'Untitled',
            channel: video.channel || '',
            url: video.url || `https://www.nicovideo.jp/watch/${video.id}`,
            thumb: video.thumb || '',
            likedAt: video.likedAt || Date.now()
        });
    }
    await saveNicoLiked(list);
    await updateStat('nicoCollected', 0);
    return { ok: true, count: list.length };
}

async function nicoRemoveLiked(video) {
    if (!video?.id) return { ok: false };
    const next = (await getNicoLiked()).filter(v => v.id !== video.id);
    await saveNicoLiked(next);
    return { ok: true, count: next.length };
}

// 「いいね！」履歴ページ等から複数件をまとめて取り込む（重複は統合）
async function nicoImportLiked(videos) {
    if (!Array.isArray(videos) || !videos.length) return { ok: false, error: '動画がありません' };
    const list = await getNicoLiked();
    const byId = new Map(list.map(v => [v.id, v]));
    let added = 0;
    for (const video of videos) {
        if (!video?.id) continue;
        if (byId.has(video.id)) {
            const e = byId.get(video.id);
            e.title = video.title || e.title;
            e.channel = video.channel || e.channel;
            e.url = video.url || e.url;
            e.thumb = video.thumb || e.thumb;
        } else {
            byId.set(video.id, {
                id: video.id,
                title: video.title || 'Untitled',
                channel: video.channel || '',
                url: video.url || `https://www.nicovideo.jp/watch/${video.id}`,
                thumb: video.thumb || '',
                likedAt: video.likedAt || Date.now()
            });
            added += 1;
        }
    }
    const next = [...byId.values()];
    await saveNicoLiked(next);
    await updateStat('nicoCollected', 0);
    return { ok: true, added, count: next.length };
}

// ── サイト訪問記録（自前実装台帳） ────────────────────────────────
// sitevisit.js から届く訪問を chrome.storage.local の siteVisits へ保存する。
// 履歴API（chrome.history）は使わず、記録はローカルのみ。同じURLの連続記録は60秒以内を1件に畳む。
const SITE_VISITS_KEY = 'siteVisits';
const SITE_VISITS_LIMIT = 5000;
const SITE_VISIT_DEDUPE_MS = 60000;

async function getSiteVisits() {
    const { [SITE_VISITS_KEY]: list } = await chrome.storage.local.get(SITE_VISITS_KEY);
    return Array.isArray(list) ? list : [];
}

async function saveSiteVisits(list) {
    const capped = list.length > SITE_VISITS_LIMIT
        ? list.slice(list.length - SITE_VISITS_LIMIT)
        : list;
    await chrome.storage.local.set({ [SITE_VISITS_KEY]: capped });
}

async function recordSiteVisit(visit) {
    if (!visit?.url || !/^https?:/i.test(visit.url)) return { ok: false };
    const { siteVisitEnabled } = await chrome.storage.local.get('siteVisitEnabled');
    if (siteVisitEnabled === false) return { ok: false, disabled: true };

    const list = await getSiteVisits();
    const now = Date.now();
    const last = list[list.length - 1];
    if (last && last.url === visit.url && now - last.ts < SITE_VISIT_DEDUPE_MS) {
        last.ts = now;
        if (visit.title) last.title = visit.title;
        await saveSiteVisits(list);
        return { ok: true, count: list.length, dedup: true };
    }

    let host = visit.host || '';
    if (!host) {
        try { host = new URL(visit.url).hostname; } catch { host = ''; }
    }
    list.push({ url: visit.url, host, title: String(visit.title || '').slice(0, 300), ts: now });
    await saveSiteVisits(list);
    await updateStat('siteVisits', 1);
    return { ok: true, count: list.length };
}

// P0安全性: localhost / プライベートIP / 内部ホストを厳格に拒否する (SSRF防止)
function isPrivateHost(hostname) {
    const h = String(hostname || '').toLowerCase().trim();
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.intranet') || h.endsWith('.internal') || h.endsWith('.home') || h.endsWith('.lan')) return true;
    if (h === '::1' || h === '[::1]' || h === '0.0.0.0') return true;
    // IPv4 マップド IPv6
    if (h.includes('::ffff:')) {
        const ip = h.split('::ffff:').pop()?.replace(/[\[\]]/g, '');
        if (ip && isPrivateHost(ip)) return true;
    }
    // 標準的なIPv4
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
        const parts = h.split('.').map(Number);
        if (parts.some(n => isNaN(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0) return true;                      // 0.0.0.0/8
        if (a === 10) return true;                     // 10.0.0.0/8
        if (a === 127) return true;                    // 127.0.0.0/8 (loopback)
        if (a === 169 && b === 254) return true;       // 169.254.0.0/16 (link-local)
        if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
        if (a === 192 && b === 168) return true;      // 192.168.0.0/16
        if (a >= 224) return true;                    // Multicast / Reserved
    }
    // IPv6 (保守的にプライベート・リンクローカルを拒否)
    if (h.startsWith('[') || h.includes(':')) {
        const clean = h.replace(/[\[\]]/g, '');
        if (clean === '::' || clean === '::1' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
    }
    return false;
}

// HTML エンティティのデコード（数値実体参照を含む）
function decodeHtmlEntities(str) {
    if (!str) return '';
    return str
        .replace(/&#(\d+);/g, (_, dec) => {
            try { return String.fromCodePoint(Number(dec)); } catch { return ''; }
        })
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
            try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
        })
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Low-bandwidth, user-triggered page metadata fetch. Never crawls in background.
async function fetchBookmarkMetadata(rawUrl) {
    let url;
    try { url = new URL(rawUrl); } catch { throw new Error('URLが不正です'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP(S)以外は取得できません');
    if (isPrivateHost(url.hostname)) throw new Error('ローカル/プライベートホストにはアクセスできません');

    // キャッシュキーは fragment / tracking を除去して正規化
    url.hash = '';
    for (const p of [...url.searchParams.keys()]) {
        if (/^(utm_|gclid|fbclid|mc_|igshid|_ga)/i.test(p)) url.searchParams.delete(p);
    }
    const key = `meta:${url.href}`;
    const cached = await chrome.storage.local.get([key, 'bookmarkMetaCacheIndex']);
    if (cached[key]?.savedAt && Date.now() - cached[key].savedAt < 7 * 86400000) {
        return { ...cached[key], cached: true };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);

    try {
        const response = await fetch(url.href, {
            signal: controller.signal,
            credentials: 'omit',
            cache: 'force-cache',
            redirect: 'follow',
            headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' }
        });

        if (response.url && isPrivateHost(new URL(response.url).hostname)) {
            throw new Error('リダイレクト先がプライベートホストです');
        }

        const type = response.headers.get('content-type') || '';
        if (!response.ok || !/html|xhtml/i.test(type)) {
            throw new Error('HTMLページを取得できません');
        }

        // 文字コード判定（Shift_JIS / EUC-JP / UTF-8）
        let charset = 'utf-8';
        const ctMatch = type.match(/charset=([a-zA-Z0-9_-]+)/i);
        if (ctMatch) charset = ctMatch[1].toLowerCase();

        const reader = response.body?.getReader();
        let bytes = new Uint8Array();
        const MAX_BYTES = 120000; // メタデータ取得には120KBで十分（省通信）

        if (reader) {
            try {
                while (bytes.length < MAX_BYTES) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    const part = value.subarray(0, MAX_BYTES - bytes.length);
                    const joined = new Uint8Array(bytes.length + part.length);
                    joined.set(bytes);
                    joined.set(part, bytes.length);
                    bytes = joined;
                    if (part.length < value.length) {
                        await reader.cancel();
                        break;
                    }
                }
            } catch (readErr) {
                if (bytes.length === 0) throw readErr;
            }
        }

        // HTMLメタから charset を再確認（Shift_JISなどヘッダー未指定の日本語サイト対策）
        let rawHeaderHtml = '';
        try { rawHeaderHtml = new TextDecoder('ascii').decode(bytes.subarray(0, 2048)); } catch {}
        const metaCharset = rawHeaderHtml.match(/<meta[^>]+charset=["']?([a-zA-Z0-9_-]+)/i) ||
                           rawHeaderHtml.match(/<meta[^>]+http-equiv=["']content-type["'][^>]+content=["'][^"']*charset=([a-zA-Z0-9_-]+)/i);
        if (metaCharset && metaCharset[1]) {
            const mc = metaCharset[1].toLowerCase();
            if (['shift_jis', 'sjis', 'euc-jp', 'iso-2022-jp', 'utf-8'].includes(mc)) {
                charset = mc === 'sjis' ? 'shift_jis' : mc;
            }
        }

        let html = '';
        try {
            html = new TextDecoder(charset, { fatal: false }).decode(bytes);
        } catch {
            html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        }

        const extract = (pattern) => {
            const m = html.match(pattern);
            return decodeHtmlEntities(m?.[1] || '').slice(0, 400);
        };

        const pageTitle = extract(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const ogTitle = extract(/<meta[^>]+(?:property|name)=["']og:title["'][^>]+content=["']([^"']*)/i) ||
                        extract(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']og:title/i);
        const description = extract(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)/i) ||
                            extract(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["'](?:description|og:description)/i);
        const keywords = extract(/<meta[^>]+name=["']keywords["'][^>]+content=["']([^"']*)/i);

        const data = {
            title: pageTitle || ogTitle || '',
            description: description || '',
            keywords: keywords || '',
            savedAt: Date.now()
        };

        const index = (cached.bookmarkMetaCacheIndex || []).filter(item => item !== key);
        index.push(key);
        const expired = index.slice(0, Math.max(0, index.length - 200));

        await chrome.storage.local.set({ [key]: data, bookmarkMetaCacheIndex: index.slice(-200) });
        if (expired.length) {
            await chrome.storage.local.remove(expired).catch(() => {});
        }

        return { ...data, cached: false };
    } finally {
        clearTimeout(timer);
    }
}

// ── メタデータ取得 直列キュー（大量選択時の省エネ制御） ─────────────
// エディタ側 BackgroundBatchQueue が 3 並列で msg を送っても、ここで1本に直列化し:
//   ・実ネットワーク通信(キャッシュ未ヒット)は常に1件のみ走る
//   ・非キャッシュ取得後は最低 META_MIN_GAP_MS 間隔、同一ドメインは翌回まで META_DOMAIN_GAP_MS あける
//   ・同一 URL の重複リクエストは同一の実行結果を共有
// キャッシュヒット(7日TTL)は待ち時間ゼロなので、2回目以降の一括分析は高速。
let metaChain = Promise.resolve();
const metaInflight = new Map();
const metaDomainSeen = new Set();
const META_MIN_GAP_MS = 250;
const META_DOMAIN_GAP_MS = 800;

function enqueueBookmarkMetadata(rawUrl) {
    const key = String(rawUrl || '');
    if (metaInflight.has(key)) return metaInflight.get(key);

    const promise = (metaChain = metaChain.then(async () => {
        let host = '';
        try { host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch {}

        let result = null;
        try {
            result = await fetchBookmarkMetadata(rawUrl);
        } catch (e) {
            result = { error: e?.message || String(e) };
        }

        // 実通信が発生した場合だけ間隔を空ける（キャッシュヒットは連続処理OK）
        if (result && !result.cached && !result.error) {
            const hold = metaDomainSeen.has(host) ? META_DOMAIN_GAP_MS : META_MIN_GAP_MS;
            if (host) metaDomainSeen.add(host);
            if (hold > 0) {
                await new Promise(r => setTimeout(r, hold)).catch(() => {});
            }
        }
        return result;
    }));

    metaInflight.set(key, promise);
    const settle = () => metaInflight.delete(key);
    promise.then(settle, settle);
    return promise;
}

// ── messages from popup / pages ────────────────────────────────

/* ═══════════════════════════════════════════════════
   llama.cpp 埋め込みサーバーの起動・停止（Native Messaging: native-host/）
   ═══════════════════════════════════════════════════ */

const LLAMA_HOST = 'com.bookmarksuite.llama';

async function llamaServerControl(message) {
    const action = message?.action;
    if (!['status', 'start', 'stop', 'config'].includes(action)) {
        return { ok: false, error: `不明な操作: ${action}` };
    }
    try {
        const res = await chrome.runtime.sendNativeMessage(LLAMA_HOST, { action, target: message.target === 'chat' ? 'chat' : 'embed' });
        return res || { ok: false, error: 'ホストから応答がありません' };
    } catch (error) {
        const text = error?.message || String(error);
        // 未登録 / 拡張ID不一致は「初回セットアップが必要」として UI に案内させる
        const code = /not found/i.test(text) ? 'host-missing'
            : /forbidden/i.test(text) ? 'host-forbidden'
            : 'host-error';
        return { ok: false, code, error: text, extensionId: chrome.runtime.id };
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
        try {
            switch (message?.type) {
                case 'bookmark-metadata': {
                    const out = await enqueueBookmarkMetadata(message.url);
                    if (out?.error) throw new Error(out.error);
                    sendResponse({ ok: true, metadata: out });
                    break;
                }

                case 'llama-server':
                    // サイト上で動く content script からは操作させない（拡張自身のページのみ）
                    if (!sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) {
                        sendResponse({ ok: false, error: '拡張機能のページからのみ操作できます' });
                        break;
                    }
                    sendResponse(await llamaServerControl(message));
                    break;

                case 'notify':
                    await notify(message.title, message.message);
                    sendResponse({ ok: true });
                    break;

                case 'quick-backup':
                    await quickBackup();
                    sendResponse({ ok: true });
                    break;

                case 'yt-liked':
                    sendResponse(await ytAddLiked(message.video));
                    break;

                case 'yt-unliked':
                    sendResponse(await ytRemoveLiked(message.video));
                    break;

                case 'yt-import':
                    sendResponse(await ytImportLiked(message.videos));
                    break;

                case 'yt-list':
                    sendResponse({ ok: true, videos: await getYtLiked() });
                    break;

                case 'yt-clear':
                    await saveYtLiked([]);
                    sendResponse({ ok: true });
                    break;

                // ── X (Twitter) いいねコレクター ──
                case 'x-liked':
                    sendResponse(await xAddLiked(message.post));
                    break;

                case 'x-unliked':
                    sendResponse(await xRemoveLiked(message.post));
                    break;

                case 'x-import':
                    sendResponse(await xImportLiked(message.posts));
                    break;

                case 'x-list':
                    sendResponse({ ok: true, posts: await getXLiked() });
                    break;

                case 'x-clear':
                    await saveXLiked([]);
                    sendResponse({ ok: true });
                    break;

                // ── ニコニコ動画 「いいね！」コレクター ──
                case 'nico-liked':
                    sendResponse(await nicoAddLiked(message.video));
                    break;

                case 'nico-unliked':
                    sendResponse(await nicoRemoveLiked(message.video));
                    break;

                case 'nico-import':
                    sendResponse(await nicoImportLiked(message.videos));
                    break;

                case 'nico-list':
                    sendResponse({ ok: true, videos: await getNicoLiked() });
                    break;

                case 'nico-clear':
                    await saveNicoLiked([]);
                    sendResponse({ ok: true });
                    break;

                // ── サイト訪問記録（自前台帳） ──
                case 'site-visit':
                    sendResponse(await recordSiteVisit(message.visit));
                    break;

                case 'site-visits-list':
                    sendResponse({ ok: true, visits: await getSiteVisits() });
                    break;

                case 'site-visits-clear':
                    await saveSiteVisits([]);
                    sendResponse({ ok: true });
                    break;

                // ── PersonalEncyclopedia への送信 ──
                case 'pe-enqueue':
                case 'pe-flush':
                case 'pe-status':
                case 'pe-test':
                case 'pe-backfill':
                case 'pe-clip':
                case 'pe-search':
                    sendResponse(await BmtPeSync.handleMessage(message));
                    break;

                default:
                    sendResponse(await handleVaultMessage(message, sender));
                    break;
            }
        } catch (error) {
            sendResponse({ ok: false, error: error.message });
        }
    })();

    return true;
});

// ── first install → open the editor ────────────────────────────

chrome.runtime.onInstalled.addListener(details => {
    if (details.reason === 'install') {
        openEditor();
    }
});
