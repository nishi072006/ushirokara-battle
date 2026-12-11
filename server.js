// ===== うしろからバトル：ゲームサーバー（Node.js + ws）=====
// ゲームの計算は全部ここで行い、各プレイヤーのブラウザには結果だけを送ります。
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

// ---- 設定（数字を変えると遊びが変わります）----
const GW = 9, GH = 7, CELL = 85, MG = 60;           // レールの交点の数 / 間隔 / 余白
const W = (GW - 1) * CELL + MG * 2, H = (GH - 1) * CELL + MG * 2;
const C = { SPEED: 110, BULLET: 380, CD: 1.2, LIVES: 3, BUFF: 10,
  ACCEL_EVERY: 30, ACCEL_STEP: 0.1, ACCEL_MAX: 2,   // 30秒ごとに全員+10%（最大2倍）
  SPD: [1.25, 1.5, 1.8], CDM: [0.8, 0.6, 0.4],       // アイテム Lv1〜3 の倍率
  STUN: 1.5, INV: 2, HASTE: 1.5, ITEM_EVERY: 4, ITEM_MAX: 3 };
const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];     // 0=上 1=右 2=下 3=左
const rnd = n => Math.floor(Math.random() * n);

// ---- 画面（index.html）を配るだけのHTTPサーバー ----
const MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent((req.url || '/').split('?')[0]);
  const isSound = u.startsWith('/sounds/');          // sounds フォルダの音声ファイルも配る
  const file = isSound ? path.join(__dirname, 'sounds', path.basename(u)) : path.join(__dirname, 'index.html');
  fs.readFile(file, (e, d) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': isSound ? (MIME[path.extname(file).toLowerCase()] || 'application/octet-stream') : 'text/html; charset=utf-8',
      'Cache-Control': isSound ? 'no-cache' : 'no-store'   // 画面は常に最新を読み込む
    });
    res.end(d);
  });
});
const wss = new WebSocketServer({ server });
const rooms = new Map();
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

// ---- レールのマップ自動生成 ----
// m.h[y][x]: (x,y)と(x+1,y)をつなぐレール / m.v[y][x]: (x,y)と(x,y+1)をつなぐレール
function hasEdge(m, x, y, d) {
  if (d === 0) return y > 0 && !!m.v[y - 1][x];
  if (d === 2) return y < GH - 1 && !!m.v[y][x];
  if (d === 1) return x < GW - 1 && !!m.h[y][x];
  return x > 0 && !!m.h[y][x - 1];
}
const deg = (m, x, y) => [0, 1, 2, 3].filter(d => hasEdge(m, x, y, d)).length;
function connected(m) {
  const seen = new Set(['0,0']), st = [[0, 0]];
  while (st.length) {
    const [x, y] = st.pop();
    for (let d = 0; d < 4; d++) if (hasEdge(m, x, y, d)) {
      const nx = x + DIRS[d][0], ny = y + DIRS[d][1], k = nx + ',' + ny;
      if (!seen.has(k)) { seen.add(k); st.push([nx, ny]); }
    }
  }
  return seen.size === GW * GH;
}
function genMap() {
  // 全部レールがある状態から、行き止まりを作らず全体がつながる範囲でランダムに間引く
  const m = { h: Array.from({ length: GH }, () => Array(GW - 1).fill(1)),
              v: Array.from({ length: GH - 1 }, () => Array(GW).fill(1)) };
  const es = [];
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW - 1; x++) es.push([m.h, y, x, x, y, x + 1, y]);
  for (let y = 0; y < GH - 1; y++) for (let x = 0; x < GW; x++) es.push([m.v, y, x, x, y, x, y + 1]);
  es.sort(() => Math.random() - 0.5);
  let removed = 0; const max = 28 + rnd(10);
  for (const [arr, i, j, ax, ay, bx, by] of es) {
    if (removed >= max) break;
    if (deg(m, ax, ay) <= 2 || deg(m, bx, by) <= 2) continue; // 行き止まり防止
    arr[i][j] = 0;
    if (connected(m)) removed++; else arr[i][j] = 1;
  }
  return m;
}
function pickSpawns(n) {
  const c = [];
  for (let t = 0; t < 600 && c.length < n; t++) {
    const x = rnd(GW), y = rnd(GH), md = t < 200 ? 3 : t < 400 ? 2 : 1;
    if (c.every(s => Math.abs(s[0] - x) + Math.abs(s[1] - y) >= md)) c.push([x, y]);
  }
  return c;
}

