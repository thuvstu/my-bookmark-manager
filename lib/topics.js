/* タグ辞書: [代表表記, 本文やタイトルでの言い換え...]
 * 「タイトルにも本文にも出る」場合の確実判定と、表記ゆれの統合に使う。
 * 2文字以下の英字は大文字小文字まで一致した時だけ当たる（"go" や "ml" の誤爆を防ぐ）。 */
(function (root) {
    'use strict';
    root.BMT_TOPICS = [
        ['JavaScript', 'js', 'ジャバスクリプト'], ['TypeScript', 'ts'], ['Python', 'パイソン', 'python3'], ['Java'], ['Kotlin'],
        ['Swift'], ['Ruby'], ['Rails', 'Ruby on Rails', 'RubyOnRails'], ['PHP'], ['Laravel'], ['Rust', 'rustlang'], ['Go', 'golang'],
        ['C#', 'csharp'], ['C++', 'cpp'], ['Scala'], ['Haskell'], ['Elixir'], ['Dart'], ['Flutter'], ['R言語', 'Rlang'],
        ['HTML', 'html5'], ['CSS', 'css3'], ['React', 'reactjs', 'react.js'], ['Next.js', 'nextjs'], ['Vue', 'vuejs', 'vue.js'], ['Nuxt', 'nuxt.js'],
        ['Angular'], ['Svelte'], ['Node.js', 'nodejs', 'node'], ['Deno'], ['jQuery'], ['Django'], ['Flask'], ['FastAPI'], ['Spring', 'SpringBoot', 'Spring Boot'],
        ['AWS', 'Amazon Web Services'], ['Azure'], ['GCP', 'Google Cloud', 'GoogleCloud'], ['Firebase'], ['Supabase'], ['Vercel'], ['Cloudflare'],
        ['Docker', 'docker-compose'], ['Kubernetes', 'k8s'], ['Terraform'], ['Ansible'], ['Nginx'], ['Linux', 'リナックス'], ['Ubuntu'], ['Windows'], ['macOS', 'Mac'],
        ['Git'], ['GitHub'], ['GitHub Actions', 'GitHubActions'], ['VSCode', 'Visual Studio Code', 'VS Code', 'VisualStudioCode'], ['Vim', 'neovim'], ['Emacs'],
        ['SQL'], ['MySQL'], ['PostgreSQL', 'postgres'], ['SQLite'], ['MongoDB'], ['Redis'], ['データベース', 'database', 'DB'],
        ['iOS'], ['Android'], ['Unity'], ['Unreal', 'UnrealEngine'], ['Blender'], ['Excel', 'エクセル'], ['VBA'], ['PowerShell'], ['Shell', 'シェルスクリプト', 'bash', 'zsh', 'ShellScript'],
        ['AI', '人工知能', 'artificial-intelligence'], ['機械学習', 'machine-learning', 'machinelearning', 'ml'], ['深層学習', 'deep-learning', 'ディープラーニング', 'DeepLearning'],
        ['LLM', '大規模言語モデル'], ['生成AI', 'generative-ai', 'genai', 'GenerativeAI'], ['ChatGPT'], ['Claude'], ['Gemini'], ['OpenAI'], ['Stable Diffusion', 'StableDiffusion'],
        ['画像処理', 'OpenCV'], ['自然言語処理', 'NLP'], ['データ分析', 'データサイエンス', 'DataScience'], ['統計', '統計学'], ['数学'], ['アルゴリズム', 'algorithm'], ['競技プログラミング', 'AtCoder', '競プロ'],
        ['セキュリティ', 'security', '脆弱性'], ['ネットワーク', 'network'], ['API', 'REST', 'GraphQL'], ['テスト', 'testing', 'ユニットテスト'], ['設計', 'アーキテクチャ', 'architecture'],
        ['アジャイル', 'スクラム', 'Scrum'], ['キャリア', '転職', '就活'], ['Chrome拡張', 'chrome-extension', 'chromeextension', 'chrome拡張機能', 'Chrome Extension'],
        ['料理', 'レシピ', 'recipe', 'cooking'], ['旅行', 'travel', '観光', '旅'], ['ゲーム', 'game', 'games'], ['音楽', 'music'], ['イラスト', 'illustration'], ['デザイン', 'design'],
        ['写真', 'カメラ', 'photography'], ['映画', 'movie'], ['アニメ', 'anime'], ['漫画', 'マンガ', 'comic'], ['小説', '読書'], ['健康', 'ダイエット', '筋トレ'], ['投資', '株式', 'NISA', '投資信託'],
        ['税金', '確定申告'], ['英語', 'TOEIC', '英会話'], ['数理最適化', '最適化問題'], ['論文'], ['チュートリアル', 'tutorial', '入門'], ['ツール', 'tool', 'tools']
    ];
})(typeof window !== 'undefined' ? window : globalThis);
