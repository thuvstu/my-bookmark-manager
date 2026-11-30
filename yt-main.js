// YouTube / YouTube Music 高評価API の傍受（MAIN ワールド）
// ページ文脈で innertube の
//   POST /youtubei/v1/like/like        （高評価）
//   POST /youtubei/v1/like/removelike  （高評価・低評価の解除）
//   POST /youtubei/v1/like/dislike     （低評価 = 高評価も外れる）
// の成功を検知し、ISOLATED ワールドの yt-collector.js へ window.postMessage で通知する。
// ボタンの DOM / aria-label（「いいね」→「高く評価」等）の変更に左右されない記録経路。
(() => {
  'use strict';
  if (window.__ytMainInstalled) return;
  window.__ytMainInstalled = true;

  const LIKE_RE = /\/youtubei\/v1\/like\/(like|removelike|dislike)\b/;

  const urlOf = (input) => {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return input?.url || String(input || '');
  };

  const videoIdFromBody = (text) => {
    try {
      const j = JSON.parse(text);
      return j?.target?.videoId || '';
    } catch {
      const m = String(text || '').match(/"videoId"\s*:\s*"([\w-]{6,20})"/);
      return m ? m[1] : '';
    }
  };

  const report = (action, videoId) => {
    const kind = action === 'like' ? 'like' : 'unlike';
    try { window.postMessage({ source: 'yt-collector', kind, videoId: videoId || '' }, '*'); } catch { /* ignore */ }
  };

  window.addEventListener('message', (e) => {
    if (e?.data?.source === 'yt-collector' && e.data.kind === 'ping') {
      try { window.postMessage({ source: 'yt-collector', kind: 'pong' }, '*'); } catch { /* ignore */ }
    }
  });

  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const [input, init] = args;
      const urlStr = urlOf(input);
      const m = urlStr.match(LIKE_RE);
      if (!m) return origFetch.apply(this, args);

      // body は init か Request から取る（Request は消費前に clone）
      let bodyP;
      if (typeof init?.body === 'string') bodyP = Promise.resolve(init.body);
      else if (input instanceof Request) bodyP = input.clone().text().catch(() => '');
      else bodyP = Promise.resolve('');

      const p = origFetch.apply(this, args);
      p.then(async (res) => {
        if (!res?.ok) return;
        report(m[1], videoIdFromBody(await bodyP));
      }).catch(() => { /* ignore */ });
      return p;
    };
  }

  if (typeof XMLHttpRequest !== 'undefined') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__ytUrl = urlOf(url);
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (body) {
      const m = String(this.__ytUrl || '').match(LIKE_RE);
      if (m) {
        this.addEventListener('load', () => {
          if (this.status >= 200 && this.status < 300) report(m[1], videoIdFromBody(typeof body === 'string' ? body : ''));
        });
      }
      return origSend.call(this, body);
    };
  }
})();