// ---- 移動（レール上を進み、交点に着いたら onNode を呼ぶ）----
function advance(o, dist, onNode) {
  while (dist > 0) {
    const px = MG + o.tx * CELL, py = MG + o.ty * CELL;
    const dd = Math.abs(px - o.x) + Math.abs(py - o.y);
    if (dist < dd) { o.x += DIRS[o.d][0] * dist; o.y += DIRS[o.d][1] * dist; return true; }
    o.x = px; o.y = py; dist -= dd;
    if (!onNode(o)) return false;
  }
  return true;
}
// 交点での進路決定：後ろには戻れない。入力があれば曲がり、なければ直進（角は自動で曲がる）
function decide(r, c) {
  const opts = [0, 1, 2, 3].filter(d => d !== (c.d + 2) % 4 && hasEdge(r.m, c.tx, c.ty, d));
  let d;
  if (c.human && c.want >= 0 && opts.includes(c.want)) d = c.want;
  else if (c.human) d = opts.includes(c.d) ? c.d : opts[rnd(opts.length)];
  else d = aiPick(r, c, opts);
  c.want = -1; c.d = d; c.tx += DIRS[d][0]; c.ty += DIRS[d][1];
  return true;
}
function aiPick(r, c, opts) {
  const foes = r.carts.filter(o => o !== c && !o.dead);
  if (Math.random() < 0.6 && foes.length) {   // 60%は一番近い相手に近づく方向へ
    let f = foes[0], bd = 1e9;
    for (const o of foes) { const dd = Math.abs(o.x - c.x) + Math.abs(o.y - c.y); if (dd < bd) { bd = dd; f = o; } }
    const px = MG + c.tx * CELL, py = MG + c.ty * CELL;
    let best = opts[0], bv = 1e9;
    for (const d of opts) {
      const v = Math.abs(f.x - (px + DIRS[d][0] * CELL)) + Math.abs(f.y - (py + DIRS[d][1] * CELL));
      if (v < bv) { bv = v; best = d; }
    }
    return best;
  }
  return opts.includes(c.d) && Math.random() < 0.5 ? c.d : opts[rnd(opts.length)];
}
// 自分の進行方向の先に、同じ向きで走る相手（＝背中を見せている）がいるか
function aimed(c, o) {
  if (o === c || o.dead || o.d !== c.d) return false;
  const [dx, dy] = DIRS[c.d], rx = o.x - c.x, ry = o.y - c.y;
  const along = rx * dx + ry * dy, side = Math.abs(rx * dy - ry * dx);
  return along > 20 && along < 260 && side < 8;
}
function fire(r, c) {
  c.cd = C.CD * (c.bt === 2 ? C.CDM[c.bl - 1] : 1);
  r.ev.push(['f', c.id]);
  r.bullets.push({ x: c.x, y: c.y, d: c.d, tx: c.tx, ty: c.ty, o: c.id });
}
function hit(r, c) {
  c.lives--;
  if (c.lives > 0) { c.inv = C.INV; c.stun = C.STUN; c.haste = C.HASTE; r.ev.push(['h', c.id]); }
  else { c.dead = true; c.deadT = 0; r.ev.push(['d', c.id]); }
}
// 反転：来た道を戻る（今向かっている交点を「ひとつ前の交点」に付け替える）
function reverse(c) {
  const o = c.d; c.tx -= DIRS[o][0]; c.ty -= DIRS[o][1]; c.d = (o + 2) % 4; c.want = -1;
}

