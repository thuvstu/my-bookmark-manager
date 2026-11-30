/* 検索の中身（UI非依存）
 * 書式: 語 "完全一致" -除外 #タグ tag:x site:x in:フォルダ by:作者 is:bookmark after:2026-01 before:7d rating:3 */
(function (root) {
    'use strict';

    /** 全半角・大小・カタカナ/ひらがなを区別しない形。1文字ずつ対応が取れる変換だけにする */
    const fold = s => String(s || '').normalize('NFKC').toLowerCase()
        .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));

    const KINDS = {
        bookmark: 'bookmark', bm: 'bookmark', ブックマーク: 'bookmark', history: 'history', 履歴: 'history',
        clip: 'clip', クリップ: 'clip', archive: 'archive', 魚拓: 'archive', item: 'item', like: 'item', いいね: 'item'
    };

    /** "2026" "2026-03" "2026-03-05" "7d" "2w" "3m" "1y" → [開始, 終了] */
    function parseDate(v, now = Date.now()) {
        let m = v.match(/^(\d+)([dwmy])$/);
        if (m) { const t = now - Number(m[1]) * { d: 1, w: 7, m: 30, y: 365 }[m[2]] * 86400000; return [t, t]; }
        m = v.match(/^(\d{4})(?:[-/](\d{1,2}))?(?:[-/](\d{1,2}))?$/);
        if (!m) return null;
        const [, y, mo, d] = m;
        const start = new Date(+y, mo ? mo - 1 : 0, d || 1).getTime();
        const end = d ? new Date(+y, mo - 1, +d + 1).getTime() : mo ? new Date(+y, +mo, 1).getTime() : new Date(+y + 1, 0, 1).getTime();
        return [start, end];
    }

    function parse(query) {
        const q = { terms: [], not: [], tags: [], notTags: [], sites: [], notSites: [], folders: [], authors: [], kinds: [], after: null, before: null, rating: 0, text: '' };
        const re = /(-?)(?:([a-z]+):)?("([^"]*)"|\S+)/giu;
        const words = [];
        for (const m of String(query || '').normalize('NFKC').matchAll(re)) {
            const neg = m[1] === '-';
            let key = (m[2] || '').toLowerCase();
            let value = m[4] ?? m[3];
            if (!key && value.startsWith('#') && value.length > 1) { key = 'tag'; value = value.slice(1); }
            if (!value) continue;
            const v = fold(value);
            if (key === 'tag') (neg ? q.notTags : q.tags).push(v);
            else if (key === 'site') (neg ? q.notSites : q.sites).push(v);
            else if (key === 'in') q.folders.push(v);
            else if (key === 'by') q.authors.push(v);
            else if (key === 'is' && KINDS[v]) q.kinds.push(KINDS[v]);
            else if (key === 'after' && parseDate(v)) q.after = parseDate(v)[0];
            else if (key === 'before' && parseDate(v)) q.before = parseDate(v)[1];
            else if (key === 'rating') q.rating = Number(v.replace(/\D/g, '')) || 0;
            else {
                // 知らない "xxx:" は普通の語として扱う（URL の貼り付けなど）
                const word = key ? `${key}:${value}` : value;
                (neg ? q.not : q.terms).push(fold(word));
                if (!neg) words.push(word);
            }
        }
        q.text = words.join(' ');
        return q;
    }

    /** 検索対象1件を準備する。doc: {kind,title,url,tags,where,author,body,at,visits,rating} */
    function prepare(d) {
        let host = '';
        try { host = new URL(d.url).hostname.replace(/^www\./, ''); } catch { /* URL なし */ }
        d.host = host;
        d.body = d.body || '';
        d.f = {
            title: fold(d.title), url: fold(d.url), tags: (d.tags || []).map(fold),
            where: fold(`${d.where || ''} ${d.author || ''}`), body: fold(d.body)
        };
        return d;
    }

    function passes(d, q) {
        if (q.kinds.length && !q.kinds.includes(d.kind)) return false;
        // 前方一致（#go が django に当たらないように）
        if (q.tags.some(t => !d.f.tags.some(x => x.startsWith(t)))) return false;
        if (q.notTags.some(t => d.f.tags.some(x => x.startsWith(t)))) return false;
        if (q.sites.length && !q.sites.some(s => d.host.includes(s))) return false;
        if (q.notSites.some(s => d.host.includes(s))) return false;
        if (q.folders.some(f => !fold(d.where).includes(f))) return false;
        if (q.authors.some(a => !fold(d.author).includes(a))) return false;
        if (q.after !== null && !(d.at >= q.after)) return false;
        if (q.before !== null && !(d.at < q.before)) return false;
        if (q.rating && !(d.rating >= q.rating)) return false;
        return !q.not.some(t => d.f.title.includes(t) || d.f.url.includes(t) || d.f.body.includes(t) || d.f.tags.some(x => x.includes(t)));
    }

    function termScore(d, t) {
        let s = 0;
        const i = d.f.title.indexOf(t);
        if (i >= 0) s += i === 0 || /[^a-z0-9]/.test(d.f.title[i - 1]) ? 14 : 10;
        if (d.f.tags.includes(t)) s += 12;
        else if (d.f.tags.some(x => x.includes(t))) s += 7;
        if (d.f.url.includes(t)) s += 4;
        if (d.f.where.includes(t)) s += 3;
        const b = d.f.body.indexOf(t);
        if (b >= 0) s += b < 300 ? 3 : 2;
        return s;
    }

    /** よく使う・最近のものを少しだけ上げる */
    function prior(d, now) {
        const kind = { bookmark: 5, archive: 4, clip: 3, item: 2, history: 0 }[d.kind] || 0;
        const age = d.at ? (now - d.at) / 86400000 : 3650;
        return kind + Math.min(4, Math.log2(1 + (d.visits || 0))) + 4 / (1 + age / 14) + (d.rating || 0);
    }

    /**
     * @returns {{hits:[{d,score}], partial:boolean}} 全語一致が無ければ、一部一致を partial として返す
     */
    function search(docs, q, { sort = 'relevance', now = Date.now() } = {}) {
        const all = [], some = [];
        for (const d of docs) {
            if (!passes(d, q)) continue;
            let score = prior(d, now), matched = 0;
            for (const t of q.terms) {
                const s = termScore(d, t);
                if (s) { matched++; score += s; }
            }
            if (matched === q.terms.length) all.push({ d, score });
            else if (matched) some.push({ d, score: score + matched * 100 });
        }
        const partial = !all.length && some.length > 0;
        const hits = partial ? some : all;
        const by = {
            relevance: q.terms.length ? (a, b) => b.score - a.score : (a, b) => (b.d.at || 0) - (a.d.at || 0),
            newest: (a, b) => (b.d.at || 0) - (a.d.at || 0),
            oldest: (a, b) => (a.d.at || Infinity) - (b.d.at || Infinity),
            visits: (a, b) => (b.d.visits || 0) - (a.d.visits || 0)
        }[sort];
        return { hits: hits.sort(by), partial };
    }

    /** 同じURLは1件にまとめる（クリップと魚拓は別物として残す）。情報は寄せる */
    function dedupe(hits, keyOf) {
        const rank = { bookmark: 0, item: 1, history: 2 };
        const byKey = new Map();
        const out = [];
        for (const hit of hits) {
            if (!(hit.d.kind in rank)) { out.push(hit); continue; }
            const key = keyOf(hit.d.url);
            const old = byKey.get(key);
            if (!old) {
                const merged = { ...hit, also: new Set([hit.d.kind]) };
                byKey.set(key, merged);
                out.push(merged);
                continue;
            }
            old.also.add(hit.d.kind);
            const visits = Math.max(old.d.visits || 0, hit.d.visits || 0);
            const thumb = old.d.thumb || hit.d.thumb;
            if (rank[hit.d.kind] < rank[old.d.kind]) old.d = { ...hit.d, visits, thumb };
            else old.d = { ...old.d, visits, thumb };
        }
        return out;
    }

    /** 絞り込み候補（件数の多いタグとサイト） */
    function facets(hits, limit = 8) {
        const tags = new Map(), sites = new Map();
        for (const { d } of hits) {
            for (const t of d.tags || []) tags.set(t, (tags.get(t) || 0) + 1);
            if (d.host) sites.set(d.host, (sites.get(d.host) || 0) + 1);
        }
        const top = m => [...m].sort((a, b) => b[1] - a[1]).slice(0, limit);
        return { tags: top(tags), sites: top(sites) };
    }

    /** 一致箇所を [{text, hit}] に分ける。fold は文字数を変えない範囲で使う */
    function highlight(text, terms) {
        const s = String(text || '').normalize('NFKC');
        const f = fold(s);
        if (f.length !== s.length || !terms.length) return [{ text: s, hit: false }];
        const mask = new Array(s.length).fill(false);
        for (const t of terms) {
            if (!t) continue;
            for (let i = f.indexOf(t); i >= 0; i = f.indexOf(t, i + t.length)) mask.fill(true, i, i + t.length);
        }
        const out = [];
        for (let i = 0; i < s.length; i++) {
            if (!out.length || out[out.length - 1].hit !== mask[i]) out.push({ text: '', hit: mask[i] });
            out[out.length - 1].text += s[i];
        }
        return out;
    }

    function snippet(d, terms) {
        const hit = terms.map(t => d.f.body.indexOf(t)).filter(i => i >= 0).sort((a, b) => a - b)[0];
        if (hit === undefined) return '';
        const body = d.body.normalize('NFKC');
        return (hit > 40 ? '…' : '') + body.slice(Math.max(0, hit - 40), hit + 110) + '…';
    }

    root.BmtSearch = { fold, parse, parseDate, prepare, search, dedupe, facets, highlight, snippet };
})(typeof window !== 'undefined' ? window : globalThis);
