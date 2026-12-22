'use strict';
/* 対戦テーブルの CPU対戦モード
 * 自分の側は、ふだんの対戦テーブルと同じ操作（ドラッグ・メニュー・効果は手動）で自由に動かす。
 * CPU の手番・CPU のブロック・CPU のトリガーは、cpu/ua.wasm（研究用シミュレーター sim.cpp を WebAssembly にしたもの）が決める。
 *  - CPU の手番：テーブルの盤面をエンジンに渡して1ターン進め、結果の盤面をテーブルに戻す
 *  - CPU のアタック：エンジンが止まるので、いつものブロックのボタンで選ぶ
 *  - 自分のアタック：CPU がブロックするかをエンジンが決め、バトルの解決まで自動で進める
 * app.js の関数・状態（S, act, log, chooseBlock, resolveBattle, resolveTrigger など）をそのまま使う。
 * いまはウマ娘 プリティーダービー（UPD）のカードだけに対応。
 */
(() => {
  const UPD = Object.values(DB).filter((d) => d.title === 'UPD'); // エンジンのカード番号 n ＝ この並びの n 番目
  const NUM = {};
  UPD.forEach((d, i) => { NUM[d.id] = i + 1; });
  const LV = [
    { v: 0, name: 'やさしい', desc: '先読みなし' },
    { v: 1, name: 'ふつう', desc: '1手先読み' },
    { v: 2, name: 'つよい', desc: 'メインフェイズを試し打ちで選ぶ' },
    { v: 3, name: '最強', desc: 'メインフェイズとブロックを試し打ちで選ぶ' },
  ];
  const LS_CPU = 'uat_tablecpu_v1';
  const PD_BLK = 5, PD_TURNEND = 8, PD_OVER = 9;
  const CPU_SEAT = 1; // CPU は上の席（P2）
  const HUMAN = 0;

  let worker = null, ready = false, seq = 0;
  const waits = {};
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS_CPU)) || {}; } catch { saved = {}; }

  const isCpu = (seat) => !!S.cpu && seat === S.cpu.seat;
  const cpuOn = () => !!S.cpu;

  // ---------- エンジン（Web Worker）とのやりとり ----------
  function startWorker() {
    if (worker) return;
    worker = new Worker('cpu/cpu-worker.js');
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') { ready = true; tick(); return; }
      const w = waits[m.id];
      if (!w) { if (m.type === 'error') toast('CPU：' + m.message); return; }
      delete waits[m.id];
      if (m.type === 'error') w.reject(new Error(m.message)); else w.resolve(m);
    };
    worker.onerror = (e) => { toast('CPUのエンジンを起動できません：' + (e.message || '')); };
    worker.postMessage({ type: 'init' });
  }
  function call(msg) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      waits[id] = { resolve, reject };
      worker.postMessage({ ...msg, id });
    });
  }

  // ---------- デッキ ----------
  function listToNums(list) {
    const out = [];
    for (const [id, n] of Object.entries(list || {})) {
      if (!NUM[id]) return null;
      for (let k = 0; k < n; k++) out.push(NUM[id]);
    }
    return out;
  }
  function cpuDeckChoices() {
    const out = [];
    loadDecks().forEach((d, i) => {
      const nums = listToNums(d.list);
      if (nums && nums.length === 50) out.push({ key: 's:' + i, name: d.name, list: d.list, w: null, saved: true });
    });
    (window.UA_CPU_DECKS || []).forEach((d, i) => {
      const list = {};
      for (const n of d.cards) { const id = UPD[n - 1].id; list[id] = (list[id] || 0) + 1; }
      out.push({ key: 'p:' + i, name: d.name, list, w: d.w });
    });
    return out;
  }

  // ---------- テーブル ⇔ エンジン の盤面の変換 ----------
  // エンジンの席は「先攻＝0」。テーブルの席とは先攻によって入れ替わる
  const eSeat = (seat) => (seat === S.game.first ? 0 : 1);
  const tSeat = (e) => (e === 0 ? S.game.first : other(S.game.first));
  const num = (c) => NUM[c?.id] || 0;
  const unitsOf = (side) => [...side.front.map((st) => ({ st, line: 0 })), ...side.energy.map((st) => ({ st, line: 1 }))];

  /** テーブルの盤面を整数の並びにする（sim.cpp の importState と同じ並び） */
  function toEngine(curSeat) {
    const g = S.game;
    const bad = [];
    const a = [g.turn - 1, eSeat(curSeat), eSeat(HUMAN)];
    const units = [[], []];
    for (const e of [0, 1]) {
      const side = S.sides[tSeat(e)];
      const cards = (arr) => { a.push(arr.length); for (const c of arr) { const n = num(c); if (!n) bad.push(cardName(c)); a.push(n); } };
      a.push(side.ownTurns, activeAP(tSeat(e)), side.ap.length);
      cards(side.zones.hand); cards(side.zones.deck); cards(side.zones.life); cards(side.zones.trash);
      const us = unitsOf(side).slice(0, 10);
      a.push(us.length);
      for (const { st, line } of us) {
        const top = topCard(st), under = st.cards.length >= 2 ? st.cards[st.cards.length - 2] : null;
        if (!num(top)) bad.push(cardName(top));
        a.push(num(top), under ? num(under) : 0, line, st.rest ? 0 : 1, st.freeze ? 1 : 0, tmpOf(st)?.bp || 0,
          st.blk?.turn === g.turn ? st.blk.n : 0, st.atk?.turn === g.turn ? st.atk.n : 0);
        units[e].push(st.uid);
      }
    }
    return { data: a, units, bad };
  }
  function decksForEngine() {
    const d = [];
    d[eSeat(HUMAN)] = { cards: listToNums(S.sides[HUMAN].deckList) || [], w: null };
    d[eSeat(CPU_SEAT)] = { cards: listToNums(S.cpu.deck.list) || [], w: S.cpu.deck.w };
    return d;
  }

  /** エンジンの盤面をテーブルに戻す。カードの uid はできるだけ使い回す */
  function applyFull(full, keepTmp) {
    const g = S.game;
    const map = [[], []];
    for (const e of [0, 1]) {
      const seat = tSeat(e);
      const side = S.sides[seat];
      const P = full.p[e];
      const old = unitsOf(side).map((x) => x.st);
      const used = new Set();
      const idOf = (n) => UPD[n - 1]?.id;
      // 1) 前と同じ（いちばん上の札・その下の札が同じ）スタックを探して使い回す
      const assign = P.f.map((u) => {
        const st = old.find((s) => !used.has(s) && topCard(s)?.id === idOf(u.c) &&
          (u.under ? s.cards.length >= 2 && s.cards[s.cards.length - 2]?.id === idOf(u.under) : s.cards.length === 1));
        if (st) used.add(st);
        return st || null;
      });
      // 2) 使い回せなかった札は、ほかのゾーンの札とまとめて配り直す
      const pool = {};
      const addPool = (c) => { (pool[c.id] = pool[c.id] || []).push(c); };
      for (const z of ['hand', 'deck', 'life', 'trash', 'reveal', 'look']) for (const c of side.zones[z]) addPool(c);
      for (const s of old) if (!used.has(s)) for (const c of s.cards) addPool(c);
      const take = (n) => { const id = idOf(n); const arr = pool[id]; if (arr && arr.length) return arr.pop(); return { uid: newUid(), id }; };
      const front = [], energy = [];
      P.f.forEach((u, i) => {
        let st = assign[i];
        if (!st) {
          // レイドで上に重なった：下の札が前のスタックの上と同じなら、そのスタックに重ねる
          const base = u.under ? old.find((s) => !used.has(s) && topCard(s)?.id === idOf(u.under)) : null;
          if (base) { used.add(base); for (const c of base.cards) { const arr = pool[c.id]; const k = arr ? arr.indexOf(c) : -1; if (k >= 0) arr.splice(k, 1); } base.cards.push(take(u.c)); base.tmp = null; base.bpMod = 0; base.kws = {}; st = base; }
          else st = newStack(u.under ? [take(u.under), take(u.c)] : [take(u.c)], !u.act);
        }
        st.rest = !u.act;
        st.freeze = !!u.stun;
        if (keepTmp && u.tb) st.tmp = { turn: g.turn, bp: u.tb, kws: tmpOf(st)?.kws || {} };
        else if (!keepTmp) st.tmp = null;
        (u.line === 0 ? front : energy).push(st);
        map[e][i] = st.uid;
      });
      side.front = front;
      side.energy = energy;
      side.zones.hand = P.hand.map(take);
      side.zones.deck = P.deck.map(take);
      side.zones.life = P.life.map(take);
      side.zones.trash = P.trash.map(take);
      side.zones.reveal = [];
      side.zones.look = [];
      // どこにも行き場のない札（深く重なっていた札など）は場外へ
      for (const arr of Object.values(pool)) side.zones.trash.push(...arr);
      side.ap = Array.from({ length: P.apm }, (_, i) => ({ rest: i >= P.ap }));
      side.ownTurns = P.turn;
    }
    S.cpu.map = map;
  }

  // ---------- ログ ----------
  function engineLog(text) {
    for (let line of text.split('\n')) {
      if (!line.trim()) continue;
      if (/^\s*\[(先攻|後攻)\]/.test(line) || /^\s*手札:/.test(line) || /^\s*\[MC/.test(line)) continue;
      line = line.replace(/(?<!\d)(\d{3})(?=[^\x00-\x7F])/g, (m, n, at, str) => {
        const d = UPD[Number(n) - 1];
        if (!d) return m;
        return str.startsWith(d.name, at + 3) ? '' : d.name;
      });
      const head = line.match(/^--- (先攻|後攻) (\d+)ターン目（(.*)）/);
      if (head) { log(`── ${seatName(CPU_SEAT)} のターン（${head[2]}ターン目・${head[3]}）──`, 'sys'); continue; }
      log(`${seatName(CPU_SEAT)}：${line.trim().replace(/先攻/g, seatName(S.game.first)).replace(/後攻/g, seatName(other(S.game.first)))}`);
    }
  }

  // ---------- CPU の手番 ----------
  async function runCpuTurn() {
    const g = S.game;
    const conv = toEngine(CPU_SEAT);
    if (conv.bad.length) return stopWith(`CPU対戦はウマ娘（UPD）のカードだけに対応しています（${conv.bad.slice(0, 3).join('、')}）`);
    S.cpu.busy = true; render();
    snapshot();
    S.sides[CPU_SEAT].lastStart = g.turn;
    try {
      const res = await call({ type: 'tturn', decks: decksForEngine(), data: conv.data, seed: Math.floor(Math.random() * 2 ** 31) + 1, lv: S.cpu.lv });
      if (stale(g)) return;
      afterEngine(res);
    } catch (err) { stopWith('CPUの処理でエラー：' + err.message); }
  }
  function afterEngine(res) {
    const g = S.game;
    const full = res.full;
    if (res.log) engineLog(res.log);
    applyFull(full, full.pend === PD_BLK);
    S.cpu.busy = false;
    if (full.win >= 0 || full.pend === PD_OVER) {
      const loser = tSeat(1 - full.win);
      lose(loser, loser === HUMAN ? (S.sides[HUMAN].zones.life.length ? '山札が0枚でカードを引けません' : 'ライフが0になりました') : 'ライフ・山札が尽きました');
      commitGame(); return;
    }
    if (full.pend === PD_BLK) {
      // CPU のアタック：テーブルのブロックの画面を出す
      g.phase = 'attack';
      g.battle = { aSeat: CPU_SEAT, aUid: S.cpu.map[eSeat(CPU_SEAT)][full.atk], step: 'block', bUid: null, snipe: false, cpu: true, cand: full.blk };
      S.ctrl = HUMAN;
      commitGame(); return;
    }
    if (full.pend === PD_TURNEND) {
      g.battle = null;
      g.turnPlayer = HUMAN;
      g.turn++;
      g.phase = 'start';
      S.sides[CPU_SEAT].exDraw = 0;
      afterChange();
      commitGame();
    }
  }
  /** CPU のアタックに対して、人間がブロックを選んだ（uid が空ならブロックしない） */
  async function humanBlock(uid) {
    const b = S.game.battle;
    if (!b || !b.cpu || S.cpu.busy) return;
    const units = S.cpu.map[eSeat(HUMAN)];
    const idx = uid ? units.indexOf(uid) : -1;
    const k = b.cand.indexOf(idx);
    if (k < 0) { toast('そのキャラではブロックできません'); return; }
    const loc = uid ? locate(HUMAN, uid) : null;
    log(uid ? `${seatName(HUMAN)}：${cardName(topCard(loc.stack))}でブロック` : `${seatName(HUMAN)}：ブロックしません`);
    S.cpu.busy = true; render();
    const g0 = S.game;
    try { const res = await call({ type: 'tchoose', i: k }); if (stale(g0)) return; afterEngine(res); } catch (err) { stopWith('CPUの処理でエラー：' + err.message); }
  }

  // ---------- 人間のアタックへの CPU のブロック ----------
  async function cpuBlock() {
    const g = S.game, b = g.battle;
    const conv = toEngine(HUMAN);
    if (conv.bad.length) return stopWith(`CPU対戦はウマ娘（UPD）のカードだけに対応しています（${conv.bad.slice(0, 3).join('、')}）`);
    const bi = conv.units[eSeat(HUMAN)].indexOf(b.aUid);
    if (bi < 0) return;
    S.cpu.busy = true; render();
    try {
      const res = await call({ type: 'tblock', decks: decksForEngine(), data: conv.data, seed: Math.floor(Math.random() * 2 ** 31) + 1, b: bi, lv: S.cpu.lv });
      if (stale(g)) return;
      S.cpu.busy = false;
      if (S.game.battle !== b || b.step !== 'block') { render(); return; }
      // CPU のキャラの BP を、エンジンの計算（常時効果など）に合わせる
      const P = res.full.p[eSeat(CPU_SEAT)];
      conv.units[eSeat(CPU_SEAT)].forEach((u, i) => {
        const loc = locate(CPU_SEAT, u); const f = P.f[i];
        if (!loc || !f || !f.bp) return;
        const base = (topDef(loc.stack)?.bp || 0) + (loc.stack.bpMod || 0);
        const diff = f.bp - base;
        if (diff !== (tmpOf(loc.stack)?.bp || 0)) loc.stack.tmp = { turn: g.turn, bp: diff, kws: tmpOf(loc.stack)?.kws || {} };
      });
      const blkUid = res.blk >= 0 ? conv.units[eSeat(CPU_SEAT)][res.blk] : null;
      act(() => chooseBlock(CPU_SEAT, blkUid))();
    } catch (err) { stopWith('CPUの処理でエラー：' + err.message); }
  }

  // ---------- CPU のトリガー（自分のアタックで CPU のライフが減ったとき） ----------
  function trigChoice() {
    const side = S.sides[CPU_SEAT];
    const c = side.zones.reveal.find((x) => x.uid === side.trig.uid);
    const d = def(c);
    if (!d) return 'none';
    const opp = S.sides[HUMAN];
    const best = (arr, f) => arr.slice().sort((x, y) => f(y) - f(x))[0];
    const mine = [...side.front, ...side.energy].filter((st) => topDef(st)?.typeCode === 'C');
    switch (d.trigger) {
      case 'get': return 'hand';
      case 'drw': return 'draw';
      case 'act': { const t = best(side.front.length ? side.front : mine, (st) => (st.rest ? 10000 : 0) + stackBP(st)); return t ? 'act:' + t.uid : 'none'; }
      case 'raid': { const t = energyOk(CPU_SEAT, d) ? best(raidTargets(CPU_SEAT, d), (st) => (side.front.includes(st) ? 1 : 0)) : null; return t ? 'raid:' + t.uid : 'hand'; }
      case 'sp': { const t = best(opp.front, (st) => stackBP(st) + (topDef(st)?.need || 0) * 100); return t ? 'sp:' + t.uid : 'none'; }
      case 'col':
        if (d.color === 'Y') { const t = best(opp.front.filter((st) => !st.rest), stackBP) || best(opp.front, stackBP); return t ? 'colY:' + t.uid : 'none'; }
        if (d.color === 'B') { const t = best(opp.front.filter((x) => stackBP(x) <= 3500), (st) => stackBP(st) + (topDef(st)?.need || 0) * 100); return t ? 'colB:' + t.uid : 'none'; }
        if (d.color === 'G') {
          const h = best(side.zones.hand.filter((x) => { const hd = def(x); return hd && hd.typeCode === 'C' && hd.color === 'G' && hd.need <= 2 && hd.ap === 1; }), (x) => def(x).bp);
          return h && (side.energy.length < LINE_MAX || side.front.length < LINE_MAX) ? 'colG:' + h.uid : 'none';
        }
        return 'none';
      case 'fin': return side.zones.life.length ? 'none' : 'fin';
      default: return 'none';
    }
  }

  // ---------- CPU の準備（シャッフル・引き直し・ライフ） ----------
  function keepOK(hand) {
    let z = 0, l = 0;
    for (const c of hand) {
      const d = def(c);
      if (!d || d.typeCode === 'E') continue;
      const n = NUM[d.id];
      if (d.need === 0 || n === 40 || n === 78) z++;
      if (d.need <= 2) l++;
    }
    return z >= 1 && l >= 3;
  }

  // ---------- 自動で進める（描画のたびに確認） ----------
  let timer = null;
  function tick() {
    clearTimeout(timer);
    timer = setTimeout(step, 250);
  }
  function step() {
    if (!cpuOn() || !ready || S.cpu.busy || S.cpu.stopped) return;
    const g = S.game;
    const side = S.sides[CPU_SEAT];
    if (!g.started) {
      if (side.stage === 'none' && side.deckList) { act(() => prepare(CPU_SEAT))(); return; }
      if (side.stage === 'mull') { act(() => finishMulligan(CPU_SEAT, !keepOK(side.zones.hand)))(); return; }
      return;
    }
    if (g.winner !== null) return;
    if (side.trig) { act(() => resolveTrigger(CPU_SEAT, trigChoice()))(); return; }
    if (S.pick && S.pick.seat === CPU_SEAT && S.pick.kind === 'raidMove') {
      act(() => { const p = S.pick; S.pick = null; if (S.sides[CPU_SEAT].front.length < LINE_MAX && moveStack(p.seat, p.uid, 'front')) log(`${seatName(CPU_SEAT)}：レイドしたキャラをフロントLへ移動`); })();
      return;
    }
    const b = g.battle;
    if (b && !b.cpu && b.aSeat === HUMAN) {
      if (b.step === 'block') { cpuBlock(); return; }
      if (b.step === 'resolve') { act(resolveBattle)(); return; }
    }
    if (!b && g.turnPlayer === CPU_SEAT && g.phase === 'start' && side.lastStart !== g.turn) { runCpuTurn(); }
  }
  /** CPU が考えている間に、準備に戻る・元に戻すなどで盤面が入れ替わったか */
  function stale(g0) {
    if (S.cpu && S.game === g0) return false;
    if (S.cpu) S.cpu.busy = false;
    render();
    return true;
  }
  function stopWith(msg) {
    if (S.cpu) { S.cpu.busy = false; S.cpu.stopped = true; }
    toast(msg); log(msg, 'sys'); render();
  }

  // ---------- 設定の画面 ----------
  function openSetup() {
    startWorker();
    const decks = cpuDeckChoices();
    const cur = S.cpu ? S.cpu.deck.key : saved.deck;
    const lv = S.cpu ? S.cpu.lv : (saved.lv ?? 3);
    const root = document.createElement('div');
    root.className = 'overlay cpu-overlay';
    root.innerHTML = `<div class="modal">
      <h3>CPU対戦（ウマ娘 プリティーダービー）</h3>
      <p class="muted">上の席（P2）をCPUにします。あなたは下の席（P1）で、いつもどおり自由に操作できます。</p>
      <div class="frow"><label>CPUのデッキ</label><select id="tc-deck">${decks.map((d) => `<option value="${d.key}" ${d.key === cur ? 'selected' : ''}>${esc(d.name)}${d.saved ? '（保存したデッキ）' : ''}</option>`).join('')}</select></div>
      <div class="frow"><label>CPUの強さ</label><select id="tc-lv">${LV.map((l) => `<option value="${l.v}" ${l.v === lv ? 'selected' : ''}>${l.name}（${esc(l.desc)}）</option>`).join('')}</select></div>
      <ul class="tc-notes">
        <li>自分の手番は、ふだんの対戦テーブルと同じです。カードの効果は自分で処理してください（CPUのカードを動かす効果も、CPUの場のカードをクリックして操作できます）</li>
        <li>自分がアタックすると、CPUがブロックするかを決め、バトルの解決まで自動で進みます。CPUのライフから出たトリガーもCPUが処理します</li>
        <li>CPUの手番は自動で進み、ログに流れが出ます。CPUがアタックしてきたら、いつものブロックのボタンで選びます。CPUの手番中のあなたのトリガーは、自動で処理されます</li>
        <li>CPUのカード効果は自動です。あなたが手動で処理した効果のうち、BP修正（このターン中）とレスト・アクティブはCPUに伝わります。「次のターン中」などの長く続く効果は伝わりません</li>
        <li>使えるのは UPD のカードだけです（あなたのデッキも UPD の50枚）</li>
      </ul>
      <div class="btns"><button class="primary" id="tc-start">${S.cpu ? '設定を変えて準備からやり直す' : 'CPU対戦を始める'}</button>
        ${S.cpu ? '<button id="tc-stop">CPU対戦をやめる</button>' : ''}<button id="tc-close">閉じる</button></div>
    </div>`;
    document.body.appendChild(root);
    const close = () => root.remove();
    root.addEventListener('click', (e) => { if (e.target === root) close(); });
    root.querySelector('#tc-close').onclick = close;
    root.querySelector('#tc-start').onclick = () => {
      const deck = decks.find((d) => d.key === root.querySelector('#tc-deck').value);
      const lvv = Number(root.querySelector('#tc-lv').value);
      if (S.game.started && !confirm('いまのゲームを終えて、準備からやり直しますか？')) return;
      saved = { deck: deck.key, lv: lvv };
      try { localStorage.setItem(LS_CPU, JSON.stringify(saved)); } catch { /* 保存できなくても続ける */ }
      close();
      begin(deck, lvv);
    };
    const st = root.querySelector('#tc-stop');
    if (st) st.onclick = () => { close(); stop(); };
  }
  function begin(deck, lv) {
    act(() => {
      S.cpu = { seat: CPU_SEAT, lv, deck, busy: false, stopped: false, map: [[], []] };
      for (const s of [0, 1]) resetSide(S.sides[s]);
      S.game = newGame(); S.pick = null;
      S.sides[CPU_SEAT].name = `CPU（${LV[lv].name}）`;
      S.sides[CPU_SEAT].deckList = { ...deck.list };
      S.sides[CPU_SEAT].deckName = deck.name;
      S.ctrl = HUMAN; S.opts.autoSwitch = false;
      log(`CPU対戦：CPUのデッキ「${deck.name}」・強さ「${LV[lv].name}」。下の席でデッキを選んで準備してください`, 'sys');
    })();
  }
  function stop() {
    act(() => {
      S.cpu = null;
      S.sides[CPU_SEAT].name = 'P2';
      S.opts.autoSwitch = true;
      log('CPU対戦をやめました', 'sys');
    })();
  }

  window.CPU = {
    isCpu, openSetup, humanBlock,
    afterRender() { if (cpuOn()) { startWorker(); tick(); } },
    busy: () => !!S.cpu?.busy,
    label: () => (S.cpu ? `CPU対戦中（${LV[S.cpu.lv].name}）` : 'CPU対戦'),
  };
  S.cpu = null;
  render();
})();
