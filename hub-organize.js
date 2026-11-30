/* ハブの「整理」タブ: フォルダ整理。hub.js が用意する BmtHub を使う */
(() => {
    'use strict';
    const { V, P, h, link, embed, scopedLinks, pageMap, jobStatus, startJob, applyOps } = window.BmtHub;
    const $ = sel => document.querySelector(sel);
    const organizer = window.BmtOrganize.create({ embed, llm: window.BmtLlm });
    const NEW_ROOT = '🗂 整理';

    let draft = null; // { items, vectors, folders, mode }

    /** 対象の本文を取り込み、ベクトル化する */
    async function prepare(links, signal) {
        await window.BmtHub.ensureEmbed(jobStatus);
        if ($('#org-fetch').checked) {
            await P.fetchMany(links.map(l => l.url), { signal, onProgress: (d, t, f) => jobStatus(`本文を取り込み中 ${d}/${t}（失敗 ${f}）`) });
            window.BmtHub.invalidate();
        }
        signal.throwIfAborted();
        const pages = await pageMap();
        const items = links.map(l => {
            const p = pages.get(V.urlKey(l.url));
            return { ...l, snippet: p ? `${p.description} ${p.text}`.trim().slice(0, 160) : '' };
        });
        const vectors = await organizer.vectorize(items, pages, { signal, onProgress: (d, t) => jobStatus(`埋め込み中 ${d}/${t}（2回目以降はキャッシュ）`) });
        return { items, vectors, pages };
    }

    /** 第1段階: 振り分け先の一覧を作って、編集できる形で見せる */
    async function plan(signal) {
        const scope = await scopedLinks();
        const rebuild = $('#org-structure').value === 'new';
        const roots = await V.getRoots();
        if (!scope.targets.length) { jobStatus('対象がありません'); return; }

        // 既存フォルダを分類先にする場合は、中身もベクトル化して手本にする
        const rootIds = new Set(['0', ...roots.ids]);
        const existing = rebuild ? [] : scope.folders.filter(f => !rootIds.has(f.id));
        const union = new Map(scope.targets.map(l => [l.id, l]));
        for (const l of scope.all) if (existing.some(f => f.id === l.parentId)) union.set(l.id, l);
        const { items, vectors } = await prepare([...union.values()], signal);
        const vecOf = new Map(items.map((l, i) => [l.id, vectors[i]]));
        const targets = items.filter(l => scope.targets.some(t => t.id === l.id));
        const targetVecs = targets.map(l => vecOf.get(l.id));

        let folders;
        if (existing.length) {
            folders = existing.map(f => ({
                key: f.id, existingId: f.id, name: f.path.split(' / ').slice(1).join(' / ') || f.title,
                members: items.filter(l => l.parentId === f.id).map(l => vecOf.get(l.id))
            }));
        } else {
            if (!rebuild) jobStatus('既存フォルダが無いので、新しい構成を提案します');
            const designed = await organizer.design(targets, targetVecs, { signal, status: jobStatus, existing: scope.folders.map(f => f.title) });
            folders = designed.map((f, i) => ({ key: 'new' + i, name: f.name, members: f.seeds.map(j => targetVecs[j]) }));
        }
        draft = { items: targets, vectors: targetVecs, folders };
        renderFolders();
    }

    function renderFolders() {
        const rows = h('div', {});
        const addRow = folder => {
            const use = h('input', { type: 'checkbox', checked: true });
            const name = h('input', { type: 'text', value: folder.name, disabled: !!folder.existingId });
            folder.read = () => use.checked && (folder.existingId ? folder.name : name.value.trim());
            rows.append(h('div', { className: 'row' }, use, name, h('span', { className: 'muted', textContent: folder.existingId ? `${folder.members.length}件` : '新規' })));
        };
        draft.folders.forEach(addRow);
        const add = h('button', { type: 'button', textContent: '＋ フォルダを足す', onclick: () => { const f = { key: 'add' + draft.folders.length, name: '', members: [] }; draft.folders.push(f); addRow(f); } });
        const go = h('button', { type: 'button', className: 'primary', textContent: `この ${draft.folders.length} 個の候補へ ${draft.items.length} 件を振り分ける`, onclick: () => startJob(assign) });
        $('#proposals').replaceChildren(
            h('p', { className: 'muted', textContent: '振り分け先の候補です。名前の変更・除外・追加ができます（この時点では何も変わりません）。' }),
            rows, h('div', { className: 'row apply-bar' }, go, add));
        go.textContent = '振り分けを始める';
        jobStatus(`対象 ${draft.items.length} 件 / 候補 ${draft.folders.length} フォルダ`);
    }

    /** 第2段階: 振り分けて、項目ごとに行き先を直せるプレビューを出す */
    async function assign(signal) {
        const folders = draft.folders.map(f => ({ ...f, name: f.read?.() })).filter(f => f.name);
        if (!folders.length) { jobStatus('振り分け先がありません'); return; }
        const results = await organizer.assign(draft.items, draft.vectors, folders, { mode: $('#org-mode').value, signal, status: jobStatus });
        renderPlan(folders, results);
    }

    function renderPlan(folders, results) {
        const roots = new Map(folders.map(f => [f.key, f]));
        const rows = draft.items.map((item, i) => {
            const r = results[i];
            const folder = roots.get(r.key);
            const stays = !folder || folder.existingId === item.parentId;
            const select = h('select', {}, new Option('移動しない', ''), ...folders.map(f => new Option(f.name, f.key)));
            select.value = stays ? '' : r.key;
            // 確信度が低いものは初期状態でチェックを外す
            const check = h('input', { type: 'checkbox', checked: !stays && r.p >= 0.55 });
            select.addEventListener('change', () => { check.checked = !!select.value; });
            return {
                item, check, select, p: r.p, folder: stays ? '' : r.key,
                el: h('div', { className: 'proposal' }, check, h('div', {},
                    link(item.url, item.title),
                    h('div', { className: 'meta', textContent: `今: ${item.path} · ${r.by === 'llm' ? 'Qwen' : '埋め込み'} ${Math.round(r.p * 100)}%` }),
                    select))
            };
        });

        const groups = [...folders, { key: '', name: '移動しない' }].map(f => {
            const members = rows.filter(r => r.folder === f.key).sort((a, b) => a.p - b.p);
            if (!members.length) return null;
            const unsure = members.filter(r => r.p < 0.55).length;
            return h('details', { open: !!f.key && members.length <= 20 },
                h('summary', { textContent: `${f.name} — ${members.length}件${f.key && unsure ? `（要確認 ${unsure}）` : ''}` }),
                ...members.map(r => r.el));
        }).filter(Boolean);

        const apply = h('button', { type: 'button', className: 'primary', textContent: 'チェックしたものを移動' });
        apply.addEventListener('click', async () => {
            apply.disabled = true;
            const chosen = rows.filter(r => r.check.checked && r.select.value);
            await applyOps('フォルダ整理', async ops => {
                const ids = new Map(folders.filter(f => f.existingId).map(f => [f.key, f.existingId]));
                let parent = null;
                const makeFolder = async (parentId, title) => {
                    const siblings = await chrome.bookmarks.getChildren(parentId);
                    const found = siblings.find(n => !n.url && n.title === title);
                    if (found) return found.id;
                    const node = await chrome.bookmarks.create({ parentId, title });
                    ops.push({ type: 'rmfolder', id: node.id });
                    return node.id;
                };
                for (const r of chosen) {
                    const key = r.select.value;
                    if (!ids.has(key)) {
                        parent ||= await makeFolder((await V.getRoots()).bar, NEW_ROOT);
                        ids.set(key, await makeFolder(parent, folders.find(f => f.key === key).name));
                    }
                    const [node] = await chrome.bookmarks.get(r.item.id);
                    await chrome.bookmarks.move(r.item.id, { parentId: ids.get(key) });
                    ops.push({ type: 'move', id: r.item.id, parentId: node.parentId, index: node.index });
                }
                return chosen.length;
            });
            $('#proposals').replaceChildren();
            draft = null;
        });
        $('#proposals').replaceChildren(...groups, h('div', { className: 'row apply-bar' }, apply,
            h('button', { type: 'button', textContent: '候補を直してやり直す', onclick: renderFolders })));
        const moving = rows.filter(r => r.check.checked).length;
        jobStatus(`移動の提案 ${moving} 件（確信度が低いものはチェックを外しています。適用するまで何も変わりません）`);
    }

    $('#org-plan').addEventListener('click', () => startJob(plan));
})();
