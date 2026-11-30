/* 自分のタグ付け済みブックマークから学習し、「確実」と言えるタグだけを選ぶ（UI非依存）
 *
 *  1段目: タグごとの線形分類器（埋め込みベクトル）と、似たものの投票
 *  2段目: それらと文字の一致などを合わせて「このタグが正しい確率」を出す
 *  閾値  : 学習に使っていないデータで答え合わせし、正解率が目標を超える点を実測で決める */
(function (root) {
    'use strict';
    const T = root.BmtTagger;
    const MIN_SUPPORT = 4;     // これ未満のタグは分類器を作らない
    const NEIGHBORS = 24;
    const VERSION = 2;

    const dot = (a, b) => {
        let s = 0, i = 0;
        for (const end = a.length - 3; i < end; i += 4) s += a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3];
        for (; i < a.length; i++) s += a[i] * b[i];
        return s;
    };
    const sigmoid = z => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
    const domainOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
    const pause = () => new Promise(r => setTimeout(r, 0));

    /** 再現性のある乱数 */
    const rng = seed => { let s = seed >>> 0 || 1; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); };

    function centered(v, mean) {
        const out = new Float32Array(v.length);
        let n = 0;
        for (let i = 0; i < v.length; i++) { out[i] = v[i] - mean[i]; n += out[i] * out[i]; }
        n = Math.sqrt(n) || 1;
        for (let i = 0; i < out.length; i++) out[i] /= n;
        return out;
    }

    function meanOf(vectors) {
        const mean = new Float32Array(vectors[0].length);
        for (const v of vectors) for (let i = 0; i < v.length; i++) mean[i] += v[i] / vectors.length;
        return mean;
    }

    /** 正例が少なくても偏らないように重みを付けたロジスティック回帰（SGD） */
    function trainBinary(X, positives, seed) {
        const dim = X[0].length;
        const w = new Float32Array(dim);
        let b = 0;
        const rand = rng(seed);
        const pos = [...positives];
        const neg = [];
        for (let i = 0; i < X.length; i++) if (!positives.has(i)) neg.push(i);
        // 負例は正例の8倍（最低150）に間引く
        for (let i = neg.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [neg[i], neg[j]] = [neg[j], neg[i]]; }
        const sample = [...pos.map(i => [i, 1]), ...neg.slice(0, Math.max(120, pos.length * 6)).map(i => [i, 0])];
        const posWeight = Math.min(8, (sample.length - pos.length) / (pos.length || 1));
        for (let epoch = 0; epoch < 14; epoch++) {
            const rate = 3 / (1 + epoch * 0.3);
            for (let i = sample.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [sample[i], sample[j]] = [sample[j], sample[i]]; }
            for (const [index, y] of sample) {
                const x = X[index];
                const g = (sigmoid(dot(w, x) + b) - y) * (y ? posWeight : 1) * rate;
                for (let d = 0; d < dim; d++) w[d] -= g * x[d] + rate * 1e-4 * w[d];
                b -= g * 0.1;
            }
        }
        return { w, b };
    }

    /** 手本の集合（タグ分類器 + 近傍用ベクトル + 文字一致用の語彙） */
    async function fitBase(docs, vectors, userAlias, { signal, onProgress } = {}) {
        const mean = meanOf(vectors);
        const X = vectors.map(v => centered(v, mean));
        const tagger = T.buildModel(docs, { userAlias });
        const byTag = new Map();
        docs.forEach((d, i) => (d.tags || []).forEach(t => {
            const f = T.fold(t);
            (byTag.get(f) || byTag.set(f, new Set()).get(f)).add(i);
        }));
        const classifiers = new Map();
        let done = 0;
        for (const [f, set] of byTag) {
            signal?.throwIfAborted();
            if (set.size >= MIN_SUPPORT && set.size < X.length) classifiers.set(f, trainBinary(X, set, done + 11));
            if (++done % 10 === 0) { onProgress?.(done, byTag.size); await pause(); }
        }
        return {
            mean, X, classifiers, tagger,
            docs: docs.map(d => ({ url: d.url, tags: (d.tags || []).map(t => T.fold(t)) }))
        };
    }

    /** 文書に対する候補タグと特徴量 */
    function candidates(base, doc, vector, extra = {}) {
        const x = centered(vector, base.mean);
        const rows = new Map();
        const row = f => rows.get(f) || rows.set(f, { lr: 0, share: 0, best: 0, title: 0, body: 0, site: 0, count: 0 }).get(f);

        const lr = [];
        for (const [f, c] of base.classifiers) lr.push([f, sigmoid(dot(c.w, x) + c.b)]);
        lr.sort((a, b) => b[1] - a[1]);
        const lrMap = new Map(lr);
        lr.slice(0, 8).forEach(([f]) => row(f));

        const near = base.X.map((v, j) => ({ j, s: dot(x, v) }))
            .filter(n => base.docs[n.j].url !== doc.url)
            .sort((a, b) => b.s - a.s).slice(0, NEIGHBORS);
        const floor = near.length ? near[near.length - 1].s - 0.02 : 0;
        const total = near.reduce((a, n) => a + (n.s - floor) ** 2, 0) || 1;
        for (const n of near) {
            for (const f of base.docs[n.j].tags) {
                const r = row(f);
                r.share += (n.s - floor) ** 2 / total;
                r.best = Math.max(r.best, n.s);
                r.count += 1 / NEIGHBORS;
            }
        }

        const text = `${doc.description || ''} ${doc.text || ''}`.slice(0, 4000);
        const title = String(doc.title || '').normalize('NFKC');
        for (const [f, tag] of base.tagger.vocabulary) {
            if (T.countMatches(title, tag)) row(f).title = 1;
        }
        // 辞書の話題は、まだ使っていないタグでも候補にする
        for (const main of T.topicsIn(title)) row(T.fold(T.canonical(main, base.tagger.vocabulary, base.tagger.userAlias))).title = 1;
        for (const [f, r] of rows) {
            const tag = base.tagger.vocabulary.get(f) || T.canonical(f, base.tagger.vocabulary, base.tagger.userAlias);
            r.tag = tag;
            r.body = T.countMatches(text, tag);
        }
        for (const t of [...(doc.siteTags || []), ...(doc.keywords || [])]) {
            const tag = T.canonical(t, base.tagger.vocabulary, base.tagger.userAlias);
            const f = T.fold(tag);
            if (base.tagger.vocabulary.has(f)) { const r = row(f); r.site = 1; r.tag = base.tagger.vocabulary.get(f); }
        }
        const domain = base.tagger.domains.get(domainOf(doc.url));
        const topLr = lr[0]?.[1] || 1;

        const lrRank = new Map(lr.map(([f], i) => [f, i]));
        const confident = lr.filter(e => e[1] > 0.5).length;
        const head = text.slice(0, 300);
        const views = extra.views;
        return [...rows].map(([f, r]) => {
            const lrP = lrMap.get(f) || 0;
            const support = base.tagger.counts.get(f) || 0;
            const inDomain = domain && domain.total >= 3 ? (domain.tags.get(f) || 0) / domain.total : 0;
            const bodyScore = Math.min(1, Math.log1p(r.body) / 3);
            const name = r.tag || base.tagger.vocabulary.get(f) || f;
            // タグ名そのものの埋め込みと、題名・本文の近さ（手本が少ないタグにも効く）
            const tagVec = extra.tagVectors?.get(f);
            const nameTitle = tagVec && views ? dot(tagVec, views.title) : 0;
            const nameBody = tagVec && views ? dot(tagVec, views.body) : 0;
            const density = text.length ? Math.min(3, r.body / (text.length / 1000)) / 3 : 0;
            const early = T.countMatches(head, name) ? 1 : 0;
            return {
                f, tag: r.tag || base.tagger.vocabulary.get(f) || f,
                known: support > 0,
                why: [lrP > 0.7 && '分類器', r.share > 0.3 && '似たブックマーク', r.title && 'タイトルに一致', r.body > 2 && '本文に頻出', r.site && 'サイトのタグ', inDomain > 0.5 && 'このサイトの傾向'].filter(Boolean),
                features: [
                    1, lrP, lrP * lrP, lrP / (topLr || 1), r.share, r.share * r.share, Math.max(0, r.best),
                    r.title, bodyScore, r.title * bodyScore, r.site, r.site * r.title, inDomain,
                    Math.min(1, Math.log1p(support) / 6), base.classifiers.has(f) ? 1 : 0, lrP * r.share,
                    1 / (1 + (lrRank.get(f) ?? 50)), r.count, nameTitle, nameBody, density, early,
                    Math.min(1, r.body / 20), Math.min(1, confident / 5), Math.min(1, text.length / 4000), /^[ -~]+$/.test(name) ? 1 : 0
                ]
            };
        });
    }

    const BINS = 32;
    const LEAF_MIN = 25;

    async function trainBoost(rows, { rounds = 160, depth = 4, rate = 0.07, lambda = 4, tick } = {}) {
        const n = rows.length, dim = rows[0].features.length;
        const edges = [], binned = [];
        for (let d = 0; d < dim; d++) {
            const sorted = Float64Array.from(rows, r => r.features[d]).sort();
            const cut = [...new Set(Array.from({ length: BINS - 1 }, (_, i) => sorted[Math.floor((i + 1) * n / BINS)]))];
            edges.push(cut);
            binned.push(Uint8Array.from(rows, r => { let b = 0; while (b < cut.length && r.features[d] > cut[b]) b++; return b; }));
        }
        const positives = rows.reduce((a, r) => a + r.y, 0);
        const bias = Math.log((positives + 1) / (n - positives + 1));
        const score = new Float64Array(n).fill(bias);
        const g = new Float64Array(n), h = new Float64Array(n);
        const trees = [];

        const grow = (index, level) => {
            let G = 0, H = 0;
            for (const i of index) { G += g[i]; H += h[i]; }
            const leaf = () => { const value = -rate * G / (H + lambda); for (const i of index) score[i] += value; return { v: value }; };
            if (level === depth || index.length < LEAF_MIN * 2) return leaf();
            let best = null;
            const parent = G * G / (H + lambda);
            const sg = new Float64Array(BINS), sh = new Float64Array(BINS), sc = new Int32Array(BINS);
            for (let d = 0; d < dim; d++) {
                sg.fill(0); sh.fill(0); sc.fill(0);
                const column = binned[d];
                for (const i of index) { const b = column[i]; sg[b] += g[i]; sh[b] += h[i]; sc[b]++; }
                let gl = 0, hl = 0, cl = 0;
                for (let b = 0; b < edges[d].length; b++) {
                    gl += sg[b]; hl += sh[b]; cl += sc[b];
                    if (cl < LEAF_MIN || index.length - cl < LEAF_MIN) continue;
                    const gain = gl * gl / (hl + lambda) + (G - gl) ** 2 / (H - hl + lambda) - parent;
                    if (gain > 1e-6 && (!best || gain > best.gain)) best = { gain, d, b };
                }
            }
            if (!best) return leaf();
            const column = binned[best.d];
            return {
                d: best.d, t: edges[best.d][best.b],
                l: grow(index.filter(i => column[i] <= best.b), level + 1),
                r: grow(index.filter(i => column[i] > best.b), level + 1)
            };
        };

        const all = Array.from({ length: n }, (_, i) => i);
        for (let round = 0; round < rounds; round++) {
            for (let i = 0; i < n; i++) { const p = sigmoid(score[i]); g[i] = p - rows[i].y; h[i] = Math.max(1e-6, p * (1 - p)); }
            trees.push(grow(all, 0));
            if (round % 8 === 7) { tick?.(round + 1, rounds); await pause(); }
        }
        return { bias, trees };
    }

    function metaP(model, features) {
        let z = model.bias;
        for (let node of model.trees) {
            while (node.v === undefined) node = features[node.d] <= node.t ? node.l : node.r;
            z += node.v;
        }
        return sigmoid(z);
    }

    /** 確率の高い順に見て、正解率が target を保てる一番低い点。作れなければ null */
    function pickThreshold(scored, target) {
        const sorted = [...scored].sort((a, b) => b.p - a.p);
        let right = 0, best = null;
        sorted.forEach((s, i) => {
            right += s.y;
            const n = i + 1;
            // 件数が少ないうちは偶然の可能性があるので、控えめに見積もった正解率で判断する
            if (n >= 20 && (right + 0.5) / (n + 1) >= target) best = { threshold: s.p, precision: right / n, count: n };
        });
        return best;
    }

    /**
     * @param docs    [{url,title,description,text,keywords,siteTags,tags}] タグ付き
     * @param vectors docs と同じ順
     */
    async function train(docs, vectors, { userAlias = {}, target = 0.95, folds = 4, tagVectors, views, signal, onProgress = () => {} } = {}) {
        if (docs.length < 40) return { ready: false, size: docs.length };
        const rows = [];
        for (let k = 0; k < folds; k++) {
            const keep = docs.map((_, i) => i).filter(i => i % folds !== k);
            const base = await fitBase(keep.map(i => docs[i]), keep.map(i => vectors[i]), userAlias,
                { signal, onProgress: (d, t) => onProgress(`答え合わせ中 ${k + 1}/${folds}（${d}/${t}タグ）`) });
            for (let i = k; i < docs.length; i += folds) {
                const truth = new Set((docs[i].tags || []).map(t => T.fold(t)));
                // サイトのタグが正解そのもの（取り込み元）の場合があるので、答え合わせでは使わない
                for (const c of candidates(base, { ...docs[i], siteTags: docs[i].labelsFromSite ? [] : docs[i].siteTags }, vectors[i], { tagVectors, views: views?.(docs[i]) })) {
                    rows.push({ features: c.features, y: truth.has(c.f) ? 1 : 0, doc: i, known: c.known });
                }
                if (i % 40 === 0) await pause();
            }
        }
        // 2段目も、学習した行と別の行で採点する
        const halves = [0, 1].map(h => rows.filter(r => Math.floor(r.doc / folds) % 2 === h));
        const scored = [];
        for (const [h, half] of halves.entries()) {
            const w = await trainBoost(halves[1 - h], { tick: (d, t) => onProgress(`判定の学習中 ${h + 1}/3（${d}/${t}）`) });
            for (const r of half) if (r.known) scored.push({ p: metaP(w, r.features), y: r.y, doc: r.doc });
        }
        const coverageAt = t => new Set(scored.filter(s => s.p >= t).map(s => s.doc)).size / docs.length;
        const levels = Object.fromEntries([0.97, 0.95, 0.9].map(goal => {
            const found = pickThreshold(scored, goal);
            if (!found) return [goal, null];
            const threshold = Math.max(0.6, found.threshold);
            return [goal, { threshold, precision: found.precision, coverage: coverageAt(threshold) }];
        }));
        const picked = levels[target] ?? null;
        onProgress('仕上げの学習中');
        const base = await fitBase(docs, vectors, userAlias, { signal });
        return {
            ready: true,
            version: VERSION,
            size: docs.length,
            base,
            tagVectors,
            meta: await trainBoost(rows, { tick: (d, t) => onProgress(`判定の学習中 3/3（${d}/${t}）`) }),
            // 目標に届かない基準では自動では付けない
            levels,
            threshold: picked?.threshold ?? null,
            stats: { precision: picked?.precision ?? null, coverage: picked?.coverage ?? 0, tags: base.classifiers.size }
        };
    }

    /** @returns [{tag, p, sure, why}] 確率の高い順 */
    function predict(model, doc, vector, views) {
        if (!model?.ready || model.version !== VERSION) return [];
        return candidates(model.base, doc, vector, { tagVectors: model.tagVectors, views })
            .filter(c => c.known || c.why.includes('タイトルに一致'))
            .map(c => {
                const p = metaP(model.meta, c.features);
                return { tag: c.tag, p, why: c.why, sure: c.known && model.threshold !== null && p >= model.threshold };
            })
            .sort((a, b) => b.p - a.p);
    }

    const unit = v => { const n = Math.hypot(...v) || 1; return Float32Array.from(v, x => x / n); };

    /**
     * 文書を埋め込む。分類器には「本文」と「題名」の埋め込みを連結して渡す。
     * @param embed (texts) => Promise<正規化済みベクトル[]>
     * @returns [{x, views}]
     */
    async function embedDocs(embed, docs) {
        const texts = docs.flatMap(d => {
            const body = `${d.description || ''} ${d.text || ''}`.trim();
            return [
                `title: ${d.title || 'none'} | text: ${body.slice(0, 1200)}`.slice(0, 1500),
                `task: classification | query: ${d.title || 'none'}`.slice(0, 500),
                `task: classification | query: ${d.title || 'none'}\n${body.slice(0, 1500)}`
            ];
        });
        const v = await embed(texts);
        return docs.map((_, i) => ({
            x: unit([...v[3 * i], ...v[3 * i + 1]]),
            views: { title: v[3 * i + 1], body: v[3 * i + 2] }
        }));
    }

    /** タグ名そのものの埋め込み（使っているタグ + 辞書の話題） */
    async function embedTags(embed, docs) {
        const names = [...new Set([...docs.flatMap(d => d.tags || []), ...(root.BMT_TOPICS || []).map(g => g[0])])];
        const v = await embed(names.map(n => `task: classification | query: ${n}`));
        return new Map(names.map((n, i) => [T.fold(n), v[i]]));
    }

    root.BmtAutoModel = { train, predict, pickThreshold, embedDocs, embedTags, MIN_SUPPORT, VERSION };
})(typeof window !== 'undefined' ? window : globalThis);
