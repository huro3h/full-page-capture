---
name: full-page-capture
description: full-page-capture (ページ全体スクリーンショット拡張) の実装を読む・直すときに使う。連写と合成の座標設計、固定要素の扱い、captureVisibleTabのレート制限、E2Eテストの回し方。
---

# full-page-capture 開発メモ

## 読み方

この SKILL.md には、どの作業でも要ることだけを書いている。詳しいことは `references/` に分けてあるので、**触る場所に合うファイルだけを読む**。

| 読むとき | 読むファイル |
|---|---|
| 撮影・つなぎ合わせ・書き出しの実装を触るときに読む | `references/design.md` |
| 動作を確かめるときに読む | `references/testing.md` |

`references/` に書き足すときも、コードを読めばわかる値(色・大きさ・並び)は書かず、理由・ハマりどころ・採らなかった案を書く。SKILL.md は 20KB を超えないようにする。

## 撮影方法は2通りある

| モード | 仕組み | 実測(MDN, 文書31844px) |
| --- | --- | --- |
| **高速**(既定) | `chrome.debugger` → CDP `Page.captureScreenshot({captureBeyondViewport:true})` を1回 | 6.4秒 |
| 連写 | `captureVisibleTab` + スクロール + 合成 | 31.4秒 |

高速モードは DevTools の「Capture full size screenshot」と同じ経路。
`debugger` 権限が要るためウェブストア審査は厳しいが、
**このプロジェクトはウェブストアへ公開せず未パッケージで使う前提**なので採用している。

### 高速モードを諦める条件 (`fastModeBlocker`)

1. `meta.scrollerKind !== "document"` — CDPはタブの最上位ドキュメントしか撮れない。
   iframeやスクロール領域が本文なら連写でないと中身が撮れない
2. 画像の辺が **64000px** を超える — 下記の無言破綻を避けるため
3. `chrome.debugger.attach` / `sendCommand` が失敗した場合

いずれも `meta.fallbackReason` に理由を入れ、結果ページに表示する。

### captureBeyondViewport の罠 (どちらも実測済み)

**その1: 65535px を超えると無言で真っ黒を返す。**
例外も警告も出ず、正しい寸法の完全な黒画像が返る。境界を詰めた結果:

```
画像高さ 65520px → 正常
画像高さ 65720px → 黒率100%
```

canvasと同じテクスチャ上限だが、canvasは例外を投げるのにCDPは成功したふりをする。
デバッガを繋ぐと警告バーのぶんビューポートが縮んで再レイアウトが起きるため、
予測値には余裕を持たせて **64000px** で切っている。
それでも掴んでしまった場合に備え、結果ページ側で `isBlank()` が縦24点を見て警告を出す。

**その2: デバッガ接続直後に撮ると、1画面目が繰り返された画像が返る。**
`chrome.debugger.attach` で出る警告バーは**アニメーションで差し込まれ**、
ビューポートが約140msかけて段階的に縮む (実測 719→663px、20ms刻みで5〜6段)。
縮んでいる最中に `captureBeyondViewport` を呼ぶと、ビューポートより下が
**1画面目の中身ごと**の繰り返しで描かれる (40行中6行しか合わない)。
Brave Nightly 156 では毎回これが起きる。Playwright から CDP を直接叩く経路
(警告バーが出ない) では Chrome 156 / Beta 157 / Brave Nightly 156 のいずれでも起きない。
`waitForViewportSettled()` が、ページ内で `innerHeight` が200ms変わらなくなるまで
待ってから撮る (上限2秒)。固定1秒待ちでも直るが、環境によってアニメーションの長さが
変わりうるので「止まるまで待つ」にしている。
「`innerHeight` が変わるまで待つ」では足りない — 縮み始めた直後に撮ってしまう。

**その3: fixed / sticky が画面数ぶん繰り返されることがある。**
captureBeyondViewport は「ビューポートを全高に広げて1回描く」場合と
「画面ぶんずつ区切って描いて繋ぐ」場合があり、**どちらになるかは実行ごとに変わる**
(同一条件でも繰り返しになったりならなかったりする)。後者だと固定ヘッダーが画面数ぶん焼き付き、
内容が1画面分ずれる。
ただしこの「実行ごとに変わる」は、その2の競合を見ていた可能性が高く、
`waitForViewportSettled()` を入れた状態では区切り描画は再現していない。
それでも下の `flatten()` は下端の固定フッターや浮遊ウィジェットを消すのにも要るので行う。

連写モードのように1枚ずつ制御できないので、**撮る前に固定をやめさせる**しかない。
`content.js` の `flatten()` が:

- 上端のヘッダー(`anchorTop`) → `position: absolute` で文書の先頭へ流す
  (消さずに済み、繰り返しも起きない)