// ---- ゲーム進行 ----
function startGame(r) {
  r.m = genMap();
  const hs = r.clients, sp = pickSpawns(8);
  r.carts = sp.map(([x, y], i) => {
    const human = i < hs.length;
    const c = { id: i, human, name: human ? hs[i].name : 'CPU', x: MG + x * CELL, y: MG + y * CELL, tx: x, ty: y, d: 0,
      want: -1, lives: human ? C.LIVES : 1, dead: false, deadT: 0, inv: 0, stun: 0, haste: 0, bump: 0, cd: 0, rou: 0, bt: 0, bl: 0, btm: 0 };
    return c;
  });
  r.carts.forEach(c => decide(r, c));   // 全員を登録し終えてから最初の進路を決める
  hs.forEach((w, i) => { w.pid = i; });
  r.bullets = []; r.items = []; r.itemT = 2; r.cnt = 3; r.overT = 0; r.phase = 'count';
  r.ev = []; r.time = 0; r.lvl = 0; r.gm = 1;
  const names = r.carts.map(c => c.name);
  r.clients.forEach(w => send(w, { t: 'map', m: r.m, GW, GH, CELL, MG, W, H, names, you: w.pid }));
}
function tick(r, dt) {
  if (r.phase === 'count') { r.cnt -= dt; if (r.cnt <= 0) r.phase = 'play'; return; }
  r.time += dt;                                            // 経過時間と全体加速
  const lvl = Math.floor(r.time / C.ACCEL_EVERY);
  if (lvl > r.lvl) { r.lvl = lvl; r.ev.push(['u', 0]); }
  r.gm = Math.min(C.ACCEL_MAX, 1 + lvl * C.ACCEL_STEP);
  r.itemT -= dt;
  if (r.itemT <= 0 && r.items.length < C.ITEM_MAX) {      // アイテムはレール上に出現
    r.itemT = C.ITEM_EVERY;
    for (let t = 0; t < 30; t++) {
      const x = rnd(GW), y = rnd(GH), d = rnd(4);
      if (hasEdge(r.m, x, y, d)) { const f = 0.25 + Math.random() * 0.5;
        r.items.push({ x: MG + x * CELL + DIRS[d][0] * CELL * f, y: MG + y * CELL + DIRS[d][1] * CELL * f }); break; }
    }
  }
  for (const c of r.carts) {
    if (c.dead) { c.deadT += dt; continue; }
    c.cd -= dt; c.stun -= dt; c.inv -= dt; c.haste -= dt; c.bump -= dt;
    if (c.btm > 0) { c.btm -= dt; if (c.btm <= 0) c.bt = 0; }
    if (c.rou > 0) { c.rou -= dt; if (c.rou <= 0) { c.bt = 1 + rnd(2); c.bl = 1 + rnd(3); c.btm = C.BUFF; r.ev.push(['r', c.id]); } } // ルーレット結果
    const sp = C.SPEED * (c.bt === 1 ? C.SPD[c.bl - 1] : 1) * (c.haste > 0 ? 1.5 : 1) * r.gm;
    advance(c, sp * dt, () => decide(r, c));
    if (!c.human && c.cd <= 0 && c.stun <= 0 && Math.random() < 0.12 && r.carts.some(o => aimed(c, o))) fire(r, c);
    for (let i = r.items.length - 1; i >= 0; i--) {
      const it = r.items[i];
      if (c.rou <= 0 && Math.hypot(it.x - c.x, it.y - c.y) < 20) { r.items.splice(i, 1); c.rou = 1; r.ev.push(['i', c.id]); }
    }
  }
  // トロッコ同士の接触：相手に向かって進んでいた側が反転して、お互い反対向きになる
  const live = r.carts.filter(c => !c.dead);
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
    const a = live[i], b = live[j];
    if (a.bump > 0 || b.bump > 0 || Math.hypot(a.x - b.x, a.y - b.y) > 26) continue;
    const toward = (p, q) => DIRS[p.d][0] * (q.x - p.x) + DIRS[p.d][1] * (q.y - p.y) > 0;
    const ta = toward(a, b), tb = toward(b, a);
    if (!ta && !tb) continue;
    if (ta) reverse(a);
    if (tb) reverse(b);
    a.bump = b.bump = 0.6; r.ev.push(['b', a.id]);
  }
  for (let i = r.bullets.length - 1; i >= 0; i--) {       // 弾はレールに沿って直進、レールが切れたら消える
    const b = r.bullets[i];
    let alive = advance(b, C.BULLET * dt, () => {
      if (!hasEdge(r.m, b.tx, b.ty, b.d)) return false;
      b.tx += DIRS[b.d][0]; b.ty += DIRS[b.d][1]; return true;
    });
    if (alive) for (const c of r.carts) {
      if (c.id === b.o || c.dead || c.inv > 0) continue;
      if (Math.hypot(c.x - b.x, c.y - b.y) < 18) {
        alive = false;
        if (c.d === b.d) hit(r, c);                          // 同じ向き＝背中に命中！
        break;                                            // 正面・横からは弾かれる
      }
    }
    if (!alive) r.bullets.splice(i, 1);
  }
  const alive = r.carts.filter(c => !c.dead), ah = alive.filter(c => c.human);
  if (ah.length === 0 || alive.length <= 1) {
    r.overT += dt;
    if (r.overT > 1.5) {
      r.phase = 'over';
      const msg = !ah.length ? '全員やられた… ゲームオーバー' : alive[0].name + ' の勝ち！🎉';
      r.clients.forEach(w => send(w, { t: 'over', msg, win: ah.length ? alive[0].id : -1 }));
      setTimeout(() => { if (rooms.has(r.code)) { r.phase = 'lobby'; r.carts = null; lobby(r); } }, 5000);
    }
  }
}
function stateMsg(r) {
  return { t: 's', ph: r.phase, n: Math.ceil(r.cnt), tm: Math.floor(r.time), sm: r.gm, e: r.ev,
    p: r.carts.map(c => [Math.round(c.x), Math.round(c.y), c.d, c.lives, c.dead ? +c.deadT.toFixed(2) : -1,
      c.inv > 0 ? 1 : 0, c.stun > 0 ? 1 : 0, c.rou > 0 ? 3 : c.bt, c.bl, Math.ceil(c.btm)]),
    b: r.bullets.map(b => [Math.round(b.x), Math.round(b.y), b.d]),
    i: r.items.map(i => [Math.round(i.x), Math.round(i.y)]) };
}
function lobby(r) {
  const names = r.clients.map(w => w.name);
  r.clients.forEach((w, i) => send(w, { t: 'lobby', code: r.code, names, host: i === 0 }));
}
setInterval(() => {
  for (const r of rooms.values()) if (r.phase === 'count' || r.phase === 'play') {
    tick(r, 1 / 30);
    const s = JSON.stringify(stateMsg(r)); r.ev = [];
    r.clients.forEach(w => { if (w.readyState === 1) w.send(s); });
  }
}, 1000 / 30);

