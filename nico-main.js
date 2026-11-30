// ニコニコ動画 いいねAPI の傍受（MAIN ワールド）
// ページ文脈で走るこのスクリプトが、nvapi の
//   POST   /v1/users/me/likes/items?videoId=...   （いいね！）
//   DELETE /v1/users/me/likes/items?videoId=...   （解除）
// の成否を検知し、ISOLATED ワールドの nico-collector.js へ window.postMessage で通知する。
// React の DOM 変更に強い記録経路（DOMクリック検知のフォールバックと併用）。
// NOTE: MAIN と ISOLATED は window が別オブジェクトなので、状態共有は postMessage のみ。
(() => {
  'use strict';
  if (window.__nicoMainInstalled) return;
  window.__nicoMainInstalled = true;

  const LIKE_PATH = '/v1/users/me/likes/items';
  const NVAPI_RE = /nvapi\.nicovideo\.jp/;

  // 診断用 ping/pong（ISOLATED から到達性を確認できる）
  window.addEventListener('message', (e) => {
    if (e?.data?.source === 'nico-collector' && e.data.kind === 'ping') {
      try { window.postMessage({ source: 'nico-collector', kind: 'pong' }, '*'); } catch { /* ignore */ }
    }
  });

  const extractVideoId = (urlStr, init, input) => {
    // 1) URL クエリ ?videoId=sm123
    try {
      const u = new URL(urlStr, location.href);
      const v = u.searchParams.get('videoId') || u.searchParams.get('itemId') || u.searchParams.get('id');
      if (v) return v.toLowerCase();
    } catch { /* ignore */ }
    // 2) body（JSON / form / URLSearchParams）
    const body = init?.body ?? (typeof input === 'object' ? input?.body : null);
    try {
      if (typeof body === 'string') {
        const t = body.trim();
        if (t.startsWith('{')) {
          const j = JSON.parse(t);
          const v = j.videoId || j.itemId || j.id;
          if (v) return String(v).toLowerCase();
        } else {
          const p = new URLSearchParams(t);
          const v = p.get('videoId') || p.get('itemId');
          if (v) return v.toLowerCase();
        }
      } else if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        const v = body.get('videoId') || body.get('itemId');
        if (v) return v.toLowerCase();
      }
    } catch { /* ignore */ }
    return '';
  };

  const report = (kind, videoId) => {
    if (!videoId) return;
    try { window.postMessage({ source: 'nico-collector', kind, videoId }, '*'); } catch { /* ignore */ }
  };

  const handle = (urlStr, method, videoId, status) => {
    if (typeof urlStr !== 'string') return;
    if (!NVAPI_RE.test(urlStr) || !urlStr.includes(LIKE_PATH)) return;
    if (!(status >= 200 && status < 300)) return;
    const m = String(method || '').toUpperCase();
    if (m === 'POST' || m === 'PUT') report('like', videoId);
    else if (m === 'DELETE') report('unlike', videoId);
  };

  // fetch ラッパー
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const [input, init] = args;
      // ニコニコは fetch(new URL(...), init) と URL オブジェクトで呼ぶので String() 化が必須
      const urlStr = typeof input === 'string' ? input
        : (input instanceof URL ? input.href : (input?.url || String(input || '')));
      const method = init?.method || (typeof input === 'object' ? input?.method : undefined) || 'GET';
      const p = origFetch.apply(this, args);
      if (typeof urlStr === 'string' && NVAPI_RE.test(urlStr) && urlStr.includes(LIKE_PATH)) {
        const videoId = extractVideoId(urlStr, init, input);
        p.then(res => handle(urlStr, method, videoId, res?.status || 0)).catch(() => { /* ignore */ });
      }
      return p;
    };
  }

  // XMLHttpRequest ラッパー
  if (typeof XMLHttpRequest !== 'undefined') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__nicoMethod = method;
      this.__nicoUrl = String(url?.href || url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (body) {
      const urlStr = this.__nicoUrl || '';
      if (NVAPI_RE.test(urlStr) && urlStr.includes(LIKE_PATH)) {
        const videoId = extractVideoId(urlStr, { body }, undefined);
        const method = this.__nicoMethod || 'GET';
        this.addEventListener('load', () => handle(urlStr, method, videoId, this.status));
      }
      return origSend.call(this, body);
    };
  }
})();
