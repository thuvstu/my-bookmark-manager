// X (Twitter) いいねコレクター
// ポストに「いいね」を付けたら、ポスト情報（id/本文/投稿者/URL/日時）を
// background に送り、chrome.storage.local へ追記保存させる。
// いいねを外したら解除も送るので、保存データは現在の高評価（いいね）と一致する。
// 既存の「いいね」ページ（x.com/<ユーザー名>/likes）では、ポップアップの
// 「📥 既存リストを取り込む」から現在のページ分を一括取り込みできる。
// ※X の仕様で「いいね」一覧（Likes）は本人にしか見えないため、自分の Likes ページから取り込むこと。
(() => {
  'use strict';

  // ポストのパーマリンクは <短縮なし> /ユーザー名/status/数字 の形
  const PERMALINK_RE = /^\/([^/]+)\/status\/(\d+)/;

  const extractPermalink = (href) => {
    const m = String(href || '').match(PERMALINK_RE);
    return m ? { user: m[1], id: m[2] } : null;
  };

  const getStatusIdFromArticle = (article) => {
    // タイムスタンプ（time）がくるまれた a が公式パーマリンクなので最優先で使う
    const timeLink = article?.querySelector('a[href*="/status/"] time')?.closest('a');
    const pl = extractPermalink(timeLink?.getAttribute('href') || '');
    if (pl) return pl;
    for (const a of article?.querySelectorAll?.('a[href*="/status/"]') || []) {
      const pl2 = extractPermalink(a.getAttribute('href'));
      if (pl2) return pl2;
    }
    return null;
  };

  // SPA で要素の差し替えが起きるため、id でポストを探し直す
  const getArticleById = (id) => {
    for (const a of document.querySelectorAll('article[data-testid="tweet"], article')) {
      const pl = getStatusIdFromArticle(a);
      if (pl?.id === id) return a;
    }
    return null;
  };

  const buildPostInfo = (article, id) => {
    const text = (article?.querySelector('[data-testid="tweetText"]')?.innerText || '')
      .replace(/\s+/g, ' ').trim();
    const title = (text.length > 200 ? text.slice(0, 200).trimEnd() + '…' : text) || '(本文なし)';

    // User-Name の innerText は「表示名\n@handle」などの形。安定識別は @handle。
    const rawName = (article?.querySelector('[data-testid="User-Name"]')?.innerText || '').trim();
    const handle = rawName.match(/@[A-Za-z0-9_]+/)?.[0] || '';
    const display = rawName.split('\n').map(s => s.trim()).filter(Boolean).find(s => !s.startsWith('@')) || '';
    const channel = handle && display ? `${handle} (${display})` : (handle || display || rawName.slice(0, 40));

    return {
      id,
      title,
      channel,
      likedAt: Date.now()
    };
  };

  const send = (type, post) => {
    if (!post?.id) return;
    chrome.runtime.sendMessage({ type, post }).catch(() => { /* background 未起動等は無視 */ });
  };

  const addPost = (article, id) => {
    const info = buildPostInfo(article, id);
    const permalink = getStatusIdFromArticle(article);
    info.url = permalink ? `https://x.com/${permalink.user}/status/${permalink.id}`
                         : `https://x.com/i/web/status/${id}`; // 名前変更に影響されない安定URL
    send('x-liked', info);
  };

  // いいねボタンが属するアクションバー（div[role="group"]）。テストIDは like ↔ unlike で切替わる
  const likeGroupOf = (article) => article?.querySelector('div[role="group"]');
  const groupState = (group) => {
    if (group?.querySelector('button[data-testid="unlike"]')) return true;
    if (group?.querySelector('button[data-testid="like"]')) return false;
    return null;
  };

  // いいねボタンのクリックを捕捉（イベント委譲で SPA 遷移後も追随）
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('button[data-testid="like"], button[data-testid="unlike"]');
    if (!button) return;

    const clickedTestId = button.getAttribute('data-testid');
    let article = button.closest?.('article[data-testid="tweet"], article');
    let id = getStatusIdFromArticle(article)?.id || '';
    if (!id) return;

    // 状態反映を確定させるため最大約2.5秒ポーリングして最後の状態で記録する
    const started = Date.now();
    const tick = () => {
      try {
        article = getArticleById(id) || article;
        const group = likeGroupOf(article);
        const state = groupState(group);
        if (state === true) { addPost(article, id); return; }
        if (state === false) {
          const pl = getStatusIdFromArticle(article);
          send('x-unliked', {
            id,
            url: pl ? `https://x.com/${pl.user}/status/${pl.id}` : `https://x.com/i/web/status/${id}`
          });
          return;
        }
        if (Date.now() - started > 2500) {
          // 不明時はクリック直前のテストIDを裏返して判定（like を押したなら liked 扱い）
          if (clickedTestId === 'like') addPost(article, id);
          else send('x-unliked', { id, url: '' });
          return;
        }
        setTimeout(tick, 300);
      } catch { /* ignore */ }
    };
    setTimeout(tick, 350);
  }, true);

  // 既存「いいね」ページ（x.com/<ユーザー名>/likes）の一括取り込み（ポップアップから要求される）
  // 目的: X の Likes は本人にしか見えないので、見えている分をローカル台帳へ逃がす。
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'x-collect-page') return false;
    (async () => {
      try {
        const byId = new Map();
        const merge = () => {
          for (const article of document.querySelectorAll('article[data-testid="tweet"], article')) {
            // 「いいね済」表示（unlike）が出ているポストだけを台帳候補にする。
            // これで Likes ページ以外で実行しても他人の未いいねポストを誤収集しない。
            if (groupState(likeGroupOf(article)) !== true) continue;
            const pl = getStatusIdFromArticle(article);
            if (!pl || byId.has(pl.id)) continue;
            const info = buildPostInfo(article, pl.id);
            info.url = `https://x.com/${pl.user}/status/${pl.id}`;
            byId.set(pl.id, info);
          }
        };
        merge();

        // 自動スクロールで読み込み（最大約2分。新規が止まったら終了）
        let noNewStreak = 0;
        for (let step = 0; step < 150 && noNewStreak < 6; step++) {
          const prev = byId.size;
          window.scrollTo(0, document.documentElement.scrollHeight);
          await sleep(800);
          merge();
          noNewStreak = byId.size === prev ? noNewStreak + 1 : 0;
        }
        window.scrollTo(0, 0);

        const posts = [...byId.values()];
        if (!posts.length) {
          sendResponse({ ok: false, error: 'このページにポストが見つかりませんでした（自分の「いいね」ページ x.com/<ユーザー名>/likes を開いてください）' });
          return;
        }
        const r = await chrome.runtime.sendMessage({ type: 'x-import', posts });
        sendResponse({ ok: true, imported: posts.length, total: r?.count ?? 0 });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  });
})();
