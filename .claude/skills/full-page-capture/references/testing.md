# テスト

動作を確かめるときに読む。

## テスト

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i playwright   # 初回のみ
node test/e2e.js
```

Brave Browser Nightly を使う (リリース版Chromeは
`--load-extension` を黙って無視する)。ワークスペース共通の方針は
`~/.claude/skills/browser-testing` を参照。

### ブラウザは裏で起動する (前面を奪わない)

ユーザーの作業を邪魔しないよう、テスト中のブラウザは**前面に出さない**。
`launchPersistentContext` はバイナリを直接起動するので、起動時と `newPage()` のたびに
ブラウザが前面に出る。`withBrowser()` は次の手順でこれを避けている:

1. `open -g -n -a "Brave Browser Nightly.app" --args --no-startup-window --remote-debugging-port=0 ...`
   — `-g` だけでは足りない。最初の窓を開いた瞬間に前面へ出るので、窓なしで起動する
2. `userDataDir/DevToolsActivePort` からポートを読み、`chromium.connectOverCDP`
3. ページは `Target.createTarget({ url, newWindow: true, background: true })` で裏の窓に開く。
   **`context.newPage()` は使わない** (これも前面に出る)
4. 内寸は `Browser.setWindowBounds` で 900×700 に合わせる (エミュレーションは使わない)
5. 終了は `Browser.close` (connectOverCDP の `browser.close()` は切断するだけ)

裏の窓でも描画が間引かれないよう `--disable-backgrounding-occluded-windows` などを付ける
(Playwright の launch が自動で付けるフラグ)。
ヘッドレスにしないのは、高速モードの不具合がデバッガの警告バー (窓のUI) に絡むため。

前面を奪っていないかの確かめ方 (実行中に並行で回す):

```bash
osascript -e 'tell application "System Events" to get name of first process whose frontmost is true'
```

### 検証の考え方

フィクスチャの各行に**一意な色**を割り当て、合成画像の「文書座標 → 色」が
一致するかを見る。ずれ・欠け・二重描画があれば必ず落ちる。
目視では継ぎ目の1px欠けは見つからない。

固定要素は色で塗り分け、縦1列を走査して**色の帯が何回現れたか**を数える
(固定ヘッダー=1回、固定フッター=0回、浮遊ウィジェット=0回、stickyサイドバー=1回)。

### ビューポートのエミュレーションは使わない

`chrome.debugger.attach/detach` は **Playwright が張った
`Emulation.setDeviceMetricsOverride` を巻き添えで解除する**。
その結果、同じブラウザで続けて撮ると `captureVisibleTab` の倍率がずれる
(実測: dpr 2.00 が 1.92 になり、画像が 1520×8120 → 1456×7777 に狂う)。
**製品側の問題ではない**。窓そのものの大きさで内寸を合わせているのでこの問題は起きないが、
念のため `withBrowser()` は**シナリオごとにブラウザを立て直す**。

### テスト時の権限

実運用は `activeTab` (クリックというユーザー操作で付与される) だが、
自動操作にはそのジェスチャが無い。`test/e2e.js` は拡張を一時ディレクトリへコピーし、
**そのコピーにだけ** `host_permissions: ["<all_urls>"]` を足して読み込む。
リポジトリの `manifest.json` は `activeTab` のままにしておく。

撮影はservice workerの `run()` を `sw.evaluate()` から直接呼ぶ
(`background.js` はクラシックスクリプトなので、トップレベルの関数宣言が
ワーカーのグローバルに乗る)。

### 帯を数える列に文字を通さない

固定ヘッダー/フッターはフィクスチャ上で中央に白文字がある。中央列で帯を数えると
字画で帯が分断され、1回しか写っていなくても4回と数えてしまう
(フォント描画が少し変わるだけで、文字の隙間を通っていた列が字に当たる)。
帯は文字の無い左寄りの列 (幅の10%) で数える。

### 色の判定は純色ぴったりで見ない

裏の窓が外部ディスプレイ側に開くと、撮影画像が色変換されて
`#ff00ff` が `(255,64,255)` で返ることがある (行の色のような中間色はほぼずれない)。
固定要素の帯は、行の色と取り違えない範囲の緩い閾値で数える。
変更前のコードでも同じように落ちるなら、まずこれを疑う。

### フィクスチャのサイズは重なり幅とずらす

固定フッターの高さをタイルの重なり幅 (`OVERLAP_PX = 40`) と同じ40pxにすると、
**次のタイルが偶然フッターを上書きして**写り込みがあっても「バグが無い」ように見える。
そのためフィクスチャの固定フッターは70pxにしている。
重なり幅と検証対象のサイズは必ずずらすこと。
