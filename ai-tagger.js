/* AIタグ付けエンジン（UI非依存）
 *
 * 責務:
 *   - 設定の保存/読込 (config)
 *   - ローカル分類器 (classifyLocal) と LLM 呼び出し (callLlm)
 *   - 1ブックマーク分析 (analyzeNode) と一括分析 (analyzeMany)
 *   - ユーザー学習辞書 (rules)
 * DOM には一切触れない。app.js は BmtAi.create(deps) で受け取った API だけを使う。
 */
(function (root) {
    'use strict';

    const CONFIG_KEY = 'bmt_ai_config';
    const RULES_KEY = 'bmt_user_tag_rules';
    const RULES_MAX = 300;

    const PROVIDERS = {
        'smart': { label: '内蔵スマート分類器', long: '内蔵スマート分類器（推奨・ゼロ通信・即時）', external: false },
        'chrome-ai': { label: 'Chrome AI', long: 'Chrome 組み込みAI (Gemini Nano / ローカル)', external: false },
        'ollama': { label: 'Ollama', long: 'Ollama (ローカルLLM: 127.0.0.1:11434)', external: true },
        'openai-compatible': { label: 'LLM (OpenAI互換)', long: 'OpenAI互換 / LM Studio / llama.cpp / クラウドAPI', external: true }
    };

    const DEFAULT_CONFIG = Object.freeze({
        provider: 'smart',
        endpoint: 'http://127.0.0.1:11434',
        model: 'llama3.2',
        apiKey: '',
        autoFetchMeta: true,
        timeoutMs: 20000
    });

    const CATEGORY_RULES = [
        ['開発・技術', /github|gitlab|bitbucket|stackoverflow|developer|programming|javascript|typescript|python|rust|golang|docker|kubernetes|aws|api|backend|frontend|devops|プログラミング|開発|エンジニア/i],
        ['AI・機械学習', /artificial intelligence|machine learning|deep learning|llm|chatgpt|openai|anthropic|claude|gemini|huggingface|pytorch|tensorflow|langchain|ollama|生成ai|機械学習|人工知能|プロンプト/i],
        ['デザイン・UI/UX', /design|figma|dribbble|behance|ui\/ux|css|svg|typography|palette|color|icon|illustration|デザイン|配色|フォント|イラスト/i],
        ['学習・ドキュメント', /tutorial|learn|documentation|docs|manual|cheatsheet|guide|handbook|course|book|学習|解説|入門|仕様書|ドキュメント|逆引き/i],
        ['ツール・サービス', /online tool|converter|generator|calculator|formatter|utility|dashboard|extension|platform|ツール|変換|ジェネレーター|便利/i],
        ['ビジネス・仕事', /notion|slack|trello|jira|asana|zoom|teams|management|career|resume|startup|saas|業務|仕事|プロジェクト|マネジメント/i],
        ['ニュース・情報', /news|techcrunch|wired|gigazine|reuters|media|trend|press|新聞|ニュース|速報|報道/i],
        ['エンタメ・メディア', /youtube|youtu\.be|niconico|twitch|netflix|spotify|music|game|steam|video|stream|動画|音楽|ゲーム|配信/i],
        ['金融・投資', /finance|stock|crypto|bitcoin|ethereum|market|trading|invest|tax|bank|株価|仮想通貨|暗号資産|投資|税金|資産/i],
        ['ショッピング・生活', /amazon|rakuten|shopping|store|ec|recipe|cook|travel|hotel|flight|通販|商品|価格|レシピ|料理|旅行|ホテル/i],
        ['セキュリティ', /security|privacy|vulnerability|cve|auth|oauth|exploit|firewall|セキュリティ|脆弱性|プライバシー|認証/i]
    ];
    const CATEGORY_NAMES = CATEGORY_RULES.map(([name]) => name);

    const TECH_TOPICS = [
        'React', 'Next.js', 'Vue', 'Nuxt', 'Svelte', 'TypeScript', 'JavaScript', 'Python',
        'Rust', 'Go', 'Docker', 'Kubernetes', 'AWS', 'GCP', 'Node.js', 'Tailwind',
        'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Linux', 'Git', 'CSS', 'HTML'
    ];
    const TECH_TOPIC_RES = TECH_TOPICS.map(t => [t, new RegExp(`\\b${t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')]);

    const DOMAIN_MAP = {
        'github.com': 'GitHub', 'zenn.dev': 'Zenn', 'qiita.com': 'Qiita', 'youtube.com': 'YouTube',
        'note.com': 'note', 'figma.com': 'Figma', 'notion.so': 'Notion', 'wikipedia.org': 'Wikipedia',
        'amazon.co.jp': 'Amazon', 'amazon.com': 'Amazon'
    };

    const STOP_WORDS = new Set([
        'の', 'を', 'は', 'に', 'が', 'と', 'で', 'から', 'まで', 'この', 'その', 'あの', 'する', 'れる', 'いる', 'ある',
        'ない', 'です', 'ます', 'でした', 'こと', 'もの', 'ため', 'よう', 'など', 'http', 'https', 'www', 'com', 'html',
        'htm', 'php', 'aspx', 'index', 'page', 'site', 'web', 'official', '公式', 'ホーム', 'ページ', 'サイト', '一覧', '案内'
    ]);

    // ── 設定 / 学習辞書の永続化（localStorage 失敗は握りつぶさず既定値に倒す） ──
    function readJson(key, fallback) {
        try {
            const raw = root.localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallback;
        } catch { return fallback; }
    }

    function create(deps) {
        const { getDomain, cleanUrl, normalizeTags, onConfigChange } = deps;

        // ── config ──
        function getConfig() {
            const saved = readJson(CONFIG_KEY, null);
            return { ...DEFAULT_CONFIG, ...(saved && typeof saved === 'object' ? saved : {}) };
        }
        function setConfig(cfg) {
            const next = { ...DEFAULT_CONFIG, ...(cfg || {}) };
            try { root.localStorage.setItem(CONFIG_KEY, JSON.stringify(next)); } catch {}
            if (onConfigChange) onConfigChange(next);
            return next;
        }
        const isExternal = provider => !!PROVIDERS[provider]?.external;

        // ── 学習辞書 ──
        function getRules() {
            const j = readJson(RULES_KEY, []);
            return Array.isArray(j) ? j : [];
        }
        function saveRules(rules) {
            try { root.localStorage.setItem(RULES_KEY, JSON.stringify(rules.slice(-RULES_MAX))); } catch {}
        }
        function clearRules() { try { root.localStorage.removeItem(RULES_KEY); } catch {} }
        function removeRule(index) {
            const rules = getRules();
            if (!rules[index]) return false;
            rules.splice(index, 1);
            saveRules(rules);
            return true;
        }
        /** adds: Map<node, string[]> → ドメイン→タグのルールとして記憶する */
        function learnFrom(adds) {
            const rules = getRules();
            let changed = false;
            for (const [node, tags] of adds) {
                const host = (getDomain(node.url) || '').toLowerCase();
                if (!host) continue;
                for (const tag of tags) {
                    if (!rules.some(r => r.pattern === host && r.tag === tag)) { rules.push({ pattern: host, tag }); changed = true; }
                }
            }
            if (changed) saveRules(rules);
        }

        // ── Chrome 組み込みAI: 新API(LanguageModel) と旧API(window.ai.languageModel) の両対応 ──
        function chromeAiFactory() {
            if (typeof root.LanguageModel?.create === 'function') return root.LanguageModel;
            if (typeof root.ai?.languageModel?.create === 'function') return root.ai.languageModel;
            return null;
        }

        async function testConnection(cfg = getConfig()) {
            const { provider, endpoint, apiKey } = cfg;
            if (provider === 'smart') return { ok: true, message: '内蔵スマート分類器（ゼロ通信・即時実行）: 準備完了' };
            if (provider === 'chrome-ai') {
                const f = chromeAiFactory();
                if (!f) return { ok: false, message: 'このChromeでは組み込みAI(Prompt API)が有効化されていません' };
                try {
                    const avail = typeof f.availability === 'function' ? await f.availability() : 'available';
                    if (avail === 'unavailable') return { ok: false, message: 'この端末では Gemini Nano を利用できません' };
                    if (avail !== 'available') return { ok: false, message: `Gemini Nano の準備中です (${avail})。初回はモデルのダウンロードが必要です` };
                } catch (e) { return { ok: false, message: `確認失敗: ${e.message}` }; }
                return { ok: true, message: 'Chrome 組み込みAI (Gemini Nano): 利用可能' };
            }
            try {
                const ep = (endpoint || DEFAULT_CONFIG.endpoint).replace(/\/$/, '');
                const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
                const res = await fetch(`${ep}/v1/models`, { headers, signal: AbortSignal.timeout(3000) });
                if (!res.ok) return { ok: false, message: `サーバー応答エラー (HTTP ${res.status})${res.status === 403 ? ' — Ollama は OLLAMA_ORIGINS=chrome-extension://* が必要です' : ''}` };
                const json = await res.json().catch(() => null);
                const models = (json?.data || []).map(m => m.id).slice(0, 5).join(', ');
                return { ok: true, message: `接続成功 (${models || 'モデル取得OK'})` };
            } catch (e) {
                return { ok: false, message: `接続失敗: ${e.message} (エンドポイント/host_permissions/CORSを確認)` };
            }
        }

        // ── ローカル分類器 ──
        function tokenize(text) {
            const s = String(text || '');
            try {
                if (typeof Intl !== 'undefined' && Intl.Segmenter) {
                    const out = [];
                    for (const part of new Intl.Segmenter('ja', { granularity: 'word' }).segment(s)) {
                        if (!part.isWordLike) continue;
                        const w = part.segment.trim();
                        if (w.length >= 2 && !/^\d+$/.test(w)) out.push(w);
                    }
                    return out;
                }
            } catch {}
            return s.toLowerCase().split(/[^\p{L}\p{N}_-]+/gu).filter(t => t.length >= 2 && !/^\d+$/.test(t));
        }

        function classifyLocal(node, metadata = {}) {
            const url = String(node.url || '');
            const host = (getDomain(url) || '').toLowerCase();
            const text = `${node.title || ''} ${url} ${metadata.title || ''} ${metadata.description || ''} ${metadata.keywords || ''}`.toLowerCase();
            const score = new Map();
            const reasons = new Map();
            const add = (tag, s, why) => {
                if (!tag || tag.length > 30) return;
                score.set(tag, (score.get(tag) || 0) + s);
                if (!reasons.has(tag)) reasons.set(tag, []);
                if (why) reasons.get(tag).push(why);
            };

            for (const [cat, re] of CATEGORY_RULES) if (re.test(text)) add(cat, 4, 'カテゴリ分析');

            if (/github\.com\/[^/]+\/[^/]+/.test(url)) add('Repository', 5, 'GitHub リポジトリ');
            if (/docs\.|documentation|\/docs\/|\/manual\//i.test(url) || /documentation|ドキュメント|リファレンス/i.test(text)) add('Docs', 4, '公式ドキュメント');
            if (/youtube\.com\/watch|youtu\.be|vimeo\.com/i.test(url)) add('Video', 5, '動画');
            if (/zenn\.dev|qiita\.com|note\.com|medium\.com|blog\./i.test(url) || /\/blog\/|\/article\//i.test(url)) add('Article', 3, '解説・記事');
            if (/tool|generator|converter|app\.|editor/i.test(url) || /オンラインツール|Webツール/i.test(text)) add('Tool', 3, 'Webツール');

            for (const [tech, re] of TECH_TOPIC_RES) if (re.test(text)) add(tech, 3, '技術トピック');

            if (DOMAIN_MAP[host]) add(DOMAIN_MAP[host], 3, 'サービス');

            for (const rule of getRules()) {
                if (!rule?.pattern || !rule?.tag) continue;
                const p = rule.pattern.toLowerCase();
                if (host.includes(p) || text.includes(p)) add(rule.tag, 6, `学習辞書: ${rule.pattern}`);
            }

            const freq = new Map();
            for (const token of tokenize(node.title || text)) {
                const k = token.toLowerCase();
                if (STOP_WORDS.has(k)) continue;
                freq.set(token, (freq.get(token) || 0) + 1);
            }
            for (const [token] of [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)) add(token, 2, `キーワード: ${token}`);

            String(metadata.keywords || '').split(/[,、;|]/).slice(0, 4).map(t => t.trim())
                .filter(t => t.length >= 2 && t.length <= 20 && !STOP_WORDS.has(t.toLowerCase()))
                .forEach(t => add(t, 2, 'meta keywords'));

            return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
                .map(([tag, s]) => ({ tag, score: s, reasons: reasons.get(tag) || [] }));
        }

        // ── LLM ──
        /** LLM に渡すノイズ除去済みの構造化コンテキスト */
        function buildContext(node, metadata = {}) {
            let domain = '', path = '';
            try {
                const u = new URL(cleanUrl(node.url || ''));
                domain = u.hostname.replace(/^www\./, '');
                path = u.pathname.split('/').filter(Boolean)
                    .map(s => { try { return decodeURIComponent(s); } catch { return s; } })
                    .filter(s => !/^[a-f0-9]{16,}$/i.test(s) && !/^\d{5,}$/.test(s) && !/\.(html?|php|aspx?|jsp)$/i.test(s))
                    .slice(0, 3).join(' / ');
            } catch { domain = getDomain(node.url || '') || ''; }

            const title = String(node.title || '').trim()
                .replace(/\s*[-|_–—]\s*(YouTube|Qiita|Zenn|GitHub|Note|Yahoo!.*|Amazon.*|Wikipedia|Twitter|X|はてな.*|Google.*)$/i, '')
                .replace(/^[【[(][^】\])]+[】\])]\s*/, '').trim();
            let desc = String(metadata.description || node.description || '').trim();
            if (desc.length > 200) desc = desc.slice(0, 200).replace(/[,.\s]+$/, '') + '...';
            const tags = normalizeTags(node.tags || []).slice(0, 5).join(', ');

            return [
                title && `Title: ${title}`,
                domain && `Domain: ${domain}${path ? ` (${path})` : ''}`,
                desc && `Description: ${desc}`,
                tags && `Tags: ${tags}`
            ].filter(Boolean).join('\n');
        }

        const SYSTEM_PROMPT = 'You are a bookmark tagging assistant. Output ONLY a JSON array of 3 to 5 concise tags (Japanese or English). No explanation. Example: ["開発","TypeScript","Tool"]';
        const userPrompt = ctx => `以下のブックマークに最も適した分類タグを3〜5個、JSON配列のみで返してください。\n\n${ctx}`;

        /** LLM応答から ["a","b"] を取り出す。コードフェンスや前置きが付いていても拾う */
        function parseTagArray(text) {
            const m = String(text || '').match(/\[[\s\S]*?\]/);
            if (!m) throw new Error('LLMの応答にJSON配列がありません');
            let arr;
            try { arr = JSON.parse(m[0]); } catch { throw new Error('LLMの応答をJSONとして解釈できません'); }
            if (!Array.isArray(arr)) throw new Error('LLMの応答が配列ではありません');
            const tags = arr.map(t => String(t).trim()).filter(t => t.length >= 1 && t.length <= 24);
            if (!tags.length) throw new Error('LLMがタグを返しませんでした');
            return [...new Set(tags)].slice(0, 5);
        }

        async function callChromeAi(ctx) {
            const f = chromeAiFactory();
            if (!f) throw new Error('Chrome組み込みAIが利用できません');
            const session = await f.create({
                initialPrompts: [{ role: 'system', content: SYSTEM_PROMPT }],
                systemPrompt: SYSTEM_PROMPT // 旧API互換
            });
            try { return parseTagArray(await session.prompt(userPrompt(ctx))); }
            finally { try { session.destroy(); } catch {} }
        }

        async function callOpenAiCompatible(ctx, cfg) {
            const ep = (cfg.endpoint || DEFAULT_CONFIG.endpoint).replace(/\/$/, '');
            const headers = { 'Content-Type': 'application/json' };
            if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
            const res = await fetch(`${ep}/v1/chat/completions`, {
                method: 'POST',
                headers,
                // 割れた絵文字が残っていると llama-server が落ちる
                body: JSON.stringify({
                    model: cfg.model || DEFAULT_CONFIG.model,
                    messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: userPrompt(ctx) }],
                    max_tokens: 128,
                    temperature: 0.2
                }, (_, v) => typeof v === 'string' ? v.toWellFormed() : v),
                signal: AbortSignal.timeout(cfg.timeoutMs || DEFAULT_CONFIG.timeoutMs)
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json().catch(() => null);
            return parseTagArray(json?.choices?.[0]?.message?.content || json?.choices?.[0]?.text || '');
        }

        function callLlm(node, metadata, cfg) {
            const ctx = buildContext(node, metadata);
            return cfg.provider === 'chrome-ai' ? callChromeAi(ctx) : callOpenAiCompatible(ctx, cfg);
        }

        // ── メタデータ取得（Service Worker 経由・失敗は空で返す） ──
        async function fetchMetadata(url) {
            if (!root.chrome?.runtime?.sendMessage) return null;
            try {
                const res = await root.chrome.runtime.sendMessage({ type: 'bookmark-metadata', url });
                return res?.ok ? (res.metadata || {}) : null;
            } catch { return null; }
        }

        // ── 分析パイプライン（1本化） ──
        /**
         * @returns {{candidates: Array, source: 'llm'|'local'|'local-fallback', error?: string}}
         * 既存タグと重複する候補は除外済み。LLM失敗時は local-fallback とエラー理由を返す。
         */
        async function analyzeNode(node, cfg, { doFetch = false } = {}) {
            const meta = (doFetch && await fetchMetadata(node.url)) || {};
            let found, source = 'local', error;
            if (cfg.provider !== 'smart') {
                try {
                    const label = PROVIDERS[cfg.provider]?.label || 'LLM';
                    found = (await callLlm(node, meta, cfg)).map(tag => ({ tag, score: 10, reasons: [label] }));
                    source = 'llm';
                } catch (e) {
                    error = e?.name === 'TimeoutError' ? 'タイムアウト' : (e?.message || String(e));
                    source = 'local-fallback';
                }
            }
            if (!found) found = classifyLocal(node, meta);
            const have = new Set(normalizeTags(node.tags).map(t => t.toLowerCase()));
            return { candidates: found.filter(f => !have.has(f.tag.toLowerCase())), source, error, fetched: !!Object.keys(meta).length };
        }

        /**
         * 一括分析。UI は onProgress / waitIfPaused / signal で繋ぐだけ。
         * @returns {{results: Array<[node, candidates, index]>, stats: {total, done, fetched, fallbacks, firstError}}}
         */
        async function analyzeMany(nodes, { cfg = getConfig(), doFetch = false, concurrency = 1, signal, onProgress, waitIfPaused } = {}) {
            const results = [];
            const stats = { total: nodes.length, done: 0, fetched: 0, fallbacks: 0, firstError: '' };
            // LLM は直列、ローカル分類+メタ取得は少し並列（SW側で更にレート制御される）
            const width = isExternal(cfg.provider) || cfg.provider === 'chrome-ai' ? 1 : Math.max(1, concurrency);
            let next = 0;
            const worker = async () => {
                while (next < nodes.length && !signal?.aborted) {
                    if (waitIfPaused) await waitIfPaused();
                    if (signal?.aborted) return;
                    const node = nodes[next++];
                    try {
                        const r = await analyzeNode(node, cfg, { doFetch });
                        if (r.fetched) stats.fetched++;
                        if (r.source === 'local-fallback') { stats.fallbacks++; if (!stats.firstError) stats.firstError = r.error; }
                        if (r.candidates.length) results.push([node, r.candidates, results.length]);
                    } catch (e) { console.warn('AI tag item error:', e); }
                    stats.done++;
                    if (onProgress) onProgress(stats, node);
                }
            };
            await Promise.all(Array.from({ length: width }, worker));
            return { results, stats, aborted: !!signal?.aborted };
        }

        return {
            PROVIDERS, CATEGORY_NAMES,
            getConfig, setConfig, isExternal, testConnection,
            getRules, removeRule, clearRules, learnFrom,
            classifyLocal, buildContext, parseTagArray, callLlm,
            analyzeNode, analyzeMany
        };
    }

    root.BmtAi = { create, PROVIDERS, DEFAULT_CONFIG };
})(typeof window !== 'undefined' ? window : globalThis);
