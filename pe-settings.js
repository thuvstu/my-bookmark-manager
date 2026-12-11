// ポップアップの「PersonalEncyclopedia に送る」パネル
(() => {
    'use strict';
    const $ = id => document.getElementById(id);
    if (!$('pe-enabled')) return;
    const KEY = 'peSync';
    const send = type => chrome.runtime.sendMessage({ type });

    const showStatus = async (prefix = '') => {
        const s = await send('pe-status');
        const when = t => (t ? new Date(t).toLocaleString() : '-');
        const err = s.lastError ? ` / 失敗: ${s.lastError}(${when(s.lastErrorAt)})` : '';
        $('pe-status').textContent = `${prefix}送信待ち: 検索 ${s.waitingSearches} 件・ページ ${s.waitingPages} 件 / 最後に送れた: ${when(s.lastOkAt)}${err}`;
    };

    const load = async () => {
        const cfg = (await chrome.storage.local.get(KEY))[KEY] || {};
        $('pe-enabled').checked = !!cfg.enabled;
        $('pe-host').value = cfg.host || '';
        $('pe-port').value = cfg.port || 8080;
        $('pe-token').value = cfg.token || '';
        for (const i of document.querySelectorAll('#pe-kinds input')) i.checked = (cfg.kinds || {})[i.dataset.kind] !== false;
        await showStatus();
    };

    // C27: 種類ごとのオンオフ(lib/pe-sync.js の kindOn と同じ名前)
    const KINDS = [['search', 'Google 検索'], ['bookmark', 'ブックマーク'], ['clip', '右クリックで送る'],
        ['youtube', 'YouTube'], ['x', 'X'], ['niconico', 'ニコニコ'], ['pixiv', 'pixiv'],
        ['github', 'GitHub スター'], ['qiita', 'Qiita'], ['hatena', 'はてブ']];
    const kindsBox = $('pe-kinds');
    if (kindsBox) {
        for (const [k, label] of KINDS) {
            const l = document.createElement('label');
            l.className = 'chk-label';
            l.innerHTML = `<input type="checkbox" data-kind="${k}"> ${label}`;
            kindsBox.appendChild(l);
        }
    }
    const readKinds = () => Object.fromEntries([...document.querySelectorAll('#pe-kinds input')].map(i => [i.dataset.kind, i.checked]));

    const save = async () => {
        const prev = (await chrome.storage.local.get(KEY))[KEY] || {};
        await chrome.storage.local.set({
            [KEY]: {
                ...prev,
                kinds: readKinds(),
                enabled: $('pe-enabled').checked,
                host: $('pe-host').value.trim(),
                port: Number($('pe-port').value) || 8080,
                token: $('pe-token').value.trim()
            }
        });
    };

    for (const id of ['pe-enabled', 'pe-host', 'pe-port', 'pe-token']) $(id).addEventListener('change', save);
    kindsBox?.addEventListener('change', save);

    $('pe-test').addEventListener('click', async () => {
        await save();
        const r = await send('pe-test');
        $('pe-status').textContent = r.ok ? '接続できました' : `接続できません: ${r.error}`;
    });
    $('pe-flush').addEventListener('click', async () => {
        await save();
        const r = await send('pe-flush');
        await showStatus(r.ok ? `${r.sent} 件送りました。` : '');
    });
    $('pe-backfill').addEventListener('click', async () => {
        const r = await send('pe-backfill');
        await showStatus(r.ok ? `${r.queued} 件を送信待ちに入れました。` : `失敗: ${r.error} `);
    });

    load();
})();
