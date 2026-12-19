# 設計の要点

撮影・つなぎ合わせ・書き出しの実装を触るときに読む。

## 設計の要点

### タイルは「実際に到達したスクロール座標」に置く

これが合成部分のほぼ全て。要求した座標ではなく `scrollTop` の実測値を返させ、
`ctx.drawImage(bitmap, at.x * dpr, at.y * dpr)` で置く。この一手で

- タイル同士の**重なり** (後のタイルが前を上書きする)
- ページ末尾の**半端な行** (これ以上スクロールできず前のタイルと大きく重なる)

の両方が自動的に吸収される。行の高さを計算して継ぎ目を合わせる必要はない。

### スクロールの主体はドキュメントとは限らない

`document.scrollingElement` が動かないページがある。`findScrollTarget()` が

1. ドキュメント (`scrollHeight - clientHeight > 200`)
2. ページ内のスクロールコンテナ (`overflow-y: auto|scroll|overlay` で、
   面積がビューポートの25%以上)
3. **同一オリジンiframeの中のドキュメント** (`iframe.contentDocument`)

の順に探し、いちばん大きくスクロールできるものを選ぶ。
実例: HackMD の `https://hackmd.io/community/@user/note` はノート本体を
同一オリジンのiframe (`?embed=true`) に入れており、**親ページは1pxも動かない**。
`/community/` を外した `https://hackmd.io/@user/note` なら親が普通にスクロールする。

### 対象がドキュメント以外のときの座標

撮影画像は常に**ビューポート全体**なので、コンテナの可視領域だけを切り出す必要がある。
`prepare()` が `clip = {x, y, w, h}` (トップのビューポート座標) を返し、
結果ページが `drawImage` の9引数版で切り出す。通常のページでは
`clip = {0, 0, ビューポート幅, ビューポート高}` になり、同じコードが素通りする。

スクロール領域の大きさ (`pageW/pageH`) は **`scrollHeight - clientHeight + clip.h`**。
単純に `scrollHeight` としないのは、コンテナが画面からはみ出していると
一度に撮れる量が `clientHeight` より小さくなり、最下部まで到達できないため。

#### 周囲(サイドバー・ヘッダー)も残す

「左にサイドバー、右の本文だけがスクロール」という作りで本文だけを切り出すと、
サイドバーや上のバーが消えてしまう。そこで出力画像は**1画面ぶんの周囲に、
領域が伸びたぶんを足した大きさ**にしている (`windowW/H + pageW/H - clip.w/h`)。
`result.js` の `drawFrame()` が:

- 1画面を clip で縦横3つずつに割り、中央 (スクロール領域) 以外の8区画を**1枚目のタイル**から置く。
  領域より右・下の区画は、伸びたぶん (`growW/growH`) だけずらす
- ずらして空いた隙間は、領域に接する**端の1行 (1列) を引き伸ばして**埋める。
  サイドバーの地の色が下まで続き、文字や項目は1回だけ写る
- スクロール領域のタイルは `(clip.x + scrollLeft, clip.y + scrollTop)` に置く

**引き伸ばすときは `imageSmoothingEnabled = false` にする**。補間が有効だと
9引数の `drawImage` でも元の矩形の外 (隣の行) まで混ぜてしまい、
下のバーの色へ向かってグラデーションしていく (実測: 3380px伸ばして下3割で色が崩れた)。

**領域の外にある fixed 要素は隠さない**。固定のサイドバーはよく `position: fixed` で
作られているが、これを従来どおり「その他の固定要素」として隠すと周囲ごと消える。
文書がスクロールしない以上、領域と重ならない fixed は縞にならないので、
`collectStuckElements()` で clip と重ならないものを対象外にしている
(トップ文書のスクロールコンテナが対象のときだけ。iframe の中は座標系が違うので関係ない)。

**dprの算出に注意**: 撮影画像はビューポート全体なので、
`撮影画像の幅 ÷ コンテナ幅` ではなく `÷ ウィンドウ幅` で求める。
`prepare()` が `windowW` を別途返しているのはこのため。ここを間違えると
iframeを撮ったときだけ倍率がずれる。

