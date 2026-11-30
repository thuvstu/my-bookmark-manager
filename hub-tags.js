/* 整理タブのタグ提案と、タグの統合・改名・削除 */
(() => {
    'use strict';
    const T = window.BmtTagger;
    const { V, P, h, link, embed, scopedLinks, pageMap, jobStatus, startJob, applyOps, updateTitle, ensureEmbed, invalidate } = window.BmtHub;
    const $ = sel => document.querySelector(sel);

    const readStore = async () => ({ userAlias: {}, rejected: {}, ...(await chrome.storage.local.get(['tagAlias', 'tagRejected']).then(s => ({ userAlias: s.tagAlias || {}, rejected: s.tagRejected || {} }))) });

    /** ブックマーク + 本文 + サイトが付けたタグ → 提案用の文書 */
    async function documents(links) {
        const [pages, items] = await Promise.all([pageMap(), V.getAll('items')]);
        const siteTags = new Map(items.map(i => [V.urlKey(i.url), [...(i.tags || []), ...(i.myTags || [])]]));
        return links.map(l => {
            const p = pages.get(V.urlKey(l.url));
            return {
                id: l.id, url: l.url, title: l.title, tags: l.tags, rating: l.rating, path: l.path,
                description: p?.description || '', text: p?.text || '', keywords: p?.keywords || [],
                siteTags: siteTags.get(V.urlKey(l.url)) || []
            };
        });
    }

    async function suggest(signal) {
        const scope = await scopedLinks();
        if (!scope.targets.length) { jobStatus('対象がありません'); return; }
        await ensureEmbed(jobStatus);
        if ($('#org-fetch').checked) {
            await P.fetchMany(scope.targets.map(l => l.url), { signal, onProgress: (d, t, f) => jobStatus(`本文を取り込み中 ${d}/${t}（失敗 ${f}）`) });
            invalidate();
        }
        const model = T.buildModel(scope.all, await readStore());
        const targets = await documents(scope.targets);
        const exemplars = await documents(scope.all.filter(l => l.tags.length));
        const results = await T.suggestMany(embed, targets, exemplars, model, {
            signal, onProgress: (d, t) => jobStatus(`埋め込み中 ${d}/${t}`)
        });
        // 学習済みなら、その判定を提案に重ねる（初期選択は確実なものだけ）
        const stored = await V.get('models', 'tags');
        if (stored?.ready && stored.version === window.BmtAutoModel.VERSION) {
            const { target } = await prefs();
            const learned = { ...stored, threshold: stored.levels?.[target]?.threshold ?? null };
            const reps = await window.BmtAutoModel.embedDocs(texts => embed.embedTexts(texts, { signal }), targets);
            targets.forEach((d, i) => {
                const predicted = window.BmtAutoModel.predict(learned, d, reps[i].x, reps[i].views).filter(p => p.sure || p.p >= 0.5);
                const sure = new Set([...predicted.filter(p => p.sure).map(p => T.fold(p.tag)), ...T.strictSure(d).map(T.fold)]);
                const map = new Map(results[i].map(s => [T.fold(s.tag), { ...s, score: Math.min(s.score, 0.49) }]));
                for (const p of predicted) map.set(T.fold(p.tag), { tag: p.tag, score: p.p * 0.49, why: [...p.why, `学習 ${Math.round(p.p * 100)}%`] });
                for (const [f, s] of map) if (sure.has(f)) s.score = 1;
                results[i] = [...map.values()].sort((a, b) => b.score - a.score);
            });
        }
        const mode = $('#tag-mode').value;
        if (mode !== 'fast') await refine(mode, targets, results, model, signal);

        const have = d => new Set(d.tags.map(T.fold));
        const rows = targets.map((doc, i) => {
            const list = results[i].filter(s => !have(doc).has(T.fold(s.tag))).slice(0, 7);
            return list.length ? { doc, list, picked: new Set(list.filter(s => s.score >= 0.5).slice(0, 4).map(s => s.tag)) } : null;
        }).filter(Boolean);
        render(rows);
    }

    /** Qwen で確認、または考えさせる。1件ずつなので途中で止めても残りは埋め込みの結果を使う */
    async function refine(mode, docs, results, model, signal) {
        const llm = window.BmtLlm;
        try { await llm.ensure(jobStatus); }
        catch (e) { jobStatus(`${e.message}（埋め込みの結果だけを使います）`); return; }
        const started = Date.now();
        for (let i = 0; i < docs.length && !signal.aborted; i++) {
            try {
                if (mode === 'verify') {
                    results[i] = await T.verify(llm, docs[i], results[i].slice(0, 5), { signal });
                } else {
                    const made = await T.generate(llm, docs[i], model, { signal });
                    const folded = new Set(made.map(T.fold));
                    results[i] = [
                        ...made.map(tag => ({ tag, score: 0.9, why: ['Qwen が提案'] })),
                        ...results[i].filter(s => !folded.has(T.fold(s.tag))).map(s => ({ ...s, score: Math.min(s.score, 0.45) }))
                    ];
                }
            } catch (e) {
                if (signal.aborted) break;
                console.warn('refine failed:', e);
            }
            const left = Math.round((Date.now() - started) / (i + 1) * (docs.length - i - 1) / 60000);
            jobStatus(`Qwen3.8 が確認中 ${i + 1}/${docs.length}（残り約${left}分。「中止」を押すとここまでの結果を表示）`);
        }
    }

    /** タグを1つずつ選べる提案一覧 */
    function render(rows) {
        if (!rows.length) { $('#proposals').replaceChildren(); jobStatus('新しいタグの提案はありません'); return; }
        const cards = rows.map(row => {
            const chips = h('div', { className: 'row wrap' });
            const draw = () => {
                chips.replaceChildren(...row.list.map(s => h('button', {
                    type: 'button', className: row.picked.has(s.tag) ? 'small on' : 'small', textContent: s.tag,
                    title: s.why.join(' / '),
                    onclick: () => { row.picked.has(s.tag) ? row.picked.delete(s.tag) : row.picked.add(s.tag); draw(); }
                })), custom);
            };
            const custom = h('input', { type: 'text', className: 'add-tag', placeholder: '＋自分で追加' });
            custom.addEventListener('keydown', e => {
                if (e.key !== 'Enter' || e.isComposing || !custom.value.trim()) return;
                const tag = V.cleanTag(custom.value);
                row.list.push({ tag, score: 1, why: ['手入力'] });
                row.picked.add(tag);
                custom.value = '';
                draw();
            });
            draw();
            row.draw = draw;
            return h('div', { className: 'proposal' }, h('div', {},
                link(row.doc.url, row.doc.title),
                h('div', { className: 'meta', textContent: [row.doc.path, row.doc.tags.map(t => '#' + t).join(' ')].filter(Boolean).join(' · ') }),
                chips));
        });

        const apply = h('button', { type: 'button', className: 'primary', textContent: '選んだタグを付ける' });
        apply.addEventListener('click', async () => {
            apply.disabled = true;
            const { rejected } = await readStore();
            await applyOps('タグ付け', async ops => {
                for (const row of rows) {
                    // 初期選択されたのに外された候補は、次回から少し下げる
                    for (const s of row.list) if (s.score >= 0.5 && !row.picked.has(s.tag) && row.picked.size) rejected[T.fold(s.tag)] = (rejected[T.fold(s.tag)] || 0) + 1;
                    for (const tag of row.picked) delete rejected[T.fold(tag)];
                    if (!row.picked.size) continue;
                    ops.push(await updateTitle(row.doc.id, V.buildTitle(row.doc.title, [...row.doc.tags, ...row.picked], row.doc.rating)));
                }
                return ops.length;
            });
            await chrome.storage.local.set({ tagRejected: rejected });
            $('#proposals').replaceChildren();
        });
        const clear = h('button', { type: 'button', textContent: 'すべて外す', onclick: () => rows.forEach(r => { r.picked.clear(); r.draw(); }) });
        $('#proposals').replaceChildren(
            h('p', { className: 'muted', textContent: '青いタグが付きます。押すと切り替わり、マウスを乗せると根拠が出ます。' }),
            ...cards, h('div', { className: 'row apply-bar' }, apply, clear));
        jobStatus(`${rows.length} 件に提案があります（適用するまで何も変わりません）`);
    }

    // ── タグの管理 ──

    async function rewrite(label, from, to) {
        const { links } = V.flattenBookmarks(await chrome.bookmarks.getTree());
        const f = T.fold(from);
        await applyOps(label, async ops => {
            for (const l of links.filter(x => x.tags.some(t => T.fold(t) === f))) {
                const tags = l.tags.flatMap(t => T.fold(t) === f ? (to ? [to] : []) : [t]);
                ops.push(await updateTitle(l.id, V.buildTitle(l.title, tags, l.rating)));
            }
            return ops.length;
        });
        if (to) {
            // 以後の提案でも同じように寄せる
            const { userAlias } = await readStore();
            if (T.fold(to) !== f) userAlias[f] = to;
            delete userAlias[T.fold(to)];
            await chrome.storage.local.set({ tagAlias: userAlias });
        }
        await drawTags();
    }

    async function drawTags() {
        const { links } = V.flattenBookmarks(await chrome.bookmarks.getTree());
        const counts = new Map();
        for (const l of links) for (const t of l.tags) counts.set(t, (counts.get(t) || 0) + 1);
        const merges = T.mergeSuggestions(counts, (await readStore()).userAlias);
        const filter = T.fold($('#tag-filter').value);
        $('#tag-merges').replaceChildren(...merges.slice(0, 30).map(m => h('div', { className: 'row wrap' },
            `${m.from}（${m.count}）→ ${m.to}`,
            h('button', { type: 'button', className: 'small', textContent: '統合', onclick: () => rewrite('タグ統合', m.from, m.to) }))));
        $('#tag-list').replaceChildren(...[...counts].filter(([t]) => T.fold(t).includes(filter)).sort((a, b) => b[1] - a[1]).slice(0, 200).map(([tag, n]) => {
            const name = h('input', { type: 'text', value: tag });
            return h('div', { className: 'row' }, name, h('span', { className: 'muted', textContent: `${n}件` }),
                h('button', { type: 'button', className: 'small', textContent: '改名/統合', onclick: () => { const to = V.cleanTag(name.value); if (to && to !== tag) rewrite('タグ改名', tag, to); } }),
                h('button', { type: 'button', className: 'small', textContent: '外す', onclick: () => confirm(`#${tag} を ${n} 件から外しますか？`) && rewrite('タグ削除', tag, '') }),
                h('button', { type: 'button', className: 'small', textContent: '検索', onclick: () => { document.querySelector('[data-tab=search]').click(); window.BmtSearchUi.setQuery('#' + tag + ' '); } }));
        }));
    }

    // ── 自動タグ付けの設定と記録 ──

    const DEFAULTS = { enabled: true, target: 0.97, startServer: true, backfill: false };
    const prefs = async () => ({ ...DEFAULTS, ...(await chrome.storage.local.get('autoTag')).autoTag });

    async function drawAuto() {
        const p = await prefs();
        $('#at-enabled').checked = p.enabled;
        $('#at-target').value = String(p.target);
        $('#at-server').checked = p.startServer;
        const { autoTagStatus, autoTagLog = [] } = await chrome.storage.local.get(['autoTagStatus', 'autoTagLog']);
        $('#at-status').textContent = autoTagStatus ? `${new Date(autoTagStatus.at).toLocaleTimeString('ja-JP')} ${autoTagStatus.text}` : '';

        const { model } = await chrome.runtime.sendMessage({ type: 'autotag-info' }) || {};
        $('#at-model').textContent = !model ? 'まだ学習していません。今は「題名と本文の両方に出る語」だけを付けます。'
            : !model.ready ? `手で付けたタグがあるブックマークが ${model.size} 件です。40件を超えると、あなたの付け方を学習します。それまでは題名と本文の両方に出る語だけを付けます。`
                : model.threshold === null ? `${model.size} 件で学習しましたが、目標の正解率に届くタグの判定ができません。件数が増えるまで、題名と本文の一致だけを使います。`
                    : `${model.size} 件で学習。別のデータでの答え合わせは正解率 ${Math.round(model.stats.precision * 100)}%、${Math.round(model.stats.coverage * 100)}% のブックマークに付きます。`;

        const rows = [...autoTagLog].reverse().slice(0, 100);
        const batches = [...new Set(rows.map(r => r.batch))];
        const undo = async message => { await chrome.runtime.sendMessage({ type: 'autotag-undo', ...message }); invalidate(); drawAuto(); };
        $('#at-log').replaceChildren(...(rows.length ? batches.flatMap(batch => {
            const list = rows.filter(r => r.batch === batch);
            const total = autoTagLog.filter(r => r.batch === batch).length;
            return [
                h('div', { className: 'row wrap' }, h('b', { textContent: `${new Date(batch).toLocaleString('ja-JP')} · ${total}件` }),
                    h('button', { type: 'button', className: 'small', textContent: 'この回を全部取り消す', onclick: () => undo({ batch }) })),
                ...list.map(r => h('div', { className: 'proposal' }, h('div', {}, link(r.url, r.title),
                    h('div', { className: 'meta', textContent: r.added.map((t, i) => `#${t}（${r.why[i] || ''}）`).join(' ') })),
                    h('button', { type: 'button', className: 'small', textContent: '取り消す', onclick: () => undo({ bookmarkId: r.bookmarkId, at: r.at }) })))
            ];
        }) : [h('p', { className: 'muted', textContent: 'まだありません' })]));
    }

    async function savePrefs() {
        await chrome.storage.local.set({ autoTag: { ...await prefs(), enabled: $('#at-enabled').checked, target: Number($('#at-target').value), startServer: $('#at-server').checked } });
    }
    ['#at-enabled', '#at-server'].forEach(id => $(id).addEventListener('change', savePrefs));
    $('#at-target').addEventListener('change', async () => { await savePrefs(); drawAuto(); });
    $('#at-train').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'autotag-train' }));
    $('#at-all').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'autotag-all' }));
    chrome.storage.onChanged.addListener(changes => {
        if ((changes.autoTagStatus || changes.autoTagLog) && !$('[data-view=tidy]').hidden) drawAuto();
    });
    document.querySelector('[data-tab=tidy]').addEventListener('click', drawAuto);

    $('#org-tag').addEventListener('click', () => { $('#proposals').replaceChildren(); startJob(suggest); });
    $('#tag-manage').addEventListener('toggle', () => { if ($('#tag-manage').open) drawTags(); });
    $('#tag-filter').addEventListener('input', drawTags);
})();
