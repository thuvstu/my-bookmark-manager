/* Ctrl+D（Mac は ⌘D）を Chrome 標準の代わりに自前の保存パネルにする content script。
 * chrome:// ページ・新しいタブ・ウェブストア・PDF表示・アドレスバー入力中は Chrome の仕様で効かない。 */
(() => {
    'use strict';
    if (window.__bsQuickSave) return;
    window.__bsQuickSave = true;

    let host = null;
    let enabled = true;
    const readPrefs = () => chrome.storage.local.get('vaultPrefs')
        .then(r => { enabled = r.vaultPrefs?.ctrlD !== false; }).catch(() => {});
    readPrefs();
    chrome.storage.onChanged.addListener(c => { if (c.vaultPrefs) readPrefs(); });

    const send = msg => chrome.runtime.sendMessage(msg);
    const close = () => { host?.remove(); host = null; };

    window.addEventListener('keydown', e => {
        if (!e.isTrusted || !enabled || e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey) || e.code !== 'KeyD') return;
        if (!chrome.runtime?.id) return; // 拡張の再読み込み後の残骸は何もしない
        e.preventDefault();
        e.stopImmediatePropagation();
        host ? close() : open();
    }, true);

    chrome.runtime.onMessage.addListener((msg, sender, reply) => {
        if (msg?.type !== 'bs-open-quicksave') return;
        host ? close() : open();
        reply({ ok: true });
    });

    async function open() {
        const state = await send({ type: 'qs-state', title: document.title });
        if (!state?.ok || host) return;

        host = document.createElement('div');
        host.id = 'bs-quicksave-host';
        host.style.cssText = 'all:initial;position:fixed;top:12px;right:12px;z-index:2147483647';
        const root = host.attachShadow({ mode: 'closed' });
        root.innerHTML = `
            <style>
                *{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}
                form{width:340px;background:#fff;color:#1f2328;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.25);padding:12px;display:grid;gap:8px}
                input,select,textarea{width:100%;padding:6px 8px;border:1px solid #d0d7de;border-radius:6px;background:#fff;color:#1f2328}
                label{display:grid;gap:3px;color:#59636e;font-size:11px}
                button{padding:6px 10px;border:1px solid #d0d7de;border-radius:6px;background:#f6f8fa;color:#1f2328;cursor:pointer}
                .primary{background:#0969da;border-color:#0969da;color:#fff}
                .row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
                .chip{padding:2px 7px;border-radius:99px;font-size:11px}
                .star{border:0;background:none;padding:0 2px;font-size:18px;color:#c9a100}
                b{font-weight:600}
            </style>
            <form>
                <div class="row"><b>${state.exists ? '保存済み — 編集' : 'ブックマークに保存'}</b><span style="flex:1"></span><button type="button" id="x">✕</button></div>
                <label>名前<input id="title"></label>
                <label>フォルダ<input id="ffilter" placeholder="フォルダを絞り込み…"><select id="folder"></select></label>
                <label>タグ（スペース区切り）<input id="tags"></label>
                <div class="row" id="chips"></div>
                <div class="row" id="stars"></div>
                <label>メモ（任意）<textarea id="note" rows="2"></textarea></label>
                <div class="row">
                    <button class="primary" type="submit">保存 (Enter)</button>
                    <button type="button" id="arch">魚拓も取る</button>
                    ${state.exists ? '<button type="button" id="del">削除</button>' : ''}
                </div>
                <div id="msg"></div>
            </form>`;
        const $ = id => root.getElementById(id);
        $('title').value = state.title;
        $('tags').value = state.tags.join(' ');

        const fillFolders = () => {
            const q = $('ffilter').value.toLowerCase();
            const current = $('folder').value || state.folderId;
            $('folder').replaceChildren(...state.folders
                .filter(f => f.path.toLowerCase().includes(q))
                .map(f => new Option(f.path, f.id)));
            if ([...$('folder').options].some(o => o.value === current)) $('folder').value = current;
        };
        fillFolders();
        $('ffilter').addEventListener('input', fillFolders);

        // このページ向けの候補（＋付き）を先に、よく使うタグを後に並べる
        const suggested = state.suggested || [];
        for (const tag of [...suggested, ...state.topTags.filter(t => !suggested.includes(t))].slice(0, 16)) {
            const b = Object.assign(document.createElement('button'), { type: 'button', className: 'chip', textContent: suggested.includes(tag) ? '＋' + tag : tag });
            b.addEventListener('click', () => {
                const tags = new Set($('tags').value.split(/\s+/).filter(Boolean));
                tags.has(tag) ? tags.delete(tag) : tags.add(tag);
                $('tags').value = [...tags].join(' ');
            });
            $('chips').append(b);
        }

        let rating = state.rating;
        const drawStars = () => $('stars').replaceChildren(...[1, 2, 3, 4, 5].map(n => {
            const b = Object.assign(document.createElement('button'), { type: 'button', className: 'star', textContent: n <= rating ? '★' : '☆' });
            b.addEventListener('click', () => { rating = rating === n ? 0 : n; drawStars(); });
            return b;
        }));
        drawStars();

        const say = t => { $('msg').textContent = t; };
        const save = async () => {
            const r = await send({
                type: 'qs-save',
                data: {
                    id: state.id,
                    title: $('title').value.trim(),
                    tags: $('tags').value.split(/[\s,、]+/).filter(Boolean),
                    rating,
                    folderId: $('folder').value || state.folderId,
                    note: $('note').value.trim()
                }
            });
            if (!r?.ok) throw new Error(r?.error || '保存に失敗しました');
        };

        root.querySelector('form').addEventListener('submit', async e => {
            e.preventDefault();
            try { await save(); say('✓ 保存しました'); setTimeout(close, 600); }
            catch (err) { say(err.message); }
        });
        $('arch').addEventListener('click', async () => {
            $('arch').disabled = true;
            try {
                await save();
                say('魚拓を作成中…');
                host.style.visibility = 'hidden';      // スクリーンショットに写さない
                await new Promise(r => requestAnimationFrame(() => setTimeout(r, 50)));
                const r = await send({ type: 'qs-archive' });
                if (host) host.style.visibility = '';
                if (!r?.ok) throw new Error(r?.error || '魚拓に失敗しました');
                say('✓ 保存して魚拓を取りました'); setTimeout(close, 900);
            } catch (err) { if (host) host.style.visibility = ''; say(err.message); $('arch').disabled = false; }
        });
        $('del')?.addEventListener('click', async () => { await send({ type: 'qs-remove' }); close(); });
        $('x').addEventListener('click', close);
        // ページ側のショートカットに入力を奪われないようにする
        root.querySelector('form').addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') close(); });
        host.addEventListener('keyup', e => e.stopPropagation());
        host.addEventListener('keypress', e => e.stopPropagation());

        document.documentElement.append(host);
        $('title').focus();
        $('title').select();
    }
})();