クロスオリジンiframeは `contentDocument` が読めないので対象外。
全フレームに注入して連携すれば対応できるが、未実装
(FireShotは `fsFrames.js` でそこまでやっている)。

### デバイスピクセル比は `devicePixelRatio` から取らない

最初に1枚撮り、**撮れた画像の幅 ÷ ビューポート幅**で求める。
Retina・ブラウザズーム・OSスケーリングが混ざると `devicePixelRatio` だけでは
1pxずれる。FireShotも同じ逆算をしている (service worker 内で
`capturedWidth / tab.width` を比較している箇所がある)。

### 固定要素は3種類に分けて扱う

何もしないと `position: fixed` / `sticky` の要素が1コマごとに写り込んで縞模様になる。
一方で全部消すと、完成画像の先頭にナビが無くて不自然になる。そこで:

| 種類 | 判定 | 扱い |
| --- | --- | --- |
| sticky | `position: sticky` | `top: -1000000000px` / `bottom: 1000000000px` を当てる |
| 上端の固定ヘッダー | `position: fixed` かつ `rect.top <= 8` かつ 幅がビューポートの60%以上 | 1枚目だけ表示、2枚目以降は `visibility: hidden` |
| その他の固定要素 | 上記以外の `fixed` | 常に `visibility: hidden` |

sticky を `position: static` ではなく**基準位置を飛ばして**解除しているのが肝。
`static` や `display: none` はレイアウトを変えてしまうが、
`top` をあり得ない値にすると貼り付きが一度も成立せず、要素は素の流れの位置に落ち着く。
レイアウトは動かない。この手は FireShot の `fsContent.js` から借りた。

**判定は位置と幅の両方で見る**: 「ビューポート上半分にあれば固定ヘッダー」
(`rect.top < vh / 2`) のような判定だと、`top: 300px` に浮くチャットウィジェットを
ヘッダーと誤判定して1枚目に写り込む。ヘッダーは「**最上端に貼り付いた横長の帯**」
という形をしているので、`rect.top <= 8` と幅の両方で判定している。

**ビューポート大の要素は触らない**: `rect.width >= vw * 0.9 && rect.height >= vh * 0.9`
の固定要素はモーダルの背景やページ本体のラッパーであって、ヘッダーではない。
これを動かすとページが壊れる。

### `captureVisibleTab` のレート制限

1秒あたり2回まで (`MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND`)。超えると
`chrome.runtime.lastError` が返るだけで画像は来ない。撮影ごとに
`CAPTURE_INTERVAL_MS = 520` の間隔を空けたうえで、失敗時はリトライする。
**長いページの所要時間はここで決まる** (実測: MDNの長いリファレンスで49枚・31秒)。

### スクロール前に消しておくもの

- **スクロールバー**: `overflow: hidden` ではなく `::-webkit-scrollbar { display: none }` +
  `scrollbar-width: none`。`overflow: hidden` をスクローラに当てるとスクロールできなくなる
- **`scroll-behavior: smooth`**: これが効いていると `scrollTo` がアニメーションになり、
  撮影とスクロールがずれて継ぎ目が破綻する。`auto !important` で潰す
- **アニメーション/トランジション**: コマごとに違う状態が写る
- **`background-attachment: fixed`**: パララックス背景がスクロールに追従せず縞になる

計測は**スクロールバーを消したあと**に行う。消す前後で `innerWidth` と
`clientWidth` がずれるため。FireShotが `preStep1` / `preStep2` と2段階で
測っているのはこれが理由。

### 合成は結果ページでやる (service workerではない)

MV3のservice workerでも `OffscreenCanvas` は使えるが、
blob URLの寿命がワーカーの生存に縛られ、そのままダウンロードへ繋げにくい。
DOMのある結果ページで合成すれば `URL.createObjectURL` + `<a download>` で完結する。
タイルはservice workerが配列で保持し、結果ページが**1枚ずつ**引き取る
(まとめて渡すとメッセージが大きくなりすぎる)。
