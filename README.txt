このフォルダに効果音ファイル（mp3 / wav / ogg）を入れてください。
ファイル名と音量は index.html の「const SOUND = {」の部分で設定します。

  shoot.mp3     発射
  hit.mp3       被弾（残機が減る）
  blow.mp3      吹き飛んでリタイア
  roulette.mp3  アイテム取得（ルーレット）
  item.mp3      アイテム効果が決まった
  bump.mp3      トロッコ同士の接触
  speedup.mp3   30秒ごとの加速
  count.mp3     カウントダウン（3,2,1）
  go.mp3        スタート
  win.mp3       勝利
  lose.mp3      ゲームオーバー

・ファイルが無い効果音は、鳴らないだけでエラーにはなりません。
・拡張子を変えたい場合は index.html の file: の名前も合わせて変更してください。
・音量は volume（0.0〜1.0）、全体の音量は master で変更できます。
