// ニコニコ動画 「いいね！」コレクター
// 動画に「いいね！」を付けたら、動画情報（id/タイトル/投稿者/URL/日時）を
// background に送り、chrome.storage.local へ追記保存させる。
// もう一度押して解除したら台帳からも削除されるので、保存データは現在の「いいね！」と一致する。
// 「いいね！」履歴（マイページ → いいね！履歴）では、ポップアップの
// 「📥 既存リストを取り込む」から現在のページ分を一括取り込みできる。
// ※「いいね！」履歴は一般会員は直近50件・プレミアム会員は1600件まで表示される仕様。
// ※ニコニコの DOM は仕様変更が頻繁なため、状態判定は複数条件のフォールバックで持たせてある。
(() => {
  'use strict';

  // 動画IDの形式: sm12345678 / nm123456789 / so・cd・ar・im・ca・co・ap・ow 等（英字+数字）
  const WATCH_RE = /\/watch\/([A-Za-z]{1,4}\d{3,})/;

  const extractWatchId = (href) => {
    const m = String(href || '').match(WATCH_RE);
    return m ? m[1].toLowerCase() : '';
  };

  const getWatchId = () => extractWatchId(location.href);

  const meta = (selector) => document.querySelector(selector)?.getAttribute('content')?.trim() || '';

  const getTitle = () => {
    const og = meta('meta[property="og:title"]');
    if (og) return og;
    const h1 = document.querySelector('h1.video-title, h1[class*="title"], h1');
    const t = (h1?.textContent || '').replace(/\s+/g, ' ').trim();
    if (t && !/^ニコニコ動画/.test(t)) return t;
    return document.title
      .replace(/\s*[-|｜]\s*(ニコニコ動画|niconico)\s*$/i, '')
      .trim();
  };

  const getUploader = () => {
    // 投稿者リンクは /user/<id> へのリンク（複数ある場合は最初に見つかったものを採用）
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

  const getThumbnail = () => meta('meta[property="og:image"]');

  // 「いいね！」ボタン（仕様変更に備えて複数セレクタで拾う）
  const LIKE_SELECTOR =
    'button[aria-label*="いいね"], button[aria-label*="イイネ"], [data-testid*="like" i], button[class*="like" i], button[class*="Like"], .like-button, button[aria-pressed][class*="like" i]';

  // いいね済みの状態かどうか（複数ヒューリスティックのOR）
  const isLiked = (button) => {
    if (!button) return false;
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

  // いいねボタンのクリックを捕捉（イベント委譲で SPA 遷移後も追随）
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.(LIKE_SELECTOR);
    if (!button) return;

    const id = getWatchId();
    if (!id) return;

    const before = isLiked(button);
    const started = Date.now();
    const tick = () => {
      try {
        const now = isLiked(button);
        if (now === true) {
          send('nico-liked', buildVideo(id, getTitle(), getUploader(), { thumb: getThumbnail() }));
          return;
        }
        if (now === false && before === true) {
          send('nico-unliked', { id, url: `https://www.nicovideo.jp/watch/${id}` });
          return;
        }
        if (Date.now() - started > 2500) {
          // 状態が判別できなかった場合は反転として記録する（YT/X版と同じ発想）
          if (before) send('nico-unliked', { id, url: `https://www.nicovideo.jp/watch/${id}` });
          else send('nico-liked', buildVideo(id, getTitle(), getUploader(), { thumb: getThumbnail() }));
          return;
        }
        setTimeout(tick, 300);
      } catch { /* ignore */ }
    };
    setTimeout(tick, 350);
  }, true);

  // 既存「いいね！」履歴ページの一括取り込み（ポップアップから要求される）
  // 目的: ニコニコの履歴は一般50件・プレミアム1600件しか遡れないため、見えている分をローカル台帳へ逃がす。
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // カード（li / .item 等）からタイトルと投稿者を抜く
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

  // ページングボタン（「もっと見る」等）があればクリックして追加読み込み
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

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'nico-collect-page') return false;
    (async () => {
      try {
        const byId = new Map();
        const merge = () => {
          for (const v of collectVisible()) {
            if (!byId.has(v.id)) byId.set(v.id, v);
          }
        };
        merge();

        // 自動スクロール + ページングボタンクリックで読み込み（最大約2分。新規が止まったら終了）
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

        const videos = [...byId.values()];
        if (!videos.length) {
          sendResponse({ ok: false, error: 'このページに動画が見つかりませんでした（マイページ →「いいね！」履歴ページを開いてください）' });
          return;
        }
        const r = await chrome.runtime.sendMessage({ type: 'nico-import', videos });
        sendResponse({ ok: true, imported: videos.length, total: r?.count ?? 0 });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  });
})();
