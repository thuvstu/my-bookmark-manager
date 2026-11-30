/* ハイブリッド検索（UI非依存）: 本文を分割して埋め込み、キーワード順位と RRF で統合する */
(function (root) {
    'use strict';
    const CHUNK = 900;
    const MAX_CHUNKS = 5;
    const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

    /** doc: {kind,title,url,tags,body} → 埋め込む文のリスト（先頭はタイトル+冒頭） */
    function chunks(d) {
        const title = d.title || 'none';
        let host = '';
        try { host = new URL(d.url).hostname; } catch { /* URL なし */ }
        const out = [`title: ${title} | text: ${host} ${(d.tags || []).join(' ')} ${d.body.slice(0, CHUNK)}`];
        // 履歴は件数が多いので先頭だけ
        const limit = d.kind === 'history' ? 1 : MAX_CHUNKS;
        for (let i = CHUNK, n = 1; i < d.body.length && n < limit; i += CHUNK - 100, n++) {
            out.push(`title: ${title} | text: ${d.body.slice(i, i + CHUNK)}`);
        }
        return out;
    }

    /**
     * @param keywordRanked キーワード検索の順位（doc の配列）
     * @returns [{d, score, passage}] 本文のうち最も質問に近い箇所を passage にする
     */
    async function search(embed, query, docs, keywordRanked = [], { signal, onProgress, limit = 100 } = {}) {
        const texts = [], owner = [];
        docs.forEach((d, i) => chunks(d).forEach((t, c) => { texts.push(t); owner.push([i, c]); }));
        const [qv] = await embed.embedTexts([`task: search result | query: ${query}`], { signal });
        const vecs = await embed.embedTexts(texts, { signal, onProgress });

        const best = new Array(docs.length);
        vecs.forEach((v, j) => {
            const [i, c] = owner[j];
            const s = dot(qv, v);
            if (!best[i] || s > best[i].s) best[i] = { s, c };
        });
        const semantic = docs.map((d, i) => ({ d, i })).sort((a, b) => best[b.i].s - best[a.i].s);
        const kwRank = new Map(keywordRanked.map((d, i) => [d, i]));
        return semantic.map(({ d, i }, rank) => {
            const k = kwRank.get(d);
            const { c, s } = best[i];
            return {
                d,
                similarity: s,
                score: 1 / (30 + rank) + (k === undefined ? 0 : 1 / (30 + k)),
                passage: c ? d.body.slice(CHUNK + (c - 1) * (CHUNK - 100), CHUNK + (c - 1) * (CHUNK - 100) + CHUNK) : d.body.slice(0, CHUNK)
            };
        }).sort((a, b) => b.score - a.score).slice(0, limit);
    }

    root.BmtRetrieval = { search, chunks };
})(window);
