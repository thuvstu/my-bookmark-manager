// サイト訪問記録レコーダー（自前実装 — 履歴APIを使わない）
// 開いたページの URL / ホスト / タイトル / 時刻を background へ送り、
// chrome.storage.local の siteVisits 台帳にローカルのみ保存させる。
// 記録は「記録タブがフォアグラウンドにある間だけ」が対象で、外部送信は一切しない。
// OFF にするとこのスクリプトは一切送信しない（background 側でも二重チェック）。
(() => {
  'use strict';

  let lastUrl = '';
  let lastTitle = '';

  const hostOf = (u) => {
    try { return new URL(u).hostname; } catch { return ''; }
  };

  const report = () => {
    try {
      const url = location.href;
      if (!/^https?:/i.test(url)) return;
      if (url === lastUrl && document.title === lastTitle) return;
      lastUrl = url;
      lastTitle = document.title;

      chrome.storage?.local?.get('siteVisitEnabled', (r) => {
        if (r && r.siteVisitEnabled === false) return;
        chrome.runtime.sendMessage({
          type: 'site-visit',
          visit: { url, host: hostOf(url), title: document.title || '', ts: Date.now() }
        }).catch(() => { /* background 未起動等は無視 */ });
      });
    } catch { /* ignore */ }
  };

  report();

  // SPA遷移・タイトル遅延ロードを拾う（1.5秒間隔で URL/タイトル変化を監視）
  setInterval(report, 1500);

  // 隠れて戻ってきたら念のため最新状態を再記録
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) report();
  });
})();