// ---- 通信 ----
wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'join' && !ws.room) {
      const name = String(m.name || 'PLAYER').slice(0, 8);
      let code = String(m.code || '').toUpperCase().slice(0, 4), r;
      if (!code) {
        do { code = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[rnd(24)]).join(''); } while (rooms.has(code));
        r = { code, clients: [], phase: 'lobby' }; rooms.set(code, r);
      } else {
        r = rooms.get(code);
        if (!r) return send(ws, { t: 'err', msg: '部屋が見つかりません' });
        if (r.phase !== 'lobby') return send(ws, { t: 'err', msg: 'ゲーム中です。終わるまで待ってね' });
        if (r.clients.length >= 4) return send(ws, { t: 'err', msg: '満員です（最大4人）' });
      }
      ws.room = r; ws.name = name; r.clients.push(ws); lobby(r); return;
    }
    const r = ws.room; if (!r) return;
    if (m.t === 'start' && r.phase === 'lobby' && ws === r.clients[0]) return startGame(r);
    const c = r.carts && r.carts[ws.pid];
    if (!c || !c.human || c.dead) return;
    if (m.t === 'dir' && m.d >= 0 && m.d < 4) c.want = m.d | 0;
    if (m.t === 'fire' && r.phase === 'play' && c.cd <= 0 && c.stun <= 0) fire(r, c);
  });
  ws.on('close', () => {
    const r = ws.room; if (!r) return;
    r.clients = r.clients.filter(w => w !== ws);
    if (!r.clients.length) return void rooms.delete(r.code);
    if (r.phase === 'lobby') lobby(r);
    else if (r.carts && r.carts[ws.pid]) r.carts[ws.pid].human = false;  // 切断したらCPUが引き継ぐ
  });
});
setInterval(() => wss.clients.forEach(w => { if (!w.isAlive) return w.terminate(); w.isAlive = false; w.ping(); }), 25000);
server.listen(process.env.PORT || 3000, () => console.log('起動しました: http://localhost:' + (process.env.PORT || 3000)));
