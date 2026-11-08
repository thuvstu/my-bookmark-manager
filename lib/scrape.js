/**
 * ScrapeKit — 依存ゼロの軽量スクレイプ用ユーティリティ
 * =====================================================
 * ブラウザ（ページ / コンテンツスクリプト / Service Worker）、Node.js 18+ / Deno / Bun からそのまま使える単一ファイルライブラリ。
 * 他の自前プロジェクトにコピーして使う前提で書かれている（chrome.* への依存なし）。
 *
 * できること
 *   - 安全に Web ページを取得する（タイムアウト・上限バイト数・SSRF（プライベートIP）遮断・文字コード自動判定）
 *   - メタデータ（title / description / keywords / og:*）と JSON-LD を抜く
 *   - HTML → 読みやすいテキスト / リンク一覧に変換する
 *   - 無限スクロールページを自動で全部なめる
 *   - 並列数と間隔を制御しながら大量URLを順番に捌く（mapPool）
 *
 * 使い方（ブラウザ / コンテンツスクリプト）
 *   <script src="lib/scrape.js"></script>
 *   const meta = await ScrapeKit.fetchHtmlMeta('https://example.com/a');
 *   console.log(meta.meta.title, meta.text.slice(0, 200));
 *
 * 使い方（Node.js 18+）
 *   const ScrapeKit = require('./lib/scrape.js');
 *   const { meta } = await ScrapeKit.fetchHtmlMeta('https://example.com/a');
 *
 * 使い方（Chrome Service Worker 側でローカルサーバーのメタ取得など）
 *   importScripts('lib/scrape.js');
 *   const r = await ScrapeKit.fetchText(url, { maxBytes: 120000, timeoutMs: 4500 });
 *
 * 注意
 *   - DOM 系ヘルパー（parseHtml / extractLinks など）は DOMParser が無い環境（SW / Node）では正規表現ベースの簡易フォールバックで動く。
 *   - プライベートIP遮断は既定 ON。自分のローカルサーバーを叩く場合は { allowPrivateHosts: true } を渡すこと。
 */
