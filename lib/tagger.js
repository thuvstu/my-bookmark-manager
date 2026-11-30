/* タグ提案エンジン
 *   候補の出どころ: サイトが付けたタグ / 使っているタグとの一致 / 同じドメインの傾向 /
 *                   似たブックマークのタグ（埋め込み）/ 本文のキーワード（埋め込みで順位付け）
 * suggestCheap() は埋め込みなしで動くので service worker の保存パネルでも使う。 */
(function (root) {
    'use strict';

    // 表記ゆれ。左端が代表表記（lib/topics.js）
    const ALIASES = root.BMT_TOPICS || [];

    /** 比較用の形: 全半角・大文字小文字・カタカナ/ひらがな・区切り記号の違いを無視する */
    const fold = s => String(s || '').normalize('NFKC').toLowerCase()
        .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
        .replace(/[\s_\-.・]/g, '');
    const ALIAS = new Map(ALIASES.flatMap(([main, ...others]) => [main, ...others].map(a => [fold(a), main])));

    const STOP = new Set(('the a an and or of to in for on with by from at is are be this that it as how what why your you my new use using ' +
        'com www http https html php net org jp co io index page home top official site blog article news video watch youtube google amazon ' +
        'まとめ 方法 紹介 解説 公式 サイト ページ ホーム 一覧 トップ ブログ 記事 動画 画像 無料 最新 おすすめ 完全 版 使い方 作り方 やり方 とは こと もの ため よう これ それ あれ ' +
        '今回 今日 詳しく 利用 可能 必要 場合 以下 情報 内容 サービス 結果 一部 全て すべて 自分 私 方 人 時 日 年 月 分 件 ガイド 基本 基礎 コツ 選び方 vs ver 完全ガイド users user github').split(/\s+/).map(fold));

    // ── 文章中の語の一致 ──
    const matchers = new Map();
    function matcher(word) {
        if (!matchers.has(word)) {
            const w = word.normalize('NFKC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[_\s-]+/g, '[\\s_-]?');
            // 英字は単語の境目を要求する。2文字以下は大文字小文字も区別する
            matchers.set(word, /^[\x20-\x7e]+$/.test(word)
                ? new RegExp(`(?<![A-Za-z0-9])${w}(?![A-Za-z0-9+#])`, word.length <= 2 ? 'g' : 'gi')
                : new RegExp(w, 'gi'));
        }
        return matchers.get(word);
    }

    const aliasesOf = tag => ALIASES.find(group => group.some(a => fold(a) === fold(tag)));

    /** text の中に tag（と言い換え）が現れる回数 */
    function countMatches(text, tag) {
        if (!text || fold(tag).length < 1) return 0;
        let n = 0;
        for (const word of aliasesOf(tag) || [tag]) {
            if (word.length < 2 && !/^[A-Z]$/.test(word)) continue;
            n += (String(text).match(matcher(word)) || []).length;
        }
        return n;
    }

    /** text に現れる辞書の話題（代表表記） */
    const topicsIn = text => ALIASES.filter(group => group.some(word => String(text).match(matcher(word)))).map(group => group[0]);

    // 公開記事1053件の半分で語ごとの正解率90%以上だったもの（残り半分で96.8%）。
    // "AI" "GitHub" "デザイン" などは本文で何度触れても主題でないことが多いので入れない
    const RELIABLE = new Set(["Python", "AWS", "Azure", "Swift", "Git", "Go", "Java", "React", "TypeScript", "Rust", "SQL", "Docker", "機械学習", "Android", "Linux", "HTML", "Ruby"]);

    /** 学習データが無くても確実と言えるもの: 題名に出て、信頼できる語が本文で繰り返される。
     *  それ以外の語は、サイト側のタグにもある場合だけ */
    function strictSure(doc) {
        const title = String(doc.title || "").normalize("NFKC");
        const body = `${doc.description || ""} ${doc.text || ""}`.slice(0, 4000);
        const site = new Set([...(doc.siteTags || []), ...(doc.keywords || [])].map(t => fold(ALIAS.get(fold(t)) || t)));
        return topicsIn(title).filter(topic => {
            const inSite = site.has(fold(topic));
            if (RELIABLE.has(topic)) return inSite || countMatches(body, topic) >= 4;
            return inSite && countMatches(body, topic) >= 2;
        });
    }

    const domainOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

    /** vocabulary（使用中タグ）と別名表に寄せる */
    function canonical(tag, vocabulary, userAlias = {}) {
        const clean = String(tag || '').normalize('NFKC').replace(/^#+/, '').trim().replace(/[\s#]+/g, '_').slice(0, 40);
        const f = fold(clean);
        if (userAlias[f]) return userAlias[f];
        if (vocabulary.has(f)) return vocabulary.get(f);
        const main = ALIAS.get(f);
        if (main) return vocabulary.get(fold(main)) || main;
        return clean;
    }

    const usable = tag => {
        const f = fold(tag);
        return f.length >= 2 && f.length <= 24 && !STOP.has(f) && !/^\d+$/.test(f) && !/users入り$/.test(f) && !/^https?/.test(f);
    };

    /** カタカナ語・英単語（複合語）・漢字熟語を抜き出す */
    function phrases(text) {
        const s = String(text || '').normalize('NFKC');
        const found = s.match(/[A-Z][A-Za-z0-9+#]*(?:[ .\-][A-Z0-9][A-Za-z0-9+#]*){0,2}|[A-Za-z][A-Za-z0-9+#.\-]{1,}|[ァ-ヴ][ァ-ヴー・]{2,}|[一-龠々]{2,6}(?![みめきりちしけげせてねべれ])|[A-Za-z]{1,6}[一-龠々ァ-ヴー]{1,6}/g) || [];
        return found.map(p => p.replace(/[.\-・ ]+$/, '')).filter(usable);
    }

    /** 全ブックマークから語彙・ドメイン傾向を作る */
    function buildModel(links, { userAlias = {}, rejected = {} } = {}) {
        const vocabulary = new Map();
        const counts = new Map();
        for (const l of links) {
            for (const t of l.tags || []) {
                const f = fold(t);
                counts.set(f, (counts.get(f) || 0) + 1);
                if (!vocabulary.has(f)) vocabulary.set(f, t);
            }
        }
        const domains = new Map();
        for (const l of links) {
            const d = domainOf(l.url);
            const entry = domains.get(d) || { total: 0, tags: new Map() };
            entry.total++;
            for (const t of l.tags || []) entry.tags.set(fold(t), (entry.tags.get(fold(t)) || 0) + 1);
            domains.set(d, entry);
        }
        return { vocabulary, counts, domains, userAlias, rejected };
    }

    function collector(model) {
        const map = new Map();
        return {
            add(tag, score, why) {
                const name = canonical(tag, model.vocabulary, model.userAlias);
                if (!usable(name)) return;
                const f = fold(name);
                const c = map.get(f) || { tag: name, score: 0, why: [], sources: new Set() };
                // 同じ出どころは最大値だけ数える
                if (!c.sources.has(why)) { c.sources.add(why); c.why.push(why); c.score += score; }
                map.set(f, c);
            },
            result(limit) {
                for (const [f, c] of map) {
                    if (model.vocabulary.has(f)) c.score += 0.15;                       // 使い慣れたタグを優先
                    c.score -= Math.min(0.6, (model.rejected[f] || 0) * 0.15);          // 何度も外されたタグは下げる
                }
                return [...map.values()].filter(c => c.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
                    .map(({ tag, score, why }) => ({ tag, score: Math.min(1, score), why }));
            }
        };
    }

    /** @param doc {url,title,description,keywords:[],siteTags:[],text} */
    function addCheap(out, doc, model) {
        (doc.siteTags || []).slice(0, 12).forEach((t, i) => out.add(t, i < 5 ? 0.6 : 0.4, 'サイトのタグ'));
        (doc.keywords || []).slice(0, 10).forEach(t => out.add(t, 0.3, 'ページのキーワード'));

        const title = String(doc.title || '').normalize('NFKC');
        const hay = `${title} ${doc.url}`;
        for (const [f, tag] of model.vocabulary) {
            if (f.length < 2) continue;
            // 英字だけのタグは単語の境目を要求する（"Go" が "Google" に当たらないように）
            const hit = /^[a-z0-9+#]+$/.test(f)
                ? new RegExp(`(^|[^a-z0-9])${f.replace(/[+#]/g, '\\$&')}($|[^a-z0-9])`, 'i').test(hay)
                : fold(title).includes(f);
            if (hit) out.add(tag, 0.55, 'タイトルに一致');
        }
        for (const main of topicsIn(title)) out.add(main, 0.45, 'タイトルの語');

        const d = model.domains.get(domainOf(doc.url));
        if (d && d.total >= 3) {
            for (const [f, n] of d.tags) {
                if (n >= 3 && n / d.total >= 0.5) out.add(model.vocabulary.get(f), 0.5 * (n / d.total), 'このサイトでよく付ける');
            }
        }
    }

    function suggestCheap(doc, model, limit = 8) {
        const out = collector(model);
        addCheap(out, doc, model);
        for (const p of phrases(doc.title).slice(0, 6)) out.add(p, 0.2, 'タイトルの語');
        return out.result(limit);
    }

    const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
    const docLine = d => `title: ${d.title || 'none'} | text: ${(d.siteTags || []).join(' ')} ${d.description || ''} ${(d.text || '').slice(0, 800)}`.slice(0, 1500);

    /**
     * 複数文書の一括提案。
     * @param docs     提案対象
     * @param tagged   タグ付き済み（{..doc, tags}）= 近傍の手本
     * @returns docs と同じ順の [{tag, score, why[]}]
     */
    async function suggestMany(embed, docs, tagged, model, { signal, onProgress, limit = 8 } = {}) {
        const exemplarVecs = tagged.length ? await embed.embedTexts(tagged.map(docLine), { signal }) : [];
        const docVecs = await embed.embedTexts(docs.map(docLine), { signal, onProgress });

        // 文書をまたいで頻出する語は特徴にならない
        const df = new Map();
        const bags = docs.map(d => {
            const tf = new Map();
            const add = (text, weight) => phrases(text).forEach(p => {
                const f = fold(p);
                const e = tf.get(f) || { phrase: p, n: 0 };
                e.n += weight;
                tf.set(f, e);
            });
            add(d.title, 3);
            add(d.description, 2);
            add((d.text || '').slice(0, 3000), 1);
            for (const f of tf.keys()) df.set(f, (df.get(f) || 0) + 1);
            return tf;
        });
        const total = docs.length + tagged.length;
        const candidates = bags.map(tf => [...tf]
            .filter(([, e]) => e.n >= 2)
            .map(([f, e]) => ({ phrase: e.phrase, w: e.n * Math.log(1 + total / (df.get(f) || 1)) }))
            .sort((a, b) => b.w - a.w).slice(0, 10).map(e => e.phrase));
        const unique = [...new Set(candidates.flat())];
        const phraseVecs = unique.length ? await embed.embedTexts(unique.map(p => `task: search result | query: ${p}`), { signal }) : [];
        const phraseVec = new Map(unique.map((p, i) => [p, phraseVecs[i]]));

        return docs.map((doc, i) => {
            const out = collector(model);
            addCheap(out, doc, model);

            // 似たブックマーク上位8件のタグを、似ている度合いで重み付け投票
            const near = exemplarVecs.map((v, j) => ({ j, s: dot(docVecs[i], v) }))
                .filter(n => tagged[n.j].url !== doc.url)
                .sort((a, b) => b.s - a.s).slice(0, 8);
            if (near.length) {
                const floor = near[near.length - 1].s - 0.02;
                const weights = near.map(n => Math.max(0, n.s - floor) ** 2);
                const sum = weights.reduce((a, b) => a + b, 0) || 1;
                const votes = new Map();
                near.forEach((n, k) => (tagged[n.j].tags || []).forEach(t => {
                    const v = votes.get(t) || { share: 0, best: 0 };
                    v.share += weights[k] / sum;
                    v.best = Math.max(v.best, n.s);
                    votes.set(t, v);
                }));
                // いちばん近いものでも似ていなければ票を採らない
                for (const [tag, v] of votes) if (v.share >= 0.2 && v.best >= 0.45) out.add(tag, 0.9 * v.share, '似たブックマーク');
            }

            const ranked = candidates[i].map(p => ({ p, s: dot(docVecs[i], phraseVec.get(p)) })).sort((a, b) => b.s - a.s);
            ranked.slice(0, 4).forEach((r, k) => out.add(r.p, 0.35 - k * 0.05, '本文のキーワード'));
            return out.result(limit);
        });
    }

    /** 迷う候補だけ Qwen に「合う/合わない」を1トークンで聞く */
    async function verify(llm, doc, suggestions, { signal } = {}) {
        const out = [];
        let asked = 0;
        for (const s of suggestions) {
            // 1回の判定が数秒かかるので、迷う上位3件だけ聞く
            if (s.score >= 0.8 || s.score < 0.25 || asked >= 3) { out.push(s); continue; }
            asked++;
            const text = `ブックマーク: ${doc.title}\n${(doc.description || doc.text || '').slice(0, 200)}\n\nタグ: ${s.tag}`;
            const r = await llm.judge('タグがブックマークの主題を表しているか判定する。', ['合う（主題を表す）', '合わない（無関係か、一部に出るだけ）'], text, { signal });
            const yes = r.probs[0] / ((r.probs[0] + r.probs[1]) || 1);
            out.push({ ...s, score: yes >= 0.5 ? Math.max(s.score, 0.5 + yes * 0.4) : Math.min(s.score, yes * 0.4), why: [...s.why, `Qwen ${Math.round(yes * 100)}%`] });
        }
        return out.sort((a, b) => b.score - a.score);
    }

    /** Qwen に自由にタグを考えさせる（1件15秒前後） */
    async function generate(llm, doc, model, { signal } = {}) {
        const known = [...model.counts].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([f]) => model.vocabulary.get(f));
        const out = await llm.json(
            `ブックマークに付ける短いタグを2〜4個選ぶ。内容の主題・分野・技術名にする。サイト名や「記事」「まとめ」のような一般語は避ける。合うものがあれば次の既存タグを使う: ${known.join(', ')}`,
            `${doc.title}\n${(doc.siteTags || []).slice(0, 8).join(', ')}\n${(doc.description || doc.text || '').slice(0, 300)}`,
            { type: 'object', required: ['tags'], properties: { tags: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', maxLength: 20 } } } },
            { signal, maxTokens: 80 });
        return [...new Set(out.tags.map(t => canonical(t, model.vocabulary, model.userAlias)).filter(usable))];
    }

    /** 統合した方がよさそうなタグの組。[{from, to, why}]（件数の多い方に寄せる） */
    function mergeSuggestions(counts /* Map<tag, n> */, userAlias = {}) {
        const groups = new Map();
        for (const [tag, n] of counts) {
            const f = fold(tag);
            const key = fold(userAlias[f] || ALIAS.get(f) || tag).replace(/(.{3,})s$/, '$1').replace(/ー$/, '');
            (groups.get(key) || groups.set(key, []).get(key)).push({ tag, n });
        }
        return [...groups.values()].filter(g => g.length > 1).flatMap(g => {
            const [to, ...rest] = g.sort((a, b) => b.n - a.n);
            return rest.map(r => ({ from: r.tag, to: to.tag, count: r.n }));
        });
    }

    root.BmtTagger = { countMatches, topicsIn, strictSure, fold, canonical, phrases, buildModel, suggestCheap, suggestMany, verify, generate, mergeSuggestions };
})(typeof window !== 'undefined' ? window : globalThis);
