'use strict';
/* 対戦テーブルの CPU対戦モード
 * ルール処理・カードの効果・CPUの思考は cpu/ua.wasm（研究用シミュレーター sim.cpp を WebAssembly にしたもの）が行う。
 * 人間は、ふだんの対戦テーブルと同じ操作で動かし、効果の対象など「選ぶところ」だけを選ぶ。
 *  - 自分の手番：登場・レイド・イベント・起動・移動・アタック・フェイズの終わりをエンジンに渡す。効果は自動で処理され、
 *    対象を選ぶところでエンジンが止まって質問が出る（光っているカードをクリックするか、ボタンで答える）
 *  - CPU の手番：エンジンが1ターン進める。CPU がアタックしてきたら、いつものブロックのボタンで選ぶ。
 *    自分のトリガーや【退場時】などで選ぶところがあれば、同じように質問が出る
 *  - そのほかの手動の操作（ドラッグ・メニューでの移動・BP修正など）もそのままでき、次にエンジンに渡すときに伝わる
 * app.js の関数・状態（S, act, log など）をそのまま使う。いまはウマ娘 プリティーダービー（UPD）のカードだけに対応。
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
  const PD_BLK = 5, PD_ASK = 6, PD_TURNEND = 8, PD_OVER = 9;
  const OP = { ACT: 1, MOVED: 2, ATK: 3, MAINEND: 4, ATKEND: 5, TURNEND: 6 };
  const K = { OWNF: 1, OPPF: 2, HAND: 3, LOOK: 4, YESNO: 5, NUM: 6 };
  const FR = 0, EN = 1;
  // エンジンが効果を処理できるイベントと【起動メイン】（それ以外のイベントは、今までどおり手動で処理する）
  const ENGINE_EVENTS = new Set([29, 31, 32, 63, 64, 65, 66, 96, 97, 98, 99, 100, 109]);
  const ENGINE_ACTIVATE = new Set([3, 18, 21, 25, 28, 35, 38, 43, 47, 50, 51, 58, 61, 76, 77, 84, 95, 108, 111]);
  const CPU_SEAT = 1; // CPU は上の席（P2）
  const HUMAN = 0;

  let worker = null, ready = false, seq = 0;
  const waits = {};
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS_CPU)) || {}; } catch { saved = {}; }

  const cpuOn = () => !!S.cpu;
  const isCpu = (seat) => cpuOn() && seat === S.cpu.seat;
  const humanTurn = () => cpuOn() && S.game.started && S.game.winner === null && S.game.turnPlayer === HUMAN;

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
  const seed = () => Math.floor(Math.random() * 2 ** 31) + 1;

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
  const unitsOf = (side) => [...side.front.map((st) => ({ st, line: FR })), ...side.energy.map((st) => ({ st, line: EN }))];

  /** エンジンに戻す「このターンのBP増減」。エンジンから来た値（常時効果を含む）は差し引き、手で足した分だけを足す */
  function engTb(st) {
    const t = tmpOf(st); if (!t) return 0;
    if (t.ebp === undefined) return t.bp || 0;
    return (t.etb || 0) + ((t.bp || 0) - t.ebp);
  }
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
        a.push(num(top), under ? num(under) : 0, line, st.rest ? 0 : 1, st.freeze ? 1 : 0, engTb(st),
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
  function applyFull(full) {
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
        // BP・キーワードはエンジンの計算結果（常時効果・このターンの増減・付与されたインパクトなどを含む）をそのまま映す
        const d = topDef(st);
        const kws = {};
        const baseImp = d?.kws?.imp || 0;
        if (u.imp && u.imp !== baseImp) kws.imp = u.imp;
        if (u.noimp && !d?.kws?.noimp) kws.noimp = true;
        if (u.dmg && !d?.kws?.dmg) kws.dmg = u.dmg;
        if (u.dbl && !d?.kws?.atk2) kws.atk2 = true;
        if (u.snipe && !d?.kws?.snipe) kws.snipe = true;
        st.bpMod = 0; st.kws = {};
        const dbp = d && u.bp !== undefined ? u.bp - d.bp : u.tb;
        st.tmp = dbp || Object.keys(kws).length ? { turn: full.next ? g.turn + 1 : g.turn, bp: dbp, kws, etb: u.tb, ebp: dbp } : null;
        (u.line === FR ? front : energy).push(st);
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
      // どこにも行き場のない札：質問中なら処理中の札（トリガーなど）なので「公開」に置いておく（次に戻すときに使い回す）。
      // 処理が終わったあとなら、深く重なっていた札や手札から取り除いた札なのでリムーブへ
      for (const arr of Object.values(pool)) side.zones[full.pend === PD_ASK ? 'reveal' : 'remove'].push(...arr);
      side.ap = Array.from({ length: P.apm }, (_, i) => ({ rest: i >= P.ap }));
      side.ownTurns = P.turn;
      // 直前に手札から使用したカード（消費APの軽減に使う）。ターンを終えた直後は次の手番なので無し
      side.lastUsed = P.last && !full.next ? { turn: g.turn, id: idOf(P.last), raid: !!P.lraid } : null;
    }
    S.cpu.map = map;
  }

  // ---------- ログ ----------
  /** エンジンのログの1行を、カード番号を取って席の名前にした文にする（表示しない行は null） */
  function cleanLine(line) {
    if (!line.trim()) return null;
    if (/^\s*\[(先攻|後攻)\]/.test(line) || /^\s*手札:/.test(line) || /^\s*\[MC/.test(line)) return null;
    return line.replace(/(?<!\d)(\d{3})(?=[^\x00-\x7F])/g, (m, n, at, str) => {
      const d = UPD[Number(n) - 1];
      if (!d) return m;
      return str.startsWith(d.name, at + 3) ? '' : d.name;
    });
  }
  function engineLog(text) {
    for (let line of text.split('\n')) {
      line = cleanLine(line);
      if (line === null) continue;
      const head = line.match(/^--- (先攻|後攻) (\d+)ターン目（(.*)）/);
      if (head) { log(`── ${seatName(CPU_SEAT)} のターン（${head[2]}ターン目・${head[3]}）──`, 'sys'); continue; }
      const t = line.trim();
      const m = t.match(/^(先攻|後攻)：(.*)$/);
      const name = (x) => seatName(x === '先攻' ? S.game.first : other(S.game.first));
      if (m) log(`${name(m[1])}：${m[2]}`);
      else if (/^ {4}/.test(line)) log(`　└ ${t.replace(/先攻|後攻/g, name)}`); // 効果やトリガーの中身（字下げした行）
      else log(`${seatName(S.game.turnPlayer)}：${t.replace(/先攻|後攻/g, name)}`);
    }
  }

  // ---------- エンジンの答えをテーブルに反映 ----------
  /** done: 処理が最後まで終わったとき（質問・ブロック待ちでないとき）に続けてすること */
  function afterEngine(res, done) {
    const g = S.game;
    const full = res.full;
    if (res.log) engineLog(res.log);
    applyFull(full);
    S.cpu.busy = false;
    S.cpu.ask = null;
    if (S.pick?.kind === 'cpuAsk') S.pick = null;
    if (full.win >= 0 || full.pend === PD_OVER) {
      const loser = tSeat(1 - full.win);
      lose(loser, S.sides[loser].zones.life.length ? '山札が0枚でカードを引けません' : 'ライフが0になりました');
      S.cpu.after = null;
      commitGame(); return;
    }
    if (full.pend === PD_ASK) {
      // 効果の対象などを人間に聞く
      S.cpu.ask = full.ask;
      if (done) S.cpu.after = done;
      const uids = [];
      for (const c of full.ask.cands) {
        if (c.f !== undefined) uids.push(S.cpu.map[c.side][c.f]);
        else if (c.h !== undefined) { const h = S.sides[tSeat(c.side)].zones.hand[c.h]; if (h) uids.push(h.uid); }
      }
      S.pick = { kind: 'cpuAsk', seat: HUMAN, uids };
      S.ctrl = HUMAN;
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
      // CPU のターンが終わった
      g.battle = null;
      g.turnPlayer = HUMAN;
      g.turn++;
      g.phase = 'start';
      S.sides[CPU_SEAT].exDraw = 0;
      S.cpu.after = null;
      afterChange();
      commitGame(); return;
    }
    const next = done || S.cpu.after;
    S.cpu.after = null;
    if (next) next();
    afterChange();
    commitGame();
  }
  /** CPU が考えている間に、準備に戻る・元に戻すなどで盤面が入れ替わったか */
  function stale(g0) {
    if (S.cpu && S.game === g0) return false;
    if (S.cpu) { S.cpu.busy = false; S.cpu.ask = null; }
    render();
    return true;
  }
  async function engineCall(msg, done) {
    const g0 = S.game;
    S.cpu.busy = true; render();
    try {
      const res = await call(msg);
      if (stale(g0)) return;
      afterEngine(res, done);
    } catch (err) { stopWith('CPUの処理でエラー：' + err.message); }
  }
  /** 人間の手番の操作をエンジンに渡す */
  function humanOp(k, a, b, c, d, done) {
    if (S.cpu.busy || S.cpu.ask) { toast('処理中です'); return true; }
    const conv = toEngine(HUMAN);
    if (conv.bad.length) { stopWith(`CPU対戦はウマ娘（UPD）のカードだけに対応しています（${conv.bad.slice(0, 3).join('、')}）`); return true; }
    snapshot();
    engineCall({ type: 'top', decks: decksForEngine(), data: conv.data, seed: seed(), k, a, b, c, d, lv: S.cpu.lv }, done);
    return true;
  }
  const unitIndex = (seat, uid) => unitsOf(S.sides[seat]).findIndex((x) => x.st.uid === uid);

  // ---------- 自分の手番の操作（app.js から呼ばれる） ----------
  /** 手札のカードを使う。エンジンで処理したら true（app.js の playCard はそのあと何もしない） */
  function interceptPlay(seat, uid, method) {
    if (!humanTurn() || seat !== HUMAN || S.cpu.stopped) return false;
    const side = S.sides[HUMAN];
    const h = side.zones.hand.findIndex((c) => c.uid === uid);
    const d = def(side.zones.hand[h]);
    if (h < 0 || !d || !NUM[d.id]) return false;
    const n = NUM[d.id];
    if (d.typeCode === 'E') {
      if (!ENGINE_EVENTS.has(n)) return false; // エンジンに無い効果は手動で
      return humanOp(OP.ACT, 4, h, 0, 0);
    }
    if (method.startsWith('raid:')) {
      const tUid = method.slice(5);
      const loc = locate(HUMAN, tUid);
      const bi = unitIndex(HUMAN, tUid);
      if (!loc || bi < 0) return false;
      let line = loc.line === 'front' ? FR : EN;
      if (line === EN && side.front.length < LINE_MAX && confirm('レイドしたキャラをフロントLに移動しますか？')) line = FR;
      return humanOp(OP.ACT, 2, h, bi, line);
    }
    let rep = 255;
    let line = method === 'front' ? FR : EN;
    if (method.startsWith('replace:')) {
      const t = locate(HUMAN, method.slice(8));
      rep = unitIndex(HUMAN, method.slice(8)); if (rep < 0 || !t) return false;
      line = t.line === 'front' ? FR : EN;
    } else if (side[line === FR ? 'front' : 'energy'].length >= LINE_MAX) return false;
    return humanOp(OP.ACT, 1, h, rep, line);
  }
  /** 場のカードのメニューに【起動メイン】を足す */
  function extraStackItems(seat, uid) {
    if (!humanTurn() || seat !== HUMAN || S.game.phase !== 'main' || S.game.battle || S.cpu.stopped) return [];
    const loc = locate(HUMAN, uid);
    const n = NUM[topCard(loc?.stack)?.id];
    if (!n || !ENGINE_ACTIVATE.has(n)) return [];
    return [{ label: '【起動メイン】を使う（効果は自動で処理）', cls: 'primary', fn: () => { const i = unitIndex(HUMAN, uid); if (i >= 0) humanOp(OP.ACT, 3, i, 0, 0); } }];
  }
  /** フェイズを進める（自分の手番）。エンジンで処理したら true */
  function interceptNext() {
    if (!humanTurn() || S.cpu.stopped) return false;
    const g = S.game;
    if (g.battle) return false;
    const go = (ph) => () => { g.phase = ph; log(`${seatName(HUMAN)}：${PHASE_LABEL[ph]}フェイズ`, 'sys'); };
    if (g.phase === 'move') {
      // 移動フェイズで動かしたキャラの「移動した時」の効果
      const start = S.cpu.moveStart?.turn === g.turn ? S.cpu.moveStart.lines : {};
      let mask = 0;
      unitsOf(S.sides[HUMAN]).forEach((x, i) => { if (start[x.st.uid] !== undefined && start[x.st.uid] !== x.line) mask |= 1 << i; });
      if (!mask) return false;
      return humanOp(OP.MOVED, mask, 0, 0, 0, go('main'));
    }
    if (g.phase === 'main') return humanOp(OP.MAINEND, 0, 0, 0, 0, go('attack'));
    if (g.phase === 'attack') return humanOp(OP.ATKEND, 0, 0, 0, 0, go('end'));
    if (g.phase === 'end') {
      return humanOp(OP.TURNEND, 0, 0, 0, 0, () => {
        log(`${seatName(HUMAN)}：場のキャラ・フィールドをアクティブにしました`);
        g.turnPlayer = CPU_SEAT; g.turn++; g.phase = 'start'; g.battle = null;
      });
    }
    return false;
  }
  /** 自分のアタック：「ブロック確認へ」でエンジンに渡す（アタック時の効果・CPU のブロック・バトル・トリガーまで） */
  function humanAttack() {
    const g = S.game, b = g.battle;
    if (!humanTurn() || !b || b.aSeat !== HUMAN || S.cpu.stopped) return false;
    const loc = locate(HUMAN, b.aUid);
    const bi = unitIndex(HUMAN, b.aUid);
    if (!loc || bi < 0) return false;
    if (S.cpu.busy || S.cpu.ask) { toast('処理中です'); return true; }
    // アタック宣言でレストにした分は、エンジンがもう一度やるので戻しておく
    loc.stack.rest = false;
    if (loc.stack.atk?.turn === g.turn) { loc.stack.atk.n--; if (!loc.stack.atk.n) loc.stack.atk = null; }
    g.battle = null;
    return humanOp(OP.ATK, bi, 0, 0, 0);
  }

  // ---------- CPU の手番 ----------
  function runCpuTurn() {
    const g = S.game;
    const conv = toEngine(CPU_SEAT);
    if (conv.bad.length) return stopWith(`CPU対戦はウマ娘（UPD）のカードだけに対応しています（${conv.bad.slice(0, 3).join('、')}）`);
    snapshot();
    S.sides[CPU_SEAT].lastStart = g.turn;
    engineCall({ type: 'tturn', decks: decksForEngine(), data: conv.data, seed: seed(), lv: S.cpu.lv });
  }
  /** CPU のアタックに対して、人間がブロックを選んだ（uid が空ならブロックしない） */
  function humanBlock(uid) {
    const b = S.game.battle;
    if (!b || !b.cpu || S.cpu.busy) return;
    const units = S.cpu.map[eSeat(HUMAN)];
    const idx = uid ? units.indexOf(uid) : -1;
    const k = b.cand.indexOf(idx);
    if (k < 0) { toast('そのキャラではブロックできません'); return; }
    const loc = uid ? locate(HUMAN, uid) : null;
    log(uid ? `${seatName(HUMAN)}：${cardName(topCard(loc.stack))}でブロック` : `${seatName(HUMAN)}：ブロックしません`);
    S.game.battle = null;
    engineCall({ type: 'tchoose', i: k });
  }
  /** エンジンの質問に答える */
  function answer(v) {
    if (!S.cpu?.ask || S.cpu.busy) return;
    const c = S.cpu.ask.cands.find((x) => x.v === v);
    if (!c) return;
    engineCall({ type: 'tanswer', v });
  }
  function answerUid(uid) {
    const a = S.cpu?.ask;
    if (!a) return false;
    const c = a.cands.find((x) => (x.f !== undefined && S.cpu.map[x.side][x.f] === uid) ||
      (x.h !== undefined && S.sides[tSeat(x.side)].zones.hand[x.h]?.uid === uid));
    if (!c) return false;
    answer(c.v);
    return true;
  }
  /** 質問の表示（app.js の中央のバーに出す） */
  function askHTML() {
    const a = S.cpu?.ask;
    if (!a) return '';
    const look = a.look?.length ? `<div class="ask-look">${a.look.map((n, i) => {
      const c = a.cands.find((x) => x.v === i && x.card === n);
      const d = UPD[n - 1];
      return `<div class="hcard ${c ? 'pickable' : 'dim'}" ${c ? `data-a="cpuans" data-v="${c.v}"` : ''}>${cardFace({ uid: 'look' + i, id: d.id })}</div>`;
    }).join('')}</div>` : '';
    const minor = (c) => c.v < 0 || ((a.kind === K.YESNO || a.kind === K.NUM) && !c.v);
    const btns = a.cands.map((c) => `<button data-a="cpuans" data-v="${c.v}" class="${minor(c) ? '' : 'primary'}">${esc(c.label)}</button>`).join('');
    const hint = a.kind === K.OWNF || a.kind === K.OPPF || a.kind === K.HAND ? '<small class="muted">（光っているカードをクリックしても選べます）</small>' : '';
    // 質問の直前に起きたこと（アタックが通った・ライフからトリガーが出た など）
    const name = (x) => seatName(x === '先攻' ? S.game.first : other(S.game.first));
    const ctx = (a.ctx || '').split('\n').map(cleanLine).filter((l) => l && !/^---/.test(l)).slice(-4)
      .map((l) => `<div>${esc(l.trim().replace(/先攻|後攻/g, name))}</div>`).join('');
    return `<div class="prompt big ask">${ctx ? `<div class="ask-ctx">${ctx}</div>` : ''}<div>${esc(a.title)} ${hint}</div>${look}<div class="ask-btns">${btns}</div></div>`;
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
    if (!cpuOn() || !ready || S.cpu.busy || S.cpu.stopped || S.cpu.ask) return;
    const g = S.game;
    const side = S.sides[CPU_SEAT];
    if (!g.started) {
      if (side.stage === 'none' && side.deckList) { act(() => prepare(CPU_SEAT))(); return; }
      if (side.stage === 'mull') { act(() => finishMulligan(CPU_SEAT, !keepOK(side.zones.hand)))(); return; }
      return;
    }
    if (g.winner !== null) return;
    // 自分の移動フェイズの始まりの位置を覚えておく（「移動した時」の効果のため）
    if (g.turnPlayer === HUMAN && g.phase === 'move' && S.cpu.moveStart?.turn !== g.turn) {
      const lines = {};
      unitsOf(S.sides[HUMAN]).forEach((x) => { lines[x.st.uid] = x.line; });
      S.cpu.moveStart = { turn: g.turn, lines };
    }
    if (!g.battle && g.turnPlayer === CPU_SEAT && g.phase === 'start' && side.lastStart !== g.turn) runCpuTurn();
  }
  function stopWith(msg) {
    if (S.cpu) { S.cpu.busy = false; S.cpu.stopped = true; S.cpu.ask = null; }
    if (S.pick?.kind === 'cpuAsk') S.pick = null;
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
        <li>操作はふだんの対戦テーブルと同じです。カードの効果（登場時・退場時・アタック時・移動した時・トリガー・イベント・起動メイン）は自動で処理され、<b>対象などを選ぶところだけ</b>質問が出ます（光っているカードをクリックするか、ボタンで選びます）</li>
        <li>【起動メイン】は、場のカードをクリックしたメニューの「【起動メイン】を使う」から使います</li>
        <li>自分がアタックして「ブロック確認へ」を押すと、CPUのブロック・バトル・トリガーまで自動で進みます</li>
        <li>CPUの手番は自動で進み、ログに流れが出ます。CPUがアタックしてきたら、いつものブロックのボタンで選びます</li>
        <li>一部のイベント（自動にしていないもの）は、今までどおり手動で処理してください。手動で動かした内容（移動・BP修正・レスト／アクティブなど）も、次の自動処理に伝わります</li>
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
      S.cpu = { seat: CPU_SEAT, lv, deck, busy: false, stopped: false, map: [[], []], ask: null, after: null, moveStart: null };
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
      if (S.pick?.kind === 'cpuAsk') S.pick = null;
      log('CPU対戦をやめました', 'sys');
    })();
  }

  window.CPU = {
    isCpu, openSetup, humanBlock, interceptPlay, interceptNext, humanAttack, extraStackItems, answer, answerUid, askHTML,
    afterRender() { if (cpuOn()) { startWorker(); tick(); } },
    busy: () => !!S.cpu?.busy,
    asking: () => !!S.cpu?.ask,
    label: () => (S.cpu ? `CPU対戦中（${LV[S.cpu.lv].name}）` : 'CPU対戦'),
  };
  S.cpu = null;
  render();
})();