(() => {
  'use strict';

  const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, ms | 0)));

  const clampStr = (s, max) => {
    s = String(s == null ? '' : s);
    return s.length > max ? s.slice(0, max).trimEnd() + '…' : s;
  };

  // ── エンティティ / テキスト変換 ────────────────────────────────

  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
    times: '×', divide: '÷', plusmn: '±', deg: '°', middot: '·', bull: '•',
    shy: '', zwsp: '​', zwnj: '‌', zwj: '‍', lrm: '‎', rlm: '‏'
  };

  /** HTMLエンティティ（数値参照含む）をデコードする。タグは除去しない。 */
  function decodeEntities(str) {
    return String(str == null ? '' : str)
      .replace(/&#(\d+);/g, (_, dec) => { try { return String.fromCodePoint(Number(dec)); } catch { return ''; } })
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; } })
      .replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (m, name) => NAMED_ENTITIES[name] !== undefined ? NAMED_ENTITIES[name] : m);
  }

  /** タグを除去して空白を整えたテキストだけを返す（script/style の中身も消す）。 */
  function stripTags(html) {
    return decodeEntities(String(html || '')
      .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<br\b[^>]*>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|blockquote|pre)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n\n')
      .trim());
  }

  /** stripTags + 上限文字数（長いページを軽く抜く用途）。 */
  function htmlToText(html, { maxChars = 20000 } = {}) {
    const t = stripTags(html);
    return t.length > maxChars ? t.slice(0, maxChars) : t;
  }

  /** Content-Type ヘッダ or 先頭HTML（<meta charset>）から文字コードを推定する。 */
  function detectCharset(contentType, headHtml) {
    const fromHeader = String(contentType || '').match(/charset\s*=\s*([a-zA-Z0-9_-]+)/i);
    if (fromHeader) return fromHeader[1].toLowerCase();
    const head = String(headHtml || '').slice(0, 2048);
    const fromMeta = head.match(/<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i) ||
      head.match(/<meta[^>]+content\s*=\s*["'][^"']*charset=([a-zA-Z0-9_-]+)/i);
    return fromMeta ? fromMeta[1].toLowerCase() : 'utf-8';
  }

  function decodeBytes(bytes, charset) {
    const candidates = [charset, 'utf-8'].filter(Boolean);
    for (const label of candidates) {
      try { return new TextDecoder(label, { fatal: false }).decode(bytes); }
      catch { /* ラベル不正 → 次へ */ }
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  // ── SSRF ガード ────────────────────────────────────────────────

  /** localhost / プライベートIP / 内部ホスト判定。 */
  function isPrivateHost(hostname) {
    const h = String(hostname || '').toLowerCase().trim();
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.intranet') || h.endsWith('.internal') || h.endsWith('.home') || h.endsWith('.lan')) return true;
    if (h === '::1' || h === '[::1]' || h === '0.0.0.0') return true;
    if (h.includes('::ffff:')) {
      const ip = h.split('::ffff:').pop()?.replace(/[\[\]]/g, '');
      if (ip && isPrivateHost(ip)) return true;
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
      const parts = h.split('.').map(Number);
      if (parts.some(n => isNaN(n) || n < 0 || n > 255)) return true;
      const [a, b] = parts;
      if (a === 0) return true;                        // 0.0.0.0/8
      if (a === 10) return true;                       // 10.0.0.0/8
      if (a === 127) return true;                      // loopback
      if (a === 169 && b === 254) return true;         // link-local
      if (a === 172 && b >= 16 && b <= 31) return true;// 172.16.0.0/12
      if (a === 192 && b === 168) return true;         // 192.168.0.0/16
      if (a >= 224) return true;                       // multicast / reserved
    }
    if (h.startsWith('[') || h.includes(':')) {
      const clean = h.replace(/[\[\]]/g, '');
      if (clean === '::' || clean === '::1' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
    }
    return false;
  }

  // ── 安全フェッチ ───────────────────────────────────────────────

  /**
   * ページを安全に取得して文字列で返す。
   * @param {string} targetUrl
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs=8000] タイムアウト
   * @param {number} [opts.maxBytes=200000] 読み取り上限（超過分は切り捨て）
   * @param {boolean} [opts.allowPrivateHosts=false] 自分のlocalhost等を許可するか
   * @param {boolean} [opts.htmlOnly=true] text/html 系のみ許可するか
   * @param {object} [opts.headers] 追加ヘッダ
   * @param {Function} [opts.fetchImpl] 注入用 fetch（既定 global fetch）
   * @returns {Promise<{ok:boolean,status:number,finalUrl:string,contentType:string,charset:string,text:string,truncated:boolean,error?:string}>}
   */
  async function fetchText(targetUrl, opts = {}) {
    const {
      timeoutMs = 8000, maxBytes = 200000, allowPrivateHosts = false,
      htmlOnly = true, headers = {}, fetchImpl
    } = opts;
    const doFetch = fetchImpl || globalThis.fetch;
    let url;
    try { url = new URL(String(targetUrl)); }
    catch { return { ok: false, status: 0, finalUrl: '', contentType: '', charset: 'utf-8', text: '', truncated: false, error: 'URLが不正です' }; }
    if (!['http:', 'https:'].includes(url.protocol)) {
      return { ok: false, status: 0, finalUrl: '', contentType: '', charset: 'utf-8', text: '', truncated: false, error: 'HTTP(S)以外は取得できません' };
    }
    if (!allowPrivateHosts && isPrivateHost(url.hostname)) {
      return { ok: false, status: 0, finalUrl: '', contentType: '', charset: 'utf-8', text: '', truncated: false, error: 'プライベートホストは取得できません' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
    try {
      const res = await doFetch(url.href, {
        signal: controller.signal,
        credentials: 'omit',
        cache: 'force-cache',
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', ...headers }
      });
      const finalUrl = res.url || url.href;
      try {
        const fh = new URL(finalUrl).hostname;
        if (!allowPrivateHosts && fh && isPrivateHost(fh)) throw new Error('リダイレクト先がプライベートホストです');
      } catch (e) { if (e.message && /プライベート/.test(e.message)) throw e; }

      const contentType = res.headers?.get?.('content-type') || '';
      if (!res.ok || (htmlOnly && !/html|xhtml/i.test(contentType))) {
        return { ok: false, status: res.status, finalUrl, contentType, charset: 'utf-8', text: '', truncated: false, error: 'HTMLページを取得できません' };
      }

      // ストリーミングで上限までだけ読む（巨大ページの保護）
      let bytes = new Uint8Array();
      const reader = res.body?.getReader?.();
      let truncated = false;
      if (reader) {
        try {
          while (bytes.length < maxBytes) {
            const { value, done } = await reader.read();
            if (done) break;
            const part = value.subarray(0, maxBytes - bytes.length);
            const joined = new Uint8Array(bytes.length + part.length);
            joined.set(bytes); joined.set(part, bytes.length);
            bytes = joined;
            if (part.length < value.length) { truncated = true; await reader.cancel().catch(() => {}); break; }
          }
        } catch (readErr) { if (!bytes.length) throw readErr; }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        truncated = buf.length > maxBytes;
        bytes = buf.subarray(0, maxBytes);
      }

      const charset = detectCharset(contentType, (() => { try { return new TextDecoder('ascii').decode(bytes.subarray(0, 2048)); } catch { return ''; } })());
      const text = decodeBytes(bytes, charset);
      return { ok: true, status: res.status, finalUrl, contentType, charset, text, truncated };
    } catch (e) {
      return { ok: false, status: 0, finalUrl: '', contentType: '', charset: 'utf-8', text: '', truncated: false, error: e?.message || String(e) };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── HTML 解釈（DOMParser 優先・正規表現フォールバック） ──────────

  function parseHtml(html, baseURI) {
    if (typeof DOMParser === 'undefined') return null;
    try {
      const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
      if (baseURI) { try { const b = doc.createElement('base'); b.href = baseURI; doc.head?.prepend(b); } catch {} }
      return doc;
    } catch { return null; }
  }

  const rootOf = (docOrHtml) => (typeof docOrHtml === 'string' ? parseHtml(docOrHtml) : docOrHtml) || null;

  function query(docOrHtml, selector) {
    const root = rootOf(docOrHtml);
    try { return root?.querySelector?.(selector) || null; } catch { return null; }
  }

  function queryAll(docOrHtml, selector) {
    const root = rootOf(docOrHtml);
    try { return root ? [...root.querySelectorAll(selector)] : []; } catch { return []; }
  }

  /** <meta> タグ一覧を [{name, property, content}] で返す（正規表現ベース・環境共通） */
  function parseMetaTags(html) {
    const out = [];
    const re = /<meta\b([^>]*?)>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      const attrs = {};
      const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = attrRe.exec(m[1]))) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? '');
      out.push({
        name: (attrs.name || '').toLowerCase(),
        property: (attrs.property || '').toLowerCase(),
        itemprop: (attrs.itemprop || '').toLowerCase(),
        content: attrs.content || ''
      });
    }
    return out;
  }

  /**
   * ページの代表メタデータを抜く。
   * @returns {{title,description,keywords:string[],ogTitle,ogDescription,ogImage,twitterCard,canonical,author,published}}
   */
  function extractMeta(html) {
    const src = String(html || '');
    const result = {
      title: '', description: '', keywords: [],
      ogTitle: '', ogDescription: '', ogImage: '',
      twitterCard: '', canonical: '', author: '', published: ''
    };
    const doc = parseHtml(src);
    if (doc) {
      result.title = (doc.title || '').trim();
      result.canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
      const g = (sel) => doc.querySelector(sel)?.getAttribute('content')?.trim() || '';
      result.description = g('meta[name="description"]') || g('meta[property="og:description"]');
      result.ogTitle = g('meta[property="og:title"]');
      result.ogDescription = g('meta[property="og:description"]');
      result.ogImage = g('meta[property="og:image"]');
      result.twitterCard = g('meta[name="twitter:card"]');
      result.author = g('meta[name="author"]') || g('meta[property="article:author"]');
      result.published = g('meta[property="article:published_time"]') || g('meta[name="date"]');
      const kw = g('meta[name="keywords"]');
      if (kw) result.keywords = kw.split(/[,、，;|]/).map(t => t.trim()).filter(Boolean);
      if (!result.description) result.description = doc.querySelector('meta[name="twitter:description"]')?.getAttribute('content')?.trim() || '';
      return result;
    }
    // フォールバック（SW / Node）
    const tags = parseMetaTags(src);
    const find = (key, val) => tags.find(t => (t.name === key || t.property === key || t.itemprop === key) && (val ? t.content : true))?.content || '';
    const titleMatch = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    result.title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
    result.description = find('description') || find('og:description');
    result.ogTitle = find('og:title');
    result.ogDescription = find('og:description');
    result.ogImage = find('og:image');
    result.twitterCard = find('twitter:card');
    result.author = find('author') || find('article:author');
    result.published = find('article:published_time') || find('date');
    const canon = src.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*)["']/i) ||
                  src.match(/<link[^>]+href=["']([^"']*)["'][^>]+rel=["']canonical["']/i);
    result.canonical = canon ? decodeEntities(canon[1]) : '';
    const kw = find('keywords');
    if (kw) result.keywords = kw.split(/[,、，;|]/).map(t => t.trim()).filter(Boolean);
    return result;
  }

  /** <script type="application/ld+json"> の中身を全部パースして配列で返す。 */
  function extractJsonLd(html) {
    const out = [];
    const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      try {
        const parsed = JSON.parse(m[1].trim());
        if (Array.isArray(parsed)) out.push(...parsed);
        else if (Array.isArray(parsed?.['@graph'])) out.push(...parsed['@graph']);
        else if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch { /* 壊れたJSON-LDは無視 */ }
    }
    return out;
  }

  /** 相対URLを絶対URLに。解釈不能なら元の文字列を返す。 */
  function toAbsoluteUrl(href, base) {
    try { return new URL(String(href || ''), String(base || 'http://invalid/')).href; }
    catch { return String(href || ''); }
  }

  /**
   * ページ中のリンクを抜く。
   * @param {string} html
   * @param {string} [baseUrl] 相対URL解決用
   * @param {object} [opts] { sameHost=false, extensions=null('pdf,jpg'等の許可拡張子), unique=true }
   * @returns {{href:string,text:string}[]}
   */
  function extractLinks(html, baseUrl, opts = {}) {
    const { sameHost = false, extensions = null, unique = true } = opts;
    const host = (() => { try { return baseUrl ? new URL(baseUrl).hostname : ''; } catch { return ''; } })();
    const extSet = extensions ? new Set(String(extensions).split(',').map(s => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean)) : null;
    const seen = new Set();
    const out = [];
    const push = (rawHref, rawText) => {
      if (!rawHref) return;
      const href = toAbsoluteUrl(rawHref, baseUrl);
      let u;
      try { u = new URL(href); } catch { return; }
      if (!['http:', 'https:'].includes(u.protocol)) return;
      if (sameHost && host && u.hostname !== host) return;
      if (extSet) {
        const ext = (u.pathname.match(/\.([a-z0-9]{1,10})$/i)?.[1] || '').toLowerCase();
        if (!extSet.has(ext)) return;
      }
      if (unique) { if (seen.has(href)) return; seen.add(href); }
      out.push({ href, text: clampStr(stripTags(rawText || ''), 120) });
    };

    const doc = parseHtml(html, baseUrl);
    if (doc) {
      for (const a of doc.querySelectorAll('a[href]')) push(a.getAttribute('href'), a.innerText || a.textContent || '');
      return out;
    }
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      const href = (m[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [])[1] ||
                   (m[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [])[2] || '';
      push(href, m[2]);
    }
    return out;
  }

  /**
   * 取得 + メタ抜き + 先頭テキストを一括で返す（ScrapeKit の一番使いやすい入口）。
   * @returns {Promise<{ok,url,meta,text,truncated,error?}>}
   */
  async function fetchHtmlMeta(targetUrl, opts = {}) {
    const r = await fetchText(targetUrl, opts);
    if (!r.ok) return { ok: false, url: r.finalUrl || String(targetUrl), meta: null, text: '', truncated: r.truncated, error: r.error };
    const meta = extractMeta(r.text);
    return { ok: true, url: r.finalUrl, meta, text: htmlToText(r.text, { maxChars: opts.maxChars || 20000 }), truncated: r.truncated };
  }

  // ── 無限スクロール収集 ─────────────────────────────────────────

  /**
   * 無限スクロールページを自動スクロールして全件集める汎用ヘルパー。
   * @param {object} opts
   * @param {Function} opts.getItems 現在見えている要素からアイテム配列を返す（ページ側で定義）
   * @param {Function} [opts.scrollStep] 1ステップ分のスクロール（既定: ページ最下部へ）
   * @param {Function} [opts.clickMore] 「もっと見る」等の追加ボタンがあればクリック（任意）
   * @param {number} [opts.maxSteps=150]
   * @param {number} [opts.stableLimit=6] 新規がこの回数止まったら終了
   * @param {number} [opts.stepDelayMs=800]
   * @param {Function} [opts.onProgress] (items, step) => void
   * @param {Function} [opts.keyOf] 重複排除キー（既定: JSONとして安定化）
   * @returns {Promise<any[]>}
   */
  async function collectInfiniteScroll(opts = {}) {
    const {
      getItems, scrollStep, clickMore, onProgress,
      maxSteps = 150, stableLimit = 6, stepDelayMs = 800, keyOf
    } = opts;
    if (typeof getItems !== 'function') throw new Error('getItems が必要です');
    const key = keyOf || ((it) => JSON.stringify(it));
    const byKey = new Map();
    const merge = () => {
      for (const it of getItems()) {
        const k = key(it);
        if (!byKey.has(k)) byKey.set(k, it);
      }
    };
    merge();
    let stable = 0;
    for (let step = 0; step < maxSteps && stable < stableLimit; step++) {
      const prev = byKey.size;
      if (scrollStep) scrollStep();
      else if (typeof window !== 'undefined') window.scrollTo(0, document.documentElement.scrollHeight);
      if (typeof clickMore === 'function') clickMore();
      await sleep(stepDelayMs);
      merge();
      stable = byKey.size === prev ? stable + 1 : 0;
      if (typeof onProgress === 'function') onProgress([...byKey.values()], step);
    }
    if (typeof window !== 'undefined') window.scrollTo(0, 0);
    return [...byKey.values()];
  }

  // ── 並列プール（間隔付き） ──────────────────────────────────────

  /** 同時実行数を制限しつつ、タスク間に最小間隔を空けるキュー。 */
  function createQueue({ concurrency = 3, minIntervalMs = 0 } = {}) {
    const pending = [];
    let running = 0;
    let lastStart = 0;
    const pump = async () => {
      while (running < concurrency && pending.length) {
        const job = pending.shift();
        const wait = Math.max(0, minIntervalMs - (Date.now() - lastStart));
        if (wait > 0) await sleep(wait);
        running++;
        lastStart = Date.now();
        job.fn().then(job.resolve, job.reject).finally(() => { running--; pump(); });
      }
    };
    return {
      add: (fn) => new Promise((resolve, reject) => { pending.push({ fn, resolve, reject }); pump(); }),
      get size() { return pending.length + running; }
    };
  }

  /**
   * 大量アイテムに worker を並列適用する（順序保持・例外は結果に格納で回収）。
   * @param {any[]} items
   * @param {Function} worker (item, index) => Promise<any>
   * @param {object} [opts] { concurrency=4, minIntervalMs=0, onProgress, throwOnError=false }
   */
  async function mapPool(items, worker, opts = {}) {
    const { concurrency = 4, minIntervalMs = 0, onProgress, throwOnError = false } = opts;
    const list = Array.isArray(items) ? items : [];
    const results = new Array(list.length);
    const queue = createQueue({ concurrency, minIntervalMs });
    let done = 0;
    await Promise.all(list.map((item, i) => queue.add(async () => {
      try {
        results[i] = await worker(item, i);
      } catch (e) {
        if (throwOnError) throw e;
        results[i] = { __error: e?.message || String(e) };
      } finally {
        done++;
        if (typeof onProgress === 'function') onProgress(done, list.length);
      }
    })));
    return results;
  }

  const ScrapeKit = {
    sleep, clampStr, decodeEntities, stripTags, htmlToText, detectCharset, decodeBytes,
    isPrivateHost, fetchText, fetchHtmlMeta,
    parseHtml, query, queryAll, parseMetaTags, extractMeta, extractJsonLd,
    toAbsoluteUrl, extractLinks, collectInfiniteScroll, createQueue, mapPool
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = ScrapeKit;
  if (typeof globalThis !== 'undefined') globalThis.ScrapeKit = ScrapeKit;
})();