- その他の fixed → `visibility: hidden`
- sticky → `position: static` まで落とす
  (基準位置を飛ばす連写モードの手では区切り描画に耐えない。
   sticky は通常フローでの配置が static と同じなのでレイアウトは動かない)

## なぜこの作りなのか

ブラウザに「ページ全体を撮る」APIは無い。使えるのは `chrome.tabs.captureVisibleTab` だけで、
これは**今見えているビューポート**しか返さない。よって
「スクロール → 撮る」を繰り返して1枚に合成する以外に方法がない。

この設計は FireShot (Chrome ウェブストアの
"Take Webpage Screenshots Entirely", ID `mcbpblocgmgfnpjjppndjkmgjaogfceg`) の
実装を読んで確認した方針をなぞっている。CRXは以下で取得でき、難読化されていないので読める:

```bash
curl -sL -o ext.crx "https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx2,crx3&prodversion=130.0&x=id%3D<拡張ID>%26uc"
unzip ext.crx -d src   # CRX3ヘッダのぶん警告が出るが展開できる
```

## ファイル構成

| ファイル | 役割 |
| --- | --- |
| `src/scripts/background.js` | 撮影のオーケストレーション。スクロール指示・連写・タイル保持 |
| `src/scripts/content.js` | ページ側の下ごしらえとスクロール実行。`executeScript` で都度注入 |
| `src/result/result.js` | タイルを1枚ずつ引き取ってcanvasへ合成、PNG保存 |
| `test/e2e.js` + `test/fixture*.html` | 合成画像のピクセルを直接見るE2E (通常 / iframe / サイドバー付き) |

## ファイル名テンプレート

`src/lib/settings.js` が設定の既定値とテンプレートの展開 (`buildFilename`) を担い、
設定ページ・結果ページ・service worker から classic script として読み込まれる
(グローバル関数を置く方式)。設定は `chrome.storage.sync` に
`{ captureMode, template, maxLength }` で入る。

### 結果ページの入力欄

結果ページのファイル名は入力欄で、初期値はテンプレートから作った名前 (`presetName`)。

- 入力欄の値も `buildFilename` に通す。手入力でも `%DATE%` などが使え、禁止文字も落ちる
- 手で書き換えたら (`filenameEdited`) 設定変更による再展開で上書きしない
- 手入力の長さの上限は設定の最大文字数ではなく `CUSTOM_NAME_MAX = 200`。
  設定の上限は自動生成の名前を抑えるためのもので、打った名前を黙って切るのは不親切なため
- Enter / Esc は `isComposing` の間は無視する (日本語入力の確定・取り消しと衝突するため)

変数の記法は `%TITLE%` 形式。FireShot も同じ流儀 (`%VERSION%` などが残っている)
で、`{}` と違ってURLのパーセントエンコーディング (`%20`) と衝突しない
— 展開の正規表現が `/%[A-Z]+%/g` なので、数字を含む `%20` にはマッチしない。

### サニタイズの順序に意味がある

1. **変数の値を個別にサニタイズ**してから差し込む
2. その後でテンプレート由来の禁止文字を落とす

逆にすると、テンプレートの区切り文字 (`_` や `-`) を巻き込んで壊す。
禁止文字はいちばん厳しいWindowsに合わせ、`\\ / : * ? " < > |` に加えて
**制御文字 (`\x00-\x1f`, `\x7f`) も落とす** — 混ざるとダウンロード自体が失敗する。
Windowsの予約名 (`CON`, `PRN`, `LPT1` など) に化けた場合は `capture` に戻す。

### 日時は「保存時刻」ではなく「撮影時刻」で固定する

`refreshFilename()` は `buildFilename(..., capturedAt)` と撮影時刻を明示的に渡す。
展開のたびに `new Date()` を使うと、**同じ撮影結果をPNG→PDFと続けて保存しただけで
名前がずれる**。テンプレートを設定ページで変更した際の再展開でも同じ時刻を使う。

### 正規表現に制御文字を生バイトで入れない

禁止文字の正規表現の文字クラスに**制御文字を生バイトで埋め込むと**、
`grep` がファイルをバイナリ扱いして何も返さなくなる。
エディタ上は `| -]` のように見えるので気づきにくい。
正規表現に制御文字を入れるときは必ず `\x00` のようなエスケープ表記で書く。
混入の検査はこれで足りる:

```bash
python3 -c "s=open('FILE',encoding='utf-8').read(); print([hex(ord(c)) for c in s if ord(c)<9 or 11<=ord(c)<32] or 'なし')"
```

## PDF書き出しに外部ライブラリを使っていない理由

`src/result/pdf.js` は依存ゼロの最小限のPDFライタ (約90行)。jsPDF等を抱えていない。

**PDFは画像XObjectのフィルタとして `DCTDecode` (= JPEG) をそのまま解釈できる。**
つまり `canvas.toBlob(..., 'image/jpeg')` で得たバイト列を再エンコードせず丸ごと
埋め込める。画像1枚を1ページに貼るだけなら、必要なのは

