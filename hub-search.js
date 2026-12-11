/* ハブの検索タブ */
(() => {
    'use strict';
    const S = window.BmtSearch;
    const { V, h, link, safeHref, embed, loadCorpus, viewerUrl, invalidate, applyOps, updateTitle } = window.BmtHub;
    const $ = sel => document.querySelector(sel);
    const input = $('#q');
    const PAGE = 40;

    let hits = [];
    let terms = [];
    let shown = PAGE;
    let active = 0;
    let run = 0;
    let semanticTimer, semanticAbort;

    const recent = () => { try { return JSON.parse(localStorage.getItem('bmt_recent_queries')) || []; } catch { return []; } };
    const pinned = () => { try { return JSON.parse(localStorage.getItem('bmt_saved_queries')) || []; } catch { return []; } };

    function remember(query) {
        if (!query) return;
        localStorage.setItem('bmt_recent_queries', JSON.stringify([query, ...recent().filter(q => q !== query)].slice(0, 20)));
        drawSaved();
    }

    function drawSaved() {
        $('#recent-queries').replaceChildren(...recent().map(q => new Option(q, q)));
        $('#saved').replaceChildren(...pinned().map(q => h('span', { className: 'chip' },
            h('button', { type: 'button', className: 'small', textContent: q, onclick: () => setQuery(q) }),
            h('button', { type: 'button', className: 'small', textContent: '×', title: '保存した検索を消す', onclick: () => { localStorage.setItem('bmt_saved_queries', JSON.stringify(pinned().filter(x => x !== q))); drawSaved(); } }))));
    }

    function setQuery(q) {
        input.value = q;
        input.focus();
        update();
    }

    const addFilter = token => setQuery(`${input.value.trim()} ${token}`.trim() + ' ');
    const quote = v => /\s/.test(v) ? `"${v}"` : v;

    const marked = text => S.highlight(text, terms).map(p => p.hit ? h('mark', { textContent: p.text }) : document.createTextNode(p.text));

    const favicon = url => {
        const u = new URL(chrome.runtime.getURL('/_favicon/'));
        u.searchParams.set('pageUrl', url);
        u.searchParams.set('size', '32');
        return u.href;
    };

    function row(hit, i) {
        const d = hit.d;
        const title = d.archiveId ? h('a', { href: viewerUrl(d.archiveId), target: '_blank' }) : h('a', { href: safeHref(d.url), target: '_blank', rel: 'noopener' });
        title.append(...marked(d.title));
        title.addEventListener('click', () => remember(input.value.trim()));
        const thumb = d.thumb
            ? h('img', { className: 'thumb', src: d.thumb, alt: '', loading: 'lazy' })
            : h('img', { className: 'fav', src: favicon(d.url || 'https://example.com'), alt: '' });
        const snippet = S.snippet(d, terms);
        const kinds = [...(hit.also || [d.kind])];
        const label = kinds.includes('bookmark') ? '★' : d.label;
        return h('li', { className: i === active ? 'active result' : 'result' },
            thumb,
            h('div', { className: 'grow' },
                h('span', { className: 'badge', textContent: label }), title,
                h('div', { className: 'meta' },
                    ...(d.tags || []).slice(0, 6).map(t => h('button', { type: 'button', className: 'tag', textContent: '#' + t, onclick: () => addFilter('#' + quote(t)) })),
                    d.host ? h('button', { type: 'button', className: 'tag host', textContent: d.host, onclick: () => addFilter('site:' + d.host) }) : null,
                    [d.where, d.author, d.at ? new Date(d.at).toLocaleDateString('ja-JP') : '', d.visits ? `${d.visits}回` : ''].filter(Boolean).join(' · ')),
                snippet ? h('div', { className: 'snippet' }, ...marked(snippet)) : null),
            h('div', { className: 'acts' },
                d.bookmarkId ? h('button', { type: 'button', className: 'small', textContent: 'タグ', title: 'タグを編集 (F2)', onclick: e => editTags(d, e.target.closest('li')) }) : null,
                !d.bookmarkId && safeHref(d.url) && d.kind !== 'archive' ? h('button', { type: 'button', className: 'small', textContent: '★追加', onclick: e => addBookmark(d, e.target) }) : null,
                d.archiveId ? h('button', { type: 'button', className: 'small', textContent: '元ページ', onclick: () => chrome.tabs.create({ url: d.url }) }) : null,
                h('button', { type: 'button', className: 'small', textContent: 'コピー', onclick: () => navigator.clipboard.writeText(d.url) })));
    }

    async function addBookmark(d, button) {
        await chrome.bookmarks.create({ parentId: (await V.getRoots()).other, title: V.buildTitle(d.title, d.tags || []), url: d.url });
        button.textContent = '✓';
        button.disabled = true;
        invalidate();
    }

    function editTags(d, li) {
        if (li.querySelector('.tag-edit')) return;
        const field = h('input', { type: 'text', value: (d.tags || []).join(' '), className: 'tag-edit', placeholder: 'タグ（スペース区切り）Enterで保存' });
        field.addEventListener('keydown', async e => {
            e.stopPropagation();
            if (e.key === 'Escape') { field.remove(); input.focus(); }
            if (e.key !== 'Enter' || e.isComposing) return;
            const tags = field.value.split(/[\s,、]+/).filter(Boolean);
            await applyOps('タグ編集', async ops => { ops.push(await updateTitle(d.bookmarkId, V.buildTitle(d.title, tags, d.rating))); return 1; });
            input.focus();
            update();
        });
        li.querySelector('.grow').append(field);
        field.focus();
    }

    function draw() {
        $('#results').replaceChildren(...hits.slice(0, shown).map(row));
        $('#more').hidden = hits.length <= shown;
        const { tags, sites } = S.facets(hits);
        const chip = (text, token) => h('button', { type: 'button', className: 'small', textContent: text, onclick: () => addFilter(token) });
        $('#facets').replaceChildren(
            ...tags.map(([t, n]) => chip(`#${t} ${n}`, '#' + quote(t))),
            ...sites.slice(0, 5).map(([s, n]) => chip(`${s} ${n}`, 'site:' + s)));
    }

    function status(text) { $('#search-status').textContent = text; }

    async function update() {
        const id = ++run;
        clearTimeout(semanticTimer);
        semanticAbort?.abort();
        const query = input.value.trim();
        const q = S.parse(query);
        const kinds = new Set([...document.querySelectorAll('#sources input[value]:checked')].map(i => i.value));
        // is: を指定した時はチェックボックスより優先
        const docs = (await loadCorpus()).filter(d => q.kinds.length ? q.kinds.includes(d.kind) : kinds.has(d.kind));
        if (id !== run) return;
        const result = S.search(docs, q, { sort: $('#sort').value });
        hits = S.dedupe(result.hits, V.urlKey);
        terms = q.terms;
        shown = PAGE;
        active = 0;
        draw();
        status(!query ? `最近のもの（索引 ${docs.length.toLocaleString()} 件）`
            : result.partial ? `すべての語を含むものは無いので、一部一致を表示（${hits.length} 件）`
                : `${hits.length.toLocaleString()} 件`);
        schedulePe(id, q.text);
        // 手が止まったら、言い回しが違っても意味が近いものを足す
        if ($('#semantic').checked && q.text.length >= 3 && $('#sort').value === 'relevance') {
            semanticTimer = setTimeout(() => addSemantic(id, q, docs), 600);
        }
    }

    // C28: PersonalEncyclopedia のエントリーも引く(PE につながるときだけ。つながらなければ何も出さない)
    let peTimer;
    function schedulePe(id, text) {
        clearTimeout(peTimer);
        const box = $('#pe-results');
        if (!text || text.length < 2) { box.hidden = true; return; }
        peTimer = setTimeout(async () => {
            const r = await chrome.runtime.sendMessage({ type: 'pe-search', q: text, limit: 8 }).catch(() => null);
            if (id !== run) return;
            if (!r?.ok || !r.results?.length) { box.hidden = true; return; }
            box.replaceChildren(
                h('div', { className: 'muted', textContent: `PE のエントリー ${r.results.length} 件` }),
                ...r.results.map(e => h('div', { className: 'pe-hit' },
                    h('strong', { textContent: e.title || '(無題)' }),
                    e.snippet ? h('div', { className: 'muted', textContent: e.snippet }) : null)));
            box.hidden = false;
        }, 400);
    }

    async function addSemantic(id, q, docs) {
        if (!(await embed.health())) {
            if (id === run) status($('#search-status').textContent + '（意味検索は停止中。Ctrl+Space で起動して実行）');
            return;
        }
        const controller = semanticAbort = new AbortController();
        const filtered = S.search(docs, { ...q, terms: [], not: q.not }).hits.map(x => x.d);
        let hist = 0;
        const target = filtered.filter(d => d.kind !== 'history' || hist++ < 3000);
        if (!target.length) return;
        try {
            const ranked = await window.BmtRetrieval.search(embed, q.text, target, hits.slice(0, 200).map(x => x.d), {
                signal: controller.signal, limit: 60,
                onProgress: (done, total) => { if (id === run && done < total) status(`意味検索の索引を作成中… ${done}/${total}（初回のみ）`); }
            });
            if (id !== run) return;
            const have = new Set(hits.map(x => V.urlKey(x.d.url)));
            const extra = ranked.filter(r => !have.has(V.urlKey(r.d.url))).slice(0, 15).map(r => ({ d: { ...r.d, label: '意味' } }));
            const keywordCount = hits.length;
            // キーワードで当たったものは上に残し、意味が近いだけのものは後ろに足す
            hits = [...hits, ...S.dedupe(extra, V.urlKey)];
            draw();
            status(`キーワード一致 ${keywordCount} 件 + 意味が近いもの ${hits.length - keywordCount} 件`);
        } catch (e) {
            if (e.name !== 'AbortError') status('意味検索に失敗: ' + e.message);
        }
    }

    function select(next) {
        const list = $('#results').children;
        list[active]?.classList.remove('active');
        active = Math.max(0, Math.min(next, hits.length - 1));
        if (active >= shown) { shown += PAGE; draw(); }
        $('#results').children[active]?.classList.add('active');
        $('#results').children[active]?.scrollIntoView({ block: 'nearest' });
    }

    let typing;
    input.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(update, 120); });
    input.addEventListener('keydown', async e => {
        if (e.isComposing) return;
        const hit = hits[active];
        if (e.key === 'ArrowDown') { e.preventDefault(); select(active + 1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); select(active - 1); }
        else if (e.key === 'Escape') { setQuery(''); }
        else if (e.key === 'F2' && hit?.d.bookmarkId) { e.preventDefault(); editTags(hit.d, $('#results').children[active]); }
        else if (e.key === ' ' && e.ctrlKey) {
            e.preventDefault();
            $('#semantic').checked = true;
            try { await window.BmtHub.ensureEmbed(status); update(); } catch (err) { status(err.message); }
        } else if (e.key === 'Enter' && hit) {
            e.preventDefault();
            remember(input.value.trim());
            const url = hit.d.archiveId ? viewerUrl(hit.d.archiveId) : safeHref(hit.d.url);
            // Ctrl+Enter は裏で開いて検索を続けられる
            if (url) await chrome.tabs.create({ url, active: !(e.ctrlKey || e.metaKey) });
        }
    });
    document.addEventListener('keydown', e => {
        if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !$('[data-view=search]').hidden) {
            e.preventDefault();
            input.focus();
            input.select();
        }
    });
    $('#sources').addEventListener('change', update);
    $('#sort').addEventListener('change', update);
    $('#more').addEventListener('click', () => { shown += PAGE * 2; draw(); });
    $('#pin').addEventListener('click', () => {
        const q = input.value.trim();
        if (!q) return;
        localStorage.setItem('bmt_saved_queries', JSON.stringify([...new Set([...pinned(), q])]));
        drawSaved();
    });

    drawSaved();
    const initial = new URLSearchParams(location.hash.slice(1)).get('q');
    if (initial) input.value = initial;
    input.focus();
    update();
    window.BmtSearchUi = { update, setQuery };
})();
