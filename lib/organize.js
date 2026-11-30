/* 整理エンジン（UI非依存）
 *   大量処理は埋め込み、迷ったものだけ LLM の1トークン判定器に回す。
 *   - vectorize(): タイトルと本文を別々に埋め込んで合成
 *   - cluster():   件数を自動決定する球面 k-means
 *   - design():    クラスタの代表例から LLM がフォルダ体系を提案
 *   - assign():    各項目をフォルダ候補へ振り分け（確信度つき） */
(function (root) {
    'use strict';
    const V = root.BmtVault;
    const CACHE_KEY = 'judgeCache';
    const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
    const domainOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
    const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };

    function create({ embed, llm }) {
        const normalize = root.BmtEmbed.normalize;

        /** link: {url,title,tags}, pages: Map<urlKey, page> → 正規化ベクトル */
        async function vectorize(links, pages, { signal, onProgress } = {}) {
            const heads = [], bodies = [], bodyOf = [];
            links.forEach((l, i) => {
                const page = pages.get(V.urlKey(l.url));
                heads.push(`task: clustering | query: ${l.title} (${domainOf(l.url)}) ${(l.tags || []).join(' ')}`);
                const body = `${page?.description || ''} ${page?.text || ''}`.trim();
                if (body.length > 80) { bodyOf[i] = bodies.length; bodies.push(`task: clustering | query: ${body.slice(0, 2500)}`); }
            });
            const all = await embed.embedTexts([...heads, ...bodies], { signal, onProgress });
            // タイトルを主、本文を従にする（本文はサイト共通の定型文が混ざりやすい）
            return links.map((_, i) => {
                if (bodyOf[i] === undefined) return all[i];
                const body = all[links.length + bodyOf[i]];
                return normalize(all[i].map((x, d) => x * 0.6 + body[d] * 0.4));
            });
        }

        /** 平均を引いて正規化する。埋め込みはどれも似た値になりがちで、差を見えやすくする */
        function centerer(vectors) {
            const mean = new Float32Array(vectors[0].length);
            for (const v of vectors) for (let d = 0; d < mean.length; d++) mean[d] += v[d] / vectors.length;
            return v => normalize(v.map((x, d) => x - mean[d]));
        }

        function silhouette(vectors, assign, centroids) {
            // 重心との距離による近似（全点対は件数が多いと重い）
            let sum = 0;
            for (let i = 0; i < vectors.length; i++) {
                const a = 1 - dot(vectors[i], centroids[assign[i]]);
                let b = Infinity;
                for (let c = 0; c < centroids.length; c++) if (c !== assign[i]) b = Math.min(b, 1 - dot(vectors[i], centroids[c]));
                sum += (b - a) / (Math.max(a, b) || 1);
            }
            return sum / vectors.length;
        }

        /** @returns {number[][]} 項目番号のグループ（大きい順） */
        function cluster(vectors, { maxK = 16 } = {}) {
            const n = vectors.length;
            if (n < 6) return [vectors.map((_, i) => i)];
            const centered = vectors.map(centerer(vectors));
            const upper = Math.min(maxK, Math.floor(n / 3));
            let best = null;
            for (let k = 2; k <= upper; k++) {
                for (const seed of [7, 42, 99]) {
                    const result = root.BmtEmbed.kmeans(centered, k, { seed });
                    // 細かすぎる分割を避けるため、クラスタ数にわずかな罰則
                    const score = silhouette(centered, result.assign, result.centroids) - k * 0.002;
                    if (!best || score > best.score) best = { ...result, score };
                }
            }
            if (!best) return [vectors.map((_, i) => i)];
            const groups = best.centroids.map(() => []);
            best.assign.forEach((c, i) => groups[c].push(i));
            // 代表的なものが先頭に来るように並べる
            groups.forEach((g, c) => g.sort((a, b) => dot(centered[b], best.centroids[c]) - dot(centered[a], best.centroids[c])));
            return groups.filter(g => g.length).sort((a, b) => b.length - a.length);
        }

        /** クラスタの代表タイトルを見せて、LLM にフォルダ名を考えさせる（生成は1回だけ） */
        async function design(links, vectors, { existing = [], signal, status = () => {} } = {}) {
            const groups = cluster(vectors);
            const fallback = () => {
                const labels = root.BmtEmbed.labelGroups(groups.map(g => g.map(i => links[i])), { getTags: l => l.tags || [], getDomain: domainOf });
                return labels.map((name, i) => ({ name, seeds: groups[i] }));
            };
            if (!llm) return fallback();
            const sample = groups.map((g, i) => `群${i + 1}(${g.length}件): ` + g.slice(0, 4).map(j => links[j].title.slice(0, 36)).join(' / ')).join('\n');
            const schema = {
                type: 'object', required: ['folders'],
                properties: {
                    folders: {
                        type: 'array', minItems: 2, maxItems: 16,
                        items: { type: 'object', required: ['name', 'groups'], properties: { name: { type: 'string', maxLength: 20 }, groups: { type: 'array', items: { type: 'integer' } } } }
                    }
                }
            };
            try {
                await llm.ensure(status);
                status('Qwen3.8 がフォルダ構成を考えています（1〜2分）…');
                const out = await llm.json(
                    'ブックマークの群を見て、日本語の短いフォルダ名を決める。似た群は1つのフォルダにまとめる。各フォルダに含める群の番号も返す。' +
                    (existing.length ? `既存のフォルダ名が合うなら再利用する: ${existing.slice(0, 30).join(', ')}` : ''),
                    sample, schema, { signal, maxTokens: 700 });
                const used = new Set();
                const folders = out.folders.map(f => {
                    const seeds = f.groups.filter(g => g >= 1 && g <= groups.length && !used.has(g));
                    seeds.forEach(g => used.add(g));
                    return { name: String(f.name).trim(), seeds: seeds.flatMap(g => groups[g - 1].slice(0, 8)) };
                }).filter(f => f.name);
                return folders.length ? folders : fallback();
            } catch (e) {
                if (signal?.aborted) throw e;
                status(`Qwen3.8 を使えないため自動命名にしました: ${e.message}`);
                return fallback();
            }
        }

        /**
         * @param items   links
         * @param vectors 同じ順のベクトル
         * @param folders [{key, name, members: ベクトル[]}]
         * @param mode    'auto' 迷うものだけLLM / 'all' 全件LLM / 'none' 埋め込みのみ
         * @returns [{key|null, p, by:'embed'|'llm'}]
         */
        async function assign(items, vectors, folders, { mode = 'auto', signal, status = () => {} } = {}) {
            const nameVecs = await embed.embedTexts(folders.map(f => `task: clustering | query: ${f.name}`), { signal });
            const center = centerer([...vectors, ...folders.flatMap(f => f.members)]);
            const profiles = folders.map((f, i) => ({ ...f, nameVec: center(nameVecs[i]), vecs: f.members.map(center) }));

            const ranked = items.map((_, i) => {
                const v = center(vectors[i]);
                return profiles.map((f, c) => {
                    // 近い中身3件の平均（フォルダ内が多様でも拾える）。自分自身は除く
                    const near = f.members.map((m, j) => m === vectors[i] ? -Infinity : dot(v, f.vecs[j]))
                        .filter(s => s > -Infinity).sort((a, b) => b - a).slice(0, 3);
                    const name = dot(v, f.nameVec);
                    const score = near.length ? 0.75 * (near.reduce((a, b) => a + b, 0) / near.length) + 0.25 * name : name;
                    return { c, score };
                }).sort((a, b) => b.score - a.score);
            });

            const results = ranked.map(r => {
                const best = r[0], margin = best.score - (r[1]?.score ?? 0);
                const sure = best.score > 0.25 && margin > 0.12;
                return { key: best.score > 0.1 ? folders[best.c].key : null, p: sure ? 0.9 : Math.max(0.2, Math.min(0.6, 0.35 + margin * 2)), by: 'embed', sure };
            });
            if (mode === 'none' || !llm) return results;

            const queue = items.map((_, i) => i).filter(i => mode === 'all' || !results[i].sure);
            if (!queue.length) return results;
            try { await llm.ensure(status); }
            catch (e) { status(`${e.message}（埋め込みの結果だけを使います）`); return results; }

            const { [CACHE_KEY]: cache = {} } = await chrome.storage.local.get(CACHE_KEY);
            const NONE = 'どれでもない';
            const started = Date.now();
            let done = 0, failures = 0;
            for (const i of queue) {
                if (signal?.aborted) break;
                const l = items[i];
                // 24個以下なら全フォルダを共通部分に置く（キャッシュが効く）。多ければ上位8件に絞る
                const candidates = folders.length <= 24 ? folders.map((_, c) => c) : ranked[i].slice(0, 8).map(r => r.c);
                const labels = [...candidates.map(c => folders[c].name), NONE];
                const text = `${l.title.slice(0, 80)}\n${domainOf(l.url)}${l.snippet ? '\n' + l.snippet.slice(0, 160) : ''}`;
                const key = hash(labels.join('|') + '\n' + text);
                try {
                    let hit = cache[key];
                    if (!hit) {
                        const r = await llm.judge('ブックマークを入れるフォルダを選ぶ。', labels, text, { signal });
                        hit = cache[key] = { label: labels[r.index], p: Math.round(r.p * 1000) / 1000 };
                        if (done % 10 === 0) await chrome.storage.local.set({ [CACHE_KEY]: cache });
                    }
                    const folder = folders.find(f => f.name === hit.label);
                    results[i] = { key: folder?.key ?? null, p: hit.p, by: 'llm' };
                    failures = 0;
                } catch (e) {
                    if (signal?.aborted) break;
                    console.warn('judge failed:', e);
                    if (++failures >= 3) { status(`LLM の判定に失敗し続けたため中断しました: ${e.message}`); break; }
                }
                done++;
                const left = Math.round((Date.now() - started) / done * (queue.length - done) / 1000);
                status(`Qwen3.8 が判定中 ${done}/${queue.length}（残り約${left >= 90 ? Math.round(left / 60) + '分' : left + '秒'}。中止しても判定済みは保存されます）`);
            }
            const keys = Object.keys(cache);
            keys.slice(0, Math.max(0, keys.length - 5000)).forEach(k => delete cache[k]);
            await chrome.storage.local.set({ [CACHE_KEY]: cache });
            return results;
        }

        return { vectorize, cluster, design, assign };
    }

    root.BmtOrganize = { create };
})(window);