- カタログ / ページツリー / ページ / 内容ストリーム / 画像XObject の5種のオブジェクト
- 配置用の内容ストリーム1行 — 画像空間は単位正方形なので
  `q <drawW> 0 0 <drawH> <x> <y> cm /Im0 Do Q` で目的の大きさ・位置へ写す
- バイトオフセットを持つ xref テーブル

だけ。ワークスペースの「ビルド不要のプレーンJS」方針とも噛み合う。

### 書くときの注意

- **オフセットはバイト単位で数える**。JPEGを混ぜるので文字列連結では組めない。
  `Uint8Array` の配列に積み、`length` を都度加算する
- ヘッダ2行目のバイナリコメント (`%\xE2\xE3\xCF\xD3`) は `TextEncoder` に通すと
  UTF-8に化ける。生バイトで `push(new Uint8Array([...]))` する
- **PDFの原点は左下**。最終ページは中身が短いので `y = pageH - drawH` で上端に寄せる
- JPEGは透過を持てない。切り出し先のcanvasを必ず白で塗ってから描く

### ページ分割

幅をA4 (595.28pt) に合わせ、`ptPerPx = A4幅 / canvas幅` を求めて
`floor(A4高 / ptPerPx)` px ごとに切り出す。1800×8120pxの画像で4ページになる。

**既定は「1ページにまとめる」**(縦に長い1枚)。スクリーンショットを見るだけなら
分割されない方が自然なため。「A4縦で分割」は印刷向けの選択肢。

ただし**多くのPDFビューアはページの辺が 14400pt (200インチ) を超えると開けない**。
`updatePdfLayoutOptions()` が超過を検出して選択肢を無効化し、A4分割へ退避させる。
1800×63688px のような長いページだと 21055pt になって引っかかる。
既定が1ページなので、この退避が効かないと保存できないPDFが出る。そのため
E2Eでも「canvasを70000pxにして `updatePdfLayoutOptions()` を呼ぶ」形で検証している。

### 検証方法

自前のライタなので、自前のテスト (`/Count` の正規表現) だけでは不十分。
**別実装のPDFレンダラ2つで開けることを確認する**:

```bash
qlmanage -t -s 500 -o . out.pdf   # macOS QuickLook = CoreGraphics
```

さらに Brave (PDFium) で `file://` として開き、ツールバーのページ数表示と
サムネイルを目視する。CoreGraphicsとPDFiumは独立実装なので、
両方が読めれば構造は妥当と判断してよい。

## 撮影できないページ

Chromium が拡張機能に触らせないページがあり、**権限を足しても解除できない**。
`<all_urls>` を付けた状態で実測した結果:

| URL | `chrome.scripting.executeScript` の結果 |
| --- | --- |
| `https://chromewebstore.google.com/...` | `The extensions gallery cannot be scripted.` |
| `https://chrome.google.com/webstore/...` | 同上 (上へリダイレクトされる) |
| `https://example.com/` | OK |
| `https://developer.chrome.com/...` | OK |

**ウェブストアだけは `https:` なのに拒否される**のが引っかかりどころ。
URLスキームだけで可否を判定すると素通りしてしまうので、
`restrictedReason()` でホスト名も見ている。FireShot を含め、どの拡張機能でも同じ制限を受ける。

失敗はバッジの赤い `!` とツールチップだけで伝える。
**ページを操作できない状況で失敗するので、ページ内にトーストを出す手段が無い**
(それができるなら、そもそも撮影もできている)。`notifications` 権限を足せば
OSの通知は出せるが、この機能のためだけに常時権限を増やすのは見合わないので使わない。

## ショートカットキーの方針

`manifest.json` の `commands` に `suggested_key` を**書かない**。
デフォルト割り当てがあると既存のショートカットと衝突し、
拡張を入れ直すたびに手で未設定へ戻すことになる。ユーザーが
`chrome://extensions/shortcuts` で自分で割り当てる。

コマンド名の `01_` / `02_` プレフィックスは `chrome://extensions/shortcuts` の
表示順を固定するため (manifestのキー名でソートされる。記述順や description ではない)。
`yt-quick-filter` と同じ流儀。

## よくある変更

- **速度を上げたい** → `CAPTURE_INTERVAL_MS` は下げられない (APIの制限)。
  下げられるのは `SETTLE_MS` (スクロール後の描画待ち)。遅延読み込みの多いページで
  白く抜けるようなら逆に増やす
- **継ぎ目に線が出る** → `OVERLAP_PX` を増やす
- **スクロール領域の探し方を変えたい** → `content.js` の `findScrollTarget()`
- **クロスオリジンiframeに対応したい** → 全フレームに注入して連携する必要がある。
  FireShotは `fsFrames.js` でiframeごとに再帰処理までしている
