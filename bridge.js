(() => {
    'use strict';

    // ================================================================
    // Bookmark Suite – extension bridge
    // Adds live Chrome-bookmarks integration on top of the bundled
    // web editor via the window.BookmarkSuite API exposed by app.js.
    // ================================================================

    const api = window.BookmarkSuite;

    if (!api || !chrome?.bookmarks?.getTree) {
        document.getElementById('bs-banner')?.remove();
        return;
    }

    // 最上位フォルダのIDはブラウザごとに違うので、読み込み時に実際の値を取得する
    let SPECIAL_ROOT_IDS = [];
    let roots = null;
    const loadRoots = async () => {
        roots = await window.BmtVault.getRoots();
        SPECIAL_ROOT_IDS = roots.ids;
    };

    // ── toolbar injection ─────────────────────────────────────────

    const toolbar = document.getElementById('ed-main-toolbar');
    if (!toolbar) return;

    const bridgeGroup = document.createElement('div');
    bridgeGroup.className = 'tb-group';
    bridgeGroup.innerHTML =
        '<button type="button" class="tb-btn tb-primary" id="bs-load-browser" ' +
        'title="Chromeの最新ブックマークを再読み込みします">🌐 再読込</button>' +
        '<button type="button" class="tb-btn" id="bs-save-browser" disabled ' +
        'title="エディタの内容でブラウザのブックマークを上書きします（自動バックアップ付き）">' +
        '☁️ ブラウザに保存</button>';

    const bridgeSeparator = document.createElement('div');
    bridgeSeparator.className = 'tb-sep';

    toolbar.prepend(bridgeSeparator);
    toolbar.prepend(bridgeGroup);

    const loadButton = document.getElementById('bs-load-browser');
    const saveButton = document.getElementById('bs-save-browser');

    // ── helpers ───────────────────────────────────────────────────

    const bookmarksCall = (method, args) =>
        new Promise((resolve, reject) => {
            const cb = result => {
                const error = chrome.runtime.lastError;
                if (error) reject(new Error(error.message));
                else resolve(result);
            };
            // getTree は引数なしが正しいシグネチャ。undefined を渡すと
            // "No matching signature" になるので引数なしで呼ぶ
            if (args === undefined) chrome.bookmarks[method](cb);
            else chrome.bookmarks[method](args, cb);
        });

    const getBrowserTree = async () =>
        (await bookmarksCall('getTree', undefined))[0];

    const hasBrowserRootMapping = () =>
        api.getTree().some(
            node => node.bid && SPECIAL_ROOT_IDS.includes(node.bid)
        );

    function convertBrowserNode(node) {
        if (node.url) {
            return {
                type: 'link',
                title: node.title || node.url,
                url: node.url,
                addDate: Math.floor((node.dateAdded || Date.now()) / 1000)
            };
        }

        const converted = {
            type: 'folder',
            title: node.title || 'Folder',
            addDate: Math.floor((node.dateAdded || Date.now()) / 1000),
            children: (node.children || []).map(convertBrowserNode)
        };

        if (SPECIAL_ROOT_IDS.includes(node.id)) {
            converted.bid = node.id;
        }

        return converted;
    }

    async function createEditorNode(browserParentId, node, index) {
        const created = await bookmarksCall('create', {
            parentId: browserParentId,
            ...(Number.isInteger(index) ? { index } : {}),
            title: window.BmtVault.buildTitle(
                String(node.title || node.url || 'Untitled').slice(0, 250), node.tags || [], node.rating),
            ...(node.type === 'link' && node.url ? { url: node.url } : {})
        });

        createdCount += 1;

        if (createdCount % 40 === 0) {
            api.setStatus(`☁️ 書き戻し中... ${createdCount.toLocaleString()}件`);
            await new Promise(resolve => setTimeout(resolve));
        }

        if (node.type === 'folder') {
            let childIndex = 0;

            for (const child of node.children || []) {
                await createEditorNode(created.id, child, childIndex);
                childIndex += 1;
            }
        }
    }

    let createdCount = 0;

    // ── load from browser ─────────────────────────────────────────

    async function loadFromBrowser() {
        loadButton.disabled = true;

        try {
            api.setStatus('🌐 ブラウザのブックマークを取得中...');
            await loadRoots();
            const root = await getBrowserTree();

            const tree = (root?.children || []).map(convertBrowserNode);

            api.loadRawTree(tree);

            const counts = tree.reduce(
                (sum, topNode) =>
                    sum + (
                        topNode.type === 'link'
                            ? 1
                            : countLinks(topNode)
                    ),
                0
            );

            function countLinks(folder) {
                return (folder.children || []).reduce(
                    (sum, child) =>
                        sum + (
                            child.type === 'link'
                                ? 1
                                : countLinks(child)
                        ),
                    0
                );
            }

            api.setStatus(`🌐 読み込み完了（${counts.toLocaleString()}リンク）`);
            api.toast('ブラウザのブックマークを読み込みました', 'ok');

            saveButton.disabled = !hasBrowserRootMapping();
        } catch (error) {
            api.setStatus(`❌ 読み込み失敗: ${error.message}`);
            api.toast(`読み込み失敗: ${error.message}`, 'err');
        } finally {
            loadButton.disabled = false;
        }
    }

    // ── save back to browser ──────────────────────────────────────

    async function saveToBrowser() {
        await loadRoots();
        const editorTree = api.getTree();

        const mappedRoots = editorTree.filter(
            node => node.bid && SPECIAL_ROOT_IDS.includes(node.bid)
        );

        if (!mappedRoots.length) {
            api.toast(
                '先に「🌐 ブラウザから読み込み」を実行してください',
                'err'
            );
            return;
        }

        // エディタが古いまま上書きすると、Ctrl+D などで後から足した分が消えるので件数を知らせる
        const editorUrls = new Set();
        const collect = nodes => nodes.forEach(n => n.type === 'folder' ? collect(n.children || []) : editorUrls.add(n.url));
        collect(editorTree);
        const current = window.BmtVault.flattenBookmarks([await getBrowserTree()]).links;
        const lost = current.filter(l => !editorUrls.has(l.url));
        const warning = lost.length
            ? `⚠️ ブラウザにあってエディタに無い ${lost.length} 件が消えます（例: ${lost.slice(0, 3).map(l => l.title || l.url).join(' / ')}）。\n意図していなければキャンセルして「🌐 再読込」してください。\n\n`
            : '';

        const confirmed = await api.confirm(
            warning + '現在のブラウザのブックマークバー／その他のブックマークを消去し、' +
            'エディタの内容で上書きします。\n' +
            '直前の状態は自動スナップショットに残り、ハブの「復元・設定」から戻せます。よろしいですか？',
            {
                title: '☁️ ブラウザへ書き戻し',
                danger: true,
                okLabel: '上書き'
            }
        );

        if (!confirmed) return;

        saveButton.disabled = true;
        createdCount = 0;

        try {
            await window.BmtVault.takeSnapshot('書き戻し前');

            api.setStatus('🧹 既存のブックマークを消去中...');

            for (const rootId of SPECIAL_ROOT_IDS) {
                const children = await bookmarksCall(
                    'getChildren',
                    rootId
                ).catch(() => []);

                for (const child of children) {
                    await bookmarksCall('removeTree', child.id)
                        .catch(() => {});
                }
            }

            api.setStatus('☁️ 書き戻し中...');

            for (const topNode of mappedRoots) {
                let childIndex = 0;

                for (const child of topNode.children || []) {
                    await createEditorNode(
                        topNode.bid,
                        child,
                        childIndex
                    );

                    childIndex += 1;
                }
            }

            const unmapped = editorTree.filter(
                node => !(node.bid && SPECIAL_ROOT_IDS.includes(node.bid))
            );

            for (const extra of unmapped) {
                await createEditorNode(roots.other, extra);
            }

            api.setStatus(
                `✅ 書き戻し完了（${createdCount.toLocaleString()}件）`
            );

            api.toast(
                `ブラウザへ ${createdCount.toLocaleString()}件 書き戻しました`,
                'ok'
            );
        } catch (error) {
            api.setStatus(`❌ 書き戻し失敗: ${error.message}`);
            api.toast(`書き戻し失敗: ${error.message}`, 'err');
        } finally {
            saveButton.disabled = false;
        }
    }

    // ── wiring ────────────────────────────────────────────────────

    loadButton.addEventListener('click', loadFromBrowser);
    saveButton.addEventListener('click', saveToBrowser);

    api.setStatus('🌐 拡張連携が有効です。ブラウザのブックマークを自動で読み込みます…');

    // ── マージ最適化を即適用 ──────────────────────────────────────
    const btnGroup = document.querySelector('#m-result .btn-group');
    if (btnGroup && !document.getElementById('m-apply-browser')) {
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.id = 'm-apply-browser';
        applyBtn.className = 'dl-btn btn-blue';
        applyBtn.textContent = '☁️ ブラウザへ即適用';
        applyBtn.disabled = true;
        btnGroup.appendChild(applyBtn);

        const origToEditor = document.getElementById('m-to-editor');

        // マージ結果が出たら即適用ボタンを有効化 (app.js 側の有効化に追随)
        // setInterval は重くなるので使わず、MutationObserver のみで追随する
        let syncQueued = false;
        const syncApplyBtn = () => {
            if (syncQueued) return;
            syncQueued = true;
            requestAnimationFrame(() => {
                syncQueued = false;
                applyBtn.disabled = !api.getMergerCount();
                if (origToEditor) origToEditor.disabled = applyBtn.disabled;
            });
        };
        new MutationObserver(syncApplyBtn).observe(origToEditor || btnGroup, { attributes: true, attributeFilter: ['disabled'] });
        syncApplyBtn();

        applyBtn.addEventListener('click', async () => {
            const items = api.getMergerItems();
            if (!items.length) return;
            const confirmed = await api.confirm(
                `マージ結果 ${items.length}件を「その他のブックマーク」にドメイン別フォルダで追加します。\n※ 既存のブックマークは削除しません (追加のみ)。\n※ 事前に自動スナップショットを取ります。`,
                { title: '☁️ ブウザへ即適用', danger: true, okLabel: '追加' }
            );
            if (!confirmed) return;
            applyBtn.disabled = true;
            try {
                await window.BmtVault.takeSnapshot('追加前');

                const groups = new Map();
                for (const it of items) {
                    if (!groups.has(it.hostname)) groups.set(it.hostname, []);
                    groups.get(it.hostname).push(it);
                }
                let count = 0;
                for (const [hostname, list] of groups) {
                    const folder = await bookmarksCall('create', { parentId: (await window.BmtVault.getRoots()).other, title: hostname });
                    for (const it of list) {
                        await bookmarksCall('create', { parentId: folder.id, title: it.title || it.url, url: it.url });
                        count += 1;
                        if (count % 40 === 0) api.setStatus(`☁️ 追加中... ${count.toLocaleString()}件`);
                    }
                }
                api.toast(`ブラウザへ ${count.toLocaleString()}件 追加しました`, 'ok');
                api.setStatus(`✅ 即適用完了（${count.toLocaleString()}件）`);
                await new Promise(r => setTimeout(r, 500));
            } catch (e) {
                api.toast('追加失敗: ' + e.message, 'err');
            } finally {
                syncApplyBtn();
            }
        });
    }

    // ポップアップから渡された pendingImport を受け取り、ファイル経由なしでエディタに開く
    // (.htm/.html 両対応、Netscape 形式なら拡張子は関係なし)
    // pendingImport がない場合は Chrome のブックマークマネージャ (Ctrl+Shift+O) 代わりとして
    // 現在のブックマークを自動ロードし、このエディタを実質デフォルトのマネージャにする
    chrome.storage.local.get('pendingImport', ({ pendingImport }) => {
        if (pendingImport?.html) {
            try {
                api.loadEditorHtml(pendingImport.html);
                api.showEditor();
                api.toast('ポップアップから直接取り込みました', 'ok');
                api.setStatus('✅ ポップアップから取り込み完了');
            } catch (e) {
                api.toast('取り込み失敗: ' + e.message, 'err');
            } finally {
                chrome.storage.local.remove('pendingImport');
            }
            return;
        }
        // 非拡張 (GitHub Pages 等) では chrome.bookmarks が使えないので自動ロードしない
        // 起動直後の自動ロードは大規模ブックマークで重いので、空の時だけ 1回だけ
        if (typeof chrome.bookmarks?.getTree === 'function' && !api.getTree()?.length) {
            requestIdleCallback(() => {
                loadFromBrowser().catch(() => {});
            }, { timeout: 2000 });
        }
    });
})();
