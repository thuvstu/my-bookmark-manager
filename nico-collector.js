// ニコニコ動画 「いいね！」コレクター
// 記録経路（優先度順）:
//   1. nico-main.js(MAINワールド) が nvapi の like/unlike API 呼び出し
//      (POST/DELETE /v1/users/me/likes/items) を傍受 → window.postMessage
//      → DOM に依存しない最も堅い経路。
//   2. いいねボタンの DOM クリック（フォールバック。セレクタは複数条件で拾う）。
// 取り込み経路:
//   1. いいね履歴API GET /v1/users/me/likes（ページ内 fetch＝ログインCookieで実行）
//   2. 失敗時は「いいね！」履歴ページの DOM スキャンにフォールバック。
// ※「いいね！」履歴は一般会員は直近50件・プレミアム会員は1600件まで表示される仕様。
// ※ニコニコの DOM は仕様変更が頻繁なため、状態判定は複数条件のフォールバックで持たせてある。
(() => {
  'use strict';

  // 動画IDの形式: sm12345678 / nm123456789 / so・cd・ar・im・ca・co 等（英字+数字。sm9 のような短いIDも拾う）
  const WATCH_RE = /\/watch\/([A-Za-z]+\d+)/;

  const extractWatchId = (href) => {
    const m = String(href || '').match(WATCH_RE);
    return m ? m[1].toLowerCase() : '';
  };

  const currentWatchId = () => extractWatchId(location.href);

  // SSR済みの JSON-LD から投稿者名を抜く（DOM に依存しない堅い経路）
  const ldVideo = () => {
    try {
      for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
        const j = JSON.parse(s.textContent || 'null');
        const candidates = Array.isArray(j) ? j : (j?.['@graph'] || [j]);
        for (const c of candidates) {
          if (c && (c['@type'] === 'VideoObject' || c.author || c.name)) return c;
        }
      }
    } catch { /* ignore */ }
    return null;
  };

  const ogTitle = () => document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim() || '';
  const ogImage = () => document.querySelector('meta[property="og:image"]')?.getAttribute('content')?.trim() || '';

  const getTitle = () => {
    const t = ogTitle();
    if (t) return t;
    const h1 = document.querySelector('h1.video-title, h1[class*="title"], h1');
    const h = (h1?.textContent || '').replace(/\s+/g, ' ').trim();
    if (h && !/^ニコニコ動画/.test(h)) return h;
    return ldVideo()?.name ||
      document.title.replace(/\s*[-|｜]\s*(ニコニコ動画|niconico)\s*$/i, '').trim();
  };

  const getUploader = () => {
    const ld = ldVideo();
    const name = ld?.author?.name || ld?.author?.nickname;
    if (name) return String(name).trim();
    // DOM フォールバック: 投稿者リンクは /user/<id> へのリンク
    for (const sel of [
      '[data-testid="uploader"] a',
      '.video-uploader a',
      '.watch-uploader a',
      '.uploader a',
      'a[href*="/user/"]'
    ]) {
      for (const a of document.querySelectorAll(sel)) {
        const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && t.length <= 60) return t;
      }
    }
    return '';
  };

  const buildVideo = (id, title, channel, extra = {}) => ({
    id,
    title: (title || '').replace(/\s+/g, ' ').trim() || id,
    channel: channel || '',
    url: `https://www.nicovideo.jp/watch/${id}`,
    likedAt: Date.now(),
    ...extra
  });

  const send = (type, video) => {
    if (!video?.id) return;
    chrome.runtime.sendMessage({ type, video }).catch(() => { /* background 未起動等は無視 */ });
  };

  const sendCurrent = (id) => {
    const t = getTitle();
    send('nico-liked', buildVideo(id, t || id, getUploader(), { thumb: ogImage() }));
  };

  let lastApiAt = 0;

  // ── 経路1: MAINワールド傍受（nico-main.js からの通知） ──────────
  window.addEventListener('message', (e) => {
    const d = e?.data;
    if (!d || d.source !== 'nico-collector') return;
    const id = String(d.videoId || '').toLowerCase();
    if (!id) return;
    lastApiAt = Date.now();
    if (d.kind === 'like') {
      if (id === currentWatchId()) sendCurrent(id);
      else send('nico-liked', buildVideo(id, id, ''));
    } else if (d.kind === 'unlike') {
      send('nico-unliked', { id, url: `https://www.nicovideo.jp/watch/${id}` });
    }
  });

  // ── 経路2: DOMクリック（フォールバック） ────────────────────────
  const LIKE_SELECTOR = [
    'button[data-element-name="like"]',
    'button[aria-label*="いいね"], [role="button"][aria-label*="いいね"]',
    '[data-testid*="like" i], [class*="like" i], [class*="Like"]',
    'button[aria-label*="イイネ"], [aria-label*="イイネ"]'
  ].join(', ');

  // 現行UI: <button data-element-name="like" data-element-params='{"current":true}'>
  const likeButtonNow = () => document.querySelector('button[data-element-name="like"]');
  const paramsState = (button) => {
    try {
      const p = JSON.parse(button?.getAttribute?.('data-element-params') || 'null');
      if (p && typeof p.current === 'boolean') return p.current;
    } catch { /* ignore */ }
    return null;
  };

  const isLiked = (button) => {
    if (!button) return false;
    const ps = paramsState(button);
    if (ps !== null) return ps;
    if (button.getAttribute?.('aria-pressed') === 'true') return true;
    const label = button.getAttribute?.('aria-label') || '';
    if (/解除|取り消し|いいね済/.test(label)) return true;
    const state = button.getAttribute?.('data-state') || button.getAttribute?.('data-liked') || '';
    if (/^(liked|true|on|active|done)$/i.test(state)) return true;
    const cls = button.classList;
    if (cls) {
      for (const c of ['liked', 'is-liked', 'is-active', 'active', 'on', 'is-on']) {
        if (cls.contains(c)) return true;
      }
      if ([...cls].some(c => /like/i.test(c) && /(liked|active|on|done)/i.test(c))) return true;
    }
    return false;
  };

  document.addEventListener('click', (event) => {
    const button = event.target.closest?.(LIKE_SELECTOR);
    if (!button) return;

    const id = currentWatchId();
    if (!id) return;

    const before = isLiked(button);
    const started = Date.now();
    const clickedAt = Date.now();
    const tick = () => {
      try {
        if (lastApiAt >= clickedAt) return; // API 傍受で確定済み
        const fresh = (button.isConnected ? button : null) || likeButtonNow() || button;
        const now = isLiked(fresh);
        if (now === true && before !== true) { sendCurrent(id); return; }
        if (now === false && before === true) {
          send('nico-unliked', { id, url: `https://www.nicovideo.jp/watch/${id}` });
          return;
        }
        if (Date.now() - started > 2500) {
          // 状態が判別できなかった場合は反転として記録する（YT/X版と同じ発想）
          if (before) send('nico-unliked', { id, url: `https://www.nicovideo.jp/watch/${id}` });
          else sendCurrent(id);
          return;
        }
        setTimeout(tick, 300);
      } catch { /* ignore */ }
    };
    setTimeout(tick, 350);
  }, true);

  // ── 取り込み: いいね履歴API（主） + DOMスキャン（従） ─────────────
  const NVAPI_BASE = 'https://nvapi.nicovideo.jp';
  const API_HEADERS = {
    'X-Frontend-Id': '6',
    'X-Frontend-Version': '0',
    'X-Request-With': 'https://www.nicovideo.jp'
  };

  const fetchLikedPage = async (page, pageSize = 100) => {
    const res = await fetch(`${NVAPI_BASE}/v1/users/me/likes?page=${page}&pageSize=${pageSize}`, {
      headers: API_HEADERS,
      credentials: 'include'
    });
    if (res.status === 401) throw new Error('ログインしていません（ニコニコにログインしてから試してください）');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const normalizeLikedJson = (json) => {
    const data = json?.data || json || {};
    const items = data.items || data.likes?.items || [];
    const videos = [];
    for (const item of items) {
      const v = item?.video || item || {};
      const id = String(v.id || '').toLowerCase();
      if (!id) continue;
      videos.push(buildVideo(id,
        v.title || v.summary?.title || id,
        v.owner?.name || v.channel?.name || '',
        {
          likedAt: item.likedAt ? (Date.parse(item.likedAt) || Date.now()) : Date.now(),
          thumb: v.thumbnail?.normal || v.thumbnail?.large || ''
        }));
    }
    const hasNext = data.summary?.hasNext ?? data.hasNext ?? (items.length > 0);
    return { videos, hasNext };
  };

  const importFromApi = async () => {
    const all = [];
    const byId = new Map();
    for (let page = 1; page <= 20; page++) {
      const json = await fetchLikedPage(page, 100);
      const { videos, hasNext } = normalizeLikedJson(json);
      if (!videos.length) break;
      for (const v of videos) if (!byId.has(v.id)) byId.set(v.id, v);
      if (!hasNext) break;
    }
    return [...byId.values()];
  };

  // DOM フォールバック（いいね！履歴ページをスクロールして拾う）
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  const cardInfo = (anchor) => {
    const card = anchor.closest('li, .item, .card, article, .video-card') || anchor.parentElement;
    let title = '';
    let channel = '';
    if (card) {
      title = card.querySelector('.title, .video-title, h3, h4, .txt')?.textContent || '';
      channel = card.querySelector('a[href*="/user/"]')?.textContent || '';
    }
    title = (title || anchor.textContent || anchor.getAttribute('title') || anchor.querySelector('img')?.getAttribute('alt') || '')
      .replace(/\s+/g, ' ').trim();
    return { title, channel: (channel || '').replace(/\s+/g, ' ').trim() };
  };

  const collectVisible = () => {
    const found = [];
    for (const a of document.querySelectorAll('a[href*="/watch/"]')) {
      const id = extractWatchId(a.getAttribute('href') || '');
      if (!id) continue;
      const { title, channel } = cardInfo(a);
      found.push(buildVideo(id, title, channel));
    }
    return found;
  };

  const clickMoreIfAny = () => {
    for (const b of document.querySelectorAll('button, a')) {
      const t = (b.textContent || '').replace(/\s+/g, '');
      if (/もっと見る|さらに読み込む|続きを読み込む|次のページ/.test(t)) {
        b.click();
        return true;
      }
    }
    return false;
  };

  const importFromDom = async () => {
    const byId = new Map();
    const merge = () => {
      for (const v of collectVisible()) {
        if (!byId.has(v.id)) byId.set(v.id, v);
      }
    };
    merge();
    let noNewStreak = 0;
    for (let step = 0; step < 150 && noNewStreak < 6; step++) {
      const prev = byId.size;
      window.scrollTo(0, document.documentElement.scrollHeight);
      clickMoreIfAny();
      await sleep(800);
      merge();
      noNewStreak = byId.size === prev ? noNewStreak + 1 : 0;
    }
    window.scrollTo(0, 0);
    return [...byId.values()];
  };

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'nico-collect-page') return false;
    (async () => {
      try {
        let videos = [];
        let via = 'API';
        try {
          videos = await importFromApi();
        } catch (apiErr) {
          via = 'DOM';
          videos = await importFromDom();
          if (!videos.length) throw apiErr;
        }
        if (!videos.length) {
          sendResponse({ ok: false, error: 'いいねが見つかりませんでした（ログイン済みか、「いいね！」履歴ページを開いているか確認してください）' });
          return;
        }
        const r = await chrome.runtime.sendMessage({ type: 'nico-import', videos });
        sendResponse({ ok: true, imported: videos.length, total: r?.count ?? 0, via });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  });

  // 診断（ポップアップの「🔍 診断」ボタン用）
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'nico-diagnose') return false;
    (async () => {
      const report = { ok: true, url: location.href, watchId: currentWatchId() };
      // MAIN ワールド到達性（ping/pong の往復で確認）
      report.mainWorld = await new Promise((resolve) => {
        const onMsg = (e) => {
          if (e?.data?.source === 'nico-collector' && e.data.kind === 'pong') {
            window.removeEventListener('message', onMsg);
            resolve(true);
          }
        };
        window.addEventListener('message', onMsg);
        try { window.postMessage({ source: 'nico-collector', kind: 'ping' }, '*'); } catch { resolve(false); }
        setTimeout(() => { window.removeEventListener('message', onMsg); resolve(false); }, 800);
      });
      report.domLikeButtons = document.querySelectorAll(LIKE_SELECTOR).length;
      report.jsonLdAuthor = ldVideo()?.author?.name || '';
      try {
        const json = await fetchLikedPage(1, 1);
        const { videos } = normalizeLikedJson(json);
        report.api = 'ok（ログイン済み）';
        report.apiSampleCount = videos.length;
      } catch (e) {
        report.api = 'error: ' + e.message;
      }
      report.verdict = report.api.startsWith('ok')
        ? '👍 API経路が使えます。いいね！を押すと MAIN 傍受で記録され、取り込みも API で取得できます。'
        : (report.mainWorld
            ? '⚠️ APIは未ログイン等のようです（メッセージ参照）。いいね！の記録は MAIN 傍受で動くはずです。'
            : '✋ MAIN 傍受に届いていません。拡張を再読み込みしてページを再読込してください。');
      sendResponse(report);
    })().catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  });
})();
