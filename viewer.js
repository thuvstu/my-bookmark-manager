(async () => {
    'use strict';
    const $ = id => document.getElementById(id);
    const id = Number(new URLSearchParams(location.search).get('id'));
    const [meta, body] = await Promise.all([BmtVault.get('archives', id), BmtVault.get('archiveBodies', id)]);
    if (!meta || !body) { $('info').textContent = 'この魚拓は見つかりません'; return; }

    document.title = '魚拓: ' + meta.title;
    const original = Object.assign(document.createElement('a'), { href: /^https?:/.test(meta.url) ? meta.url : '#', textContent: meta.url, target: '_blank', rel: 'noopener' });
    $('info').replaceChildren(`${new Date(meta.at).toLocaleString('ja-JP')} に保存 · `, original);
    $('frame').srcdoc = body.html;

    $('save').addEventListener('click', () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([body.html], { type: 'text/html' }));
        a.download = meta.title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) + '.html';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    });

    if (body.shot) {
        $('shot').append(Object.assign(document.createElement('img'), { src: body.shot, alt: '保存時の画面' }));
        $('toggle').hidden = false;
        $('toggle').addEventListener('click', () => {
            const showShot = $('shot').hidden;
            $('shot').hidden = !showShot;
            $('frame').hidden = showShot;
            $('toggle').textContent = showShot ? 'ページ表示' : 'スクリーンショット';
        });
    }
})();
