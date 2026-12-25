'use strict';
/* UA 対戦テーブル（ユニオンアリーナ 非公式）
 * 一人回し ＋ PeerJS(WebRTC) によるP2Pオンライン対戦。
 * 各プレイヤーは自分側の盤面だけを書き換える。相手側への効果（退場・レスト・手札に戻す等）は
 * 「op」メッセージで相手のブラウザに依頼し、相手側で適用してもらう。
 */

// ---------- 定数 ----------
const PHASES = ['start', 'move', 'main', 'attack', 'end'];
const PHASE_LABEL = { start: 'スタート', move: 'ムーブ', main: 'メイン', attack: 'アタック', end: 'エンド' };
const COLOR_HEX = { R: '#d9534f', B: '#3b7dd8', Y: '#d9a91e', P: '#8a4fbf', G: '#3a9a5b' };
const COLOR_JA = { R: '赤', B: '青', Y: '黄', P: '紫', G: '緑' };
const ZONE_LABEL = {
  deck: '山札', hand: '手札', life: 'ライフ', trash: '場外', remove: 'リムーブ', look: '確認中', reveal: '公開中',
  front: 'フロントL', energy: 'エナジーL',
};
const HIDDEN_ZONES = ['deck', 'hand', 'life', 'look'];
const LINE_MAX = 4;
const HAND_MAX = 8;
const LIFE_START = 7;
const HAND_START = 7;
const PEER_PREFIX = 'uatable-';
const LS_DECKS = 'uat_decks_v1';
const LS_NAME = 'uat_name';
const LS_OPTS = 'uat_opts_v1';
const DB = window.UA_DATA.cards;

// ---------- 状態 ----------
function newSide(name) {
  return {
    name, deckName: '', deckList: null,
    zones: { deck: [], hand: [], life: [], trash: [], remove: [], look: [], reveal: [] },
    front: [], energy: [], ap: [],
    ownTurns: 0, lastStart: 0, exDraw: 0, stage: 'none', mulled: false,
    dmgLeft: 0, trig: null, discard: 0, lost: false,
  };
}
function newGame() {
  return { started: false, first: null, turnPlayer: null, turn: 0, phase: null, battle: null, winner: null };
}
const S = {
  mode: 'solo', mySeat: 0, ctrl: 0,
  sides: [newSide('P1'), newSide('P2')],
  game: newGame(),
  logs: [], undo: [],
  modal: null, preview: null, pick: null,
  room: '', connected: false, oppName: '',
  opts: { autoSwitch: true, strict: true, zoom: true },
};

// ---------- ユーティリティ ----------
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let uidSeq = 1;
const newUid = () => Math.random().toString(36).slice(2, 6) + (uidSeq++).toString(36);
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const other = (seat) => 1 - seat;
const online = () => S.mode !== 'solo';
const canEdit = (seat) => !online() || seat === S.mySeat;
const now = () => new Date().toTimeString().slice(0, 5);
const def = (c) => (c && DB[c.id]) || null;
const topCard = (st) => st.cards[st.cards.length - 1];
const topDef = (st) => def(topCard(st));
function seatName(seat) { return S.sides[seat]?.name || `P${seat + 1}`; }
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.tm); toast.tm = setTimeout(() => { t.hidden = true; }, 2800);
}
function addLog(e) { S.logs.push(e); if (S.logs.length > 300) S.logs.shift(); renderLog(); }
function log(text, kind = '') {
  const e = { t: now(), text, kind };
  addLog(e);
  if (online()) send({ t: 'log', e });
}
function cardName(c) { const d = def(c); return d ? d.name : '？'; }

// ---------- 効果値（BP・キーワード・エナジー） ----------
function tmpOf(st) { return st.tmp && st.tmp.turn === S.game.turn ? st.tmp : null; }
function stackBP(st) {
  const d = topDef(st); if (!d) return 0;
  return d.bp + (st.bpMod || 0) + (tmpOf(st)?.bp || 0);
}
const KW_NAME = { step: 'ステップ', noimp: 'インパクト無効', imp: 'インパクト', dmg: 'ダメージ', snipe: '狙い撃ち', atk2: '2回アタック', blk2: '2回ブロック' };
/** レイドしているか（下にレイド元が重なっているか） */
const isRaided = (st) => st.cards.length > 1;
/** レイドを持つキャラで、そのキーワードが【レイド】より下（レイド枠内）にあるか。枠内はレイドしている時だけ有効 */
function inRaidBox(d, key) {
  if (!d?.kws?.raid || key === 'raid') return false;
  const t = d.effect || '';
  const i = t.indexOf('【レイド】');
  return !(i > 0 ? t.slice(0, i) : '').includes('【' + (KW_NAME[key] || key));
}
function stackKw(st, key) {
  const d = topDef(st);
  const base = inRaidBox(d, key) && !isRaided(st) ? undefined : d?.kws?.[key];
  const t = tmpOf(st)?.kws?.[key];
  const p = st.kws?.[key];
  if (key === 'imp' || key === 'dmg') {
    const vals = [base, t, p].filter((v) => typeof v === 'number');
    const add = (tmpOf(st)?.kws?.impPlus || 0) + (st.kws?.impPlus || 0);
    if (key === 'imp') {
      if (!vals.length && !add) return 0;
      return Math.max(0, ...vals) + add;
    }
    return vals.length ? Math.max(...vals) : 0;
  }
  return !!(base || t || p);
}
function addTmp(st, patch) {
  if (!tmpOf(st)) st.tmp = { turn: S.game.turn, bp: 0, kws: {} };
  if (patch.bp) st.tmp.bp += patch.bp;
  if (patch.kws) {
    for (const [k, v] of Object.entries(patch.kws)) {
      if (k === 'impPlus') st.tmp.kws.impPlus = (st.tmp.kws.impPlus || 0) + v;
      else st.tmp.kws[k] = v;
    }
  }
}
function energyOf(seat) {
  const side = S.sides[seat];
  const e = { R: 0, B: 0, Y: 0, P: 0, G: 0 };
  for (const st of side.energy) {
    const d = topDef(st);
    if (d) for (const g of d.gen) if (g in e) e[g]++;
    if (st.enMod && d && d.color in e) e[d.color] += st.enMod;
  }
  return e;
}
function energyOk(seat, d) { return !d.need || energyOf(seat)[d.color] >= d.need; }
function activeAP(seat) { return S.sides[seat].ap.filter((a) => !a.rest).length; }

// ---------- 通信 ----------
let peer = null, conn = null;
function send(msg) { if (conn && conn.open) { try { conn.send(msg); } catch (e) { console.warn(e); } } }
function maskSide(side) {
  const o = JSON.parse(JSON.stringify(side));
  delete o.deckList;
  for (const z of HIDDEN_ZONES) o.zones[z] = o.zones[z].map((c) => (c.revealed ? c : { uid: c.uid, hidden: true }));
  return o;
}
function sendSide() { if (online()) send({ t: 'side', seat: S.mySeat, side: maskSide(S.sides[S.mySeat]) }); }
function sendGame() { if (online()) send({ t: 'game', game: S.game }); }
function onData(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.t) {
    case 'hello':
      S.oppName = String(msg.name || '相手').slice(0, 20);
      addLog({ t: now(), text: `${S.oppName} が入室しました`, kind: 'sys' });
      break;
    case 'side':
      if (msg.seat === other(S.mySeat) && msg.side && msg.side.zones) S.sides[msg.seat] = msg.side;
      break;
    case 'game':
      if (msg.game) {
        if (S.game.started && !msg.game.started) { resetSide(S.sides[S.mySeat]); S.pick = null; sendSide(); }
        S.game = msg.game;
      }
      break;
    case 'op':
      if (msg.seat === S.mySeat && OPS[msg.name]) { OPS[msg.name](msg.seat, msg.args || {}); sendSide(); sendGame(); }
      break;
    case 'log':
      if (msg.e) addLog({ t: String(msg.e.t || now()).slice(0, 5), text: String(msg.e.text).slice(0, 300), kind: ['sys', ''].includes(msg.e.kind) ? msg.e.kind : '' });
      break;
    case 'chat':
      addLog({ t: now(), text: `${String(msg.from || '相手').slice(0, 20)}: ${String(msg.text).slice(0, 200)}`, kind: 'chat' });
      break;
    case 'reqsync': sendSide(); sendGame(); break;
  }
  if (afterChange()) { sendSide(); sendGame(); }
  render();
}
function myName() { return (localStorage.getItem(LS_NAME) || '').trim() || 'プレイヤー'; }
function randCode() {
  const ch = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = '';
  for (let i = 0; i < 6; i++) s += ch[Math.floor(Math.random() * ch.length)];
  return s;
}
function ensurePeerLib() {
  if (!window.Peer) { toast('通信ライブラリ(PeerJS)を読み込めませんでした。ネット接続を確認してください'); return false; }
  return true;
}
function goOnline(mode, code) {
  const mine = S.sides[S.ctrl];
  mine.name = myName();
  S.mode = mode; S.mySeat = mode === 'host' ? 0 : 1; S.ctrl = S.mySeat;
  S.sides = [null, null];
  S.sides[S.mySeat] = mine;
  S.sides[other(S.mySeat)] = newSide('相手');
  S.game = newGame(); S.undo = []; S.room = code; S.connected = false;
  resetSide(mine);
}
function hostRoom() {
  if (!ensurePeerLib()) return;
  leaveRoom(true);
  const code = randCode();
  peer = new Peer(PEER_PREFIX + code);
  peer.on('open', () => {
    goOnline('host', code);
    addLog({ t: now(), text: `ルーム ${code} を作成しました。招待リンクを相手に送ってください`, kind: 'sys' });
    render(); openModal({ type: 'room' });
  });
  peer.on('connection', (c) => {
    if (conn && conn.open) { c.on('open', () => { c.send({ t: 'log', e: { t: now(), text: 'このルームは満員です', kind: 'sys' } }); setTimeout(() => c.close(), 500); }); return; }
    setupConn(c);
  });
  peer.on('error', (e) => { toast('通信エラー：' + e.type); console.warn(e); });
  peer.on('disconnected', () => { try { peer.reconnect(); } catch { /* noop */ } });
}
function joinRoom(code) {
  if (!ensurePeerLib()) return;
  code = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4,10}$/.test(code)) { toast('ルームコードを確認してください'); return; }
  leaveRoom(true);
  peer = new Peer();
  peer.on('open', () => {
    goOnline('guest', code);
    setupConn(peer.connect(PEER_PREFIX + code, { reliable: true }));
    addLog({ t: now(), text: `ルーム ${code} に接続中…`, kind: 'sys' });
    render();
  });
  peer.on('error', (e) => {
    toast(e.type === 'peer-unavailable' ? 'ルームが見つかりません（コード違い／相手がページを閉じた可能性）' : '通信エラー：' + e.type);
    console.warn(e);
  });
}
function setupConn(c) {
  conn = c;
  c.on('open', () => {
    S.connected = true;
    send({ t: 'hello', name: myName() });
    sendSide();
    if (S.mode === 'host') sendGame();
    send({ t: 'reqsync' });
    addLog({ t: now(), text: '相手と接続しました', kind: 'sys' });
    if (S.modal?.type === 'room') closeModal();
    render();
  });
  c.on('data', onData);
  c.on('close', () => { S.connected = false; conn = null; addLog({ t: now(), text: '相手との接続が切れました', kind: 'sys' }); render(); });
  c.on('error', (e) => console.warn(e));
}
function leaveRoom(silent) {
  try { conn && conn.close(); } catch { /* noop */ }
  try { peer && peer.destroy(); } catch { /* noop */ }
  conn = null; peer = null;
  if (!silent && online()) {
    const mine = S.sides[S.mySeat];
    S.mode = 'solo'; S.mySeat = 0; S.ctrl = 0; S.sides = [mine, newSide('P2')];
    S.game = newGame(); S.connected = false; S.room = ''; S.undo = [];
    resetSide(mine);
    addLog({ t: now(), text: '一人回しモードに戻りました', kind: 'sys' });
    render();
  }
}

// ---------- 元に戻す ----------
function snapshot() {
  const snap = online()
    ? { side: JSON.stringify(S.sides[S.mySeat]), game: JSON.stringify(S.game) }
    : { sides: JSON.stringify(S.sides), game: JSON.stringify(S.game), ctrl: S.ctrl };
  S.undo.push(snap);
  if (S.undo.length > 50) S.undo.shift();
}
function undo() {
  const snap = S.undo.pop();
  if (!snap) return toast('これ以上戻せません');
  if (snap.side) { S.sides[S.mySeat] = JSON.parse(snap.side); S.game = JSON.parse(snap.game); sendGame(); }
  else { S.sides = JSON.parse(snap.sides); S.game = JSON.parse(snap.game); S.ctrl = snap.ctrl; }
  log(`${seatName(online() ? S.mySeat : S.ctrl)}：1手戻しました`, 'sys');
  commit();
}
function commit() { sendSide(); render(); }
function commitGame() { sendGame(); commit(); }
/** ユーザー操作の入口：スナップショット → 実行 → 送信・再描画 */
function act(fn) { return (...a) => { snapshot(); fn(...a); afterChange(); commitGame(); }; }

// ---------- 盤面の基本操作 ----------
function resetSide(side) {
  for (const z of Object.keys(side.zones)) side.zones[z] = [];
  side.front = []; side.energy = []; side.ap = [];
  Object.assign(side, { ownTurns: 0, lastStart: 0, exDraw: 0, stage: 'none', mulled: false, dmgLeft: 0, trig: null, discard: 0, lost: false });
}
function locate(seat, uid) {
  const side = S.sides[seat];
  for (const line of ['front', 'energy']) {
    const i = side[line].findIndex((st) => st.uid === uid);
    if (i >= 0) return { kind: 'stack', line, idx: i, stack: side[line][i] };
    for (let k = 0; k < side[line].length; k++) {
      const j = side[line][k].cards.findIndex((c) => c.uid === uid);
      if (j >= 0) return { kind: 'under', line, idx: k, stack: side[line][k], cidx: j, card: side[line][k].cards[j] };
    }
  }
  for (const [z, arr] of Object.entries(side.zones)) {
    const i = arr.findIndex((c) => c.uid === uid);
    if (i >= 0) return { kind: 'card', zone: z, idx: i, card: arr[i] };
  }
  return null;
}
function takeCard(seat, uid) {
  const side = S.sides[seat];
  const loc = locate(seat, uid);
  if (!loc) return null;
  if (loc.kind === 'card') return side.zones[loc.zone].splice(loc.idx, 1)[0];
  if (loc.kind === 'under') {
    const c = loc.stack.cards.splice(loc.cidx, 1)[0];
    if (!loc.stack.cards.length) side[loc.line].splice(loc.idx, 1);
    return c;
  }
  return null;
}
function newStack(cards, rest) { return { uid: newUid(), cards, rest: !!rest, freeze: false, bpMod: 0, enMod: 0, kws: {}, tmp: null, atk: null, blk: null }; }
/** 札を置く。to: hand/trash/remove/life/deckTop/deckBottom/front/energy */
function putCards(seat, cards, to, opts = {}) {
  const side = S.sides[seat];
  for (const c of cards) delete c.revealed;
  if (to === 'deckTop') side.zones.deck.push(...cards);
  else if (to === 'deckBottom') side.zones.deck.unshift(...cards.slice().reverse());
  else if (to === 'front' || to === 'energy') side[to].push(newStack(cards, opts.rest));
  else side.zones[to].push(...cards);
}
/** 場のスタックを移動。ライン間はそのまま、それ以外は重なっている札ごと移す */
function moveStack(seat, stUid, to) {
  const side = S.sides[seat];
  const loc = locate(seat, stUid);
  if (!loc || loc.kind !== 'stack') return false;
  const st = loc.stack;
  if (to === 'front' || to === 'energy') {
    if (loc.line === to) return false;
    if (side[to].length >= LINE_MAX) { toast(`${ZONE_LABEL[to]}に空きがありません`); return false; }
    side[loc.line].splice(loc.idx, 1);
    side[to].push(st);
    return true;
  }
  side[loc.line].splice(loc.idx, 1);
  putCards(seat, st.cards.slice().reverse(), to);
  return true;
}
function draw(seat, n = 1, why = '') {
  const side = S.sides[seat];
  let got = 0;
  for (let i = 0; i < n; i++) {
    const c = side.zones.deck.pop();
    if (!c) break;
    side.zones.hand.push(c); got++;
  }
  if (got) log(`${seatName(seat)}：${why}${got}枚引きました`);
  return got;
}
function restAP(seat, n) {
  let left = n;
  for (const a of S.sides[seat].ap) if (left > 0 && !a.rest) { a.rest = true; left--; }
  return n - left;
}
function lose(seat, why) {
  if (S.game.winner !== null && S.game.winner !== undefined) return;
  S.sides[seat].lost = true;
  S.game.winner = other(seat);
  S.game.battle = null;
  log(`${seatName(seat)}：${why}。${seatName(other(seat))} の勝利！`, 'sys');
}

// ---------- 相手側にも働く操作（op） ----------
const OPS = {
  retire(seat, { uid }) {
    const loc = locate(seat, uid);
    if (loc?.kind === 'stack') { log(`${seatName(seat)}：${cardName(topCard(loc.stack))}が退場しました`); moveStack(seat, uid, 'trash'); }
  },
  bounce(seat, { uid }) {
    const loc = locate(seat, uid);
    if (loc?.kind === 'stack') { log(`${seatName(seat)}：${cardName(topCard(loc.stack))}が手札に戻りました`); moveStack(seat, uid, 'hand'); }
  },
  rest(seat, { uid, freeze }) {
    const loc = locate(seat, uid);
    if (loc?.kind === 'stack') {
      loc.stack.rest = true; if (freeze) loc.stack.freeze = true;
      log(`${seatName(seat)}：${cardName(topCard(loc.stack))}がレストになりました${freeze ? '（次の1回アクティブにならない）' : ''}`);
    }
  },
  activate(seat, { uid }) {
    const loc = locate(seat, uid);
    if (loc?.kind === 'stack') loc.stack.rest = false;
  },
  bp(seat, { uid, n }) {
    const loc = locate(seat, uid);
    if (loc?.kind === 'stack') { addTmp(loc.stack, { bp: n }); log(`${seatName(seat)}：${cardName(topCard(loc.stack))} BP${n > 0 ? '+' : ''}${n}（このターン中）`); }
  },
  afterAttack(seat, { uid }) {
    const loc = locate(seat, uid);
    if (loc?.kind === 'stack' && stackKw(loc.stack, 'atk2') && loc.stack.atk?.turn === S.game.turn && loc.stack.atk.n === 1) {
      loc.stack.rest = false; log(`${seatName(seat)}：${cardName(topCard(loc.stack))}【2回アタック】でアクティブになりました`);
    }
  },
  damage(seat, { n }) { startDamage(seat, n); },
};
function op(seat, name, args) {
  if (canEdit(seat)) OPS[name](seat, args);
  else send({ t: 'op', seat, name, args });
}

// ---------- ゲームの準備 ----------
function deckCards(list) {
  const out = [];
  for (const [id, n] of Object.entries(list)) for (let i = 0; i < n; i++) if (DB[id]) out.push({ uid: newUid(), id });
  return out;
}
function prepare(seat) {
  const side = S.sides[seat];
  if (!side.deckList) { toast(`${seatName(seat)}のデッキを選んでください`); return; }
  resetSide(side);
  side.zones.deck = shuffle(deckCards(side.deckList));
  draw(seat, HAND_START, '初期手札を');
  side.stage = 'mull';
  log(`${seatName(seat)}：デッキ「${side.deckName}」をシャッフルしました（${side.zones.deck.length + HAND_START}枚）`);
}
function finishMulligan(seat, redo) {
  const side = S.sides[seat];
  if (redo) {
    side.zones.deck.push(...side.zones.hand.splice(0));
    shuffle(side.zones.deck);
    draw(seat, HAND_START, '引き直して');
  }
  for (let i = 0; i < LIFE_START; i++) { const c = side.zones.deck.pop(); if (c) side.zones.life.push(c); }
  side.stage = 'ready';
  log(`${seatName(seat)}：ライフを${side.zones.life.length}枚置きました${redo ? '' : '（引き直しなし）'}`);
}
function startGame(first) {
  S.game = { ...newGame(), started: true, first, turnPlayer: first, turn: 1, phase: 'start' };
  log(`ゲーム開始！ 先攻は ${seatName(first)} です`, 'sys');
}

// ---------- ターン進行 ----------
/** 状態が変わった後に、自動で進める処理（自分の担当分だけ） */
function afterChange() {
  const g = S.game;
  if (!g.started || g.winner !== null) return false;
  const tp = g.turnPlayer;
  const side = S.sides[tp];
  let did = false;
  const cpuSeat = !!S.cpu && tp === S.cpu.seat; // CPU対戦：CPU の手番は cpu/table-cpu.js が進める
  if (g.phase === 'start' && canEdit(tp) && side.lastStart !== g.turn && !cpuSeat) { doStart(tp); did = true; }
  if (S.opts.autoSwitch && !online() && !S.cpu) {
    const need = pendingSeat();
    S.ctrl = need ?? tp;
  }
  return did;
}
/** 一人回しで、いま入力が必要な席（ブロック・トリガー等） */
function pendingSeat() {
  for (const seat of [0, 1]) { const s = S.sides[seat]; if (s.trig || s.discard || s.dmgLeft) return seat; }
  const b = S.game.battle;
  if (b && (b.step === 'block' || b.step === 'resolve')) return other(b.aSeat);
  return null;
}
function doStart(seat) {
  const side = S.sides[seat];
  const g = S.game;
  side.lastStart = g.turn;
  side.ownTurns++;
  side.exDraw = 0;
  for (const a of side.ap) a.rest = false;
  for (const st of [...side.front, ...side.energy]) { if (st.freeze) { st.freeze = false; } else st.rest = false; }
  const target = seat === g.first ? Math.min(3, side.ownTurns) : side.ownTurns <= 2 ? 2 : 3;
  let added = 0;
  while (side.ap.length < target) { side.ap.push({ rest: false }); added++; }
  log(`── ${seatName(seat)} のターン（${side.ownTurns}ターン目）──`, 'sys');
  if (added) log(`${seatName(seat)}：APカードを${added}枚置きました（AP ${side.ap.length}）`);
  if (seat === g.first && side.ownTurns === 1) { log(`${seatName(seat)}：先攻1ターン目はドローしません`); return; }
  if (!side.zones.deck.length) { lose(seat, '山札が0枚でカードを引けません'); return; }
  draw(seat, 1, 'ドロー：');
}
function extraDraw(seat) {
  const side = S.sides[seat];
  if (side.exDraw) return toast('エクストラドローは1ターンに1回です');
  if (activeAP(seat) < 1) return toast('アクティブのAPがありません');
  if (!side.zones.deck.length) return toast('山札がありません');
  restAP(seat, 1); side.exDraw = 1;
  draw(seat, 1, 'エクストラドロー（AP1）：');
}
function nextPhase() {
  const g = S.game;
  if (g.battle) return toast('バトルの処理中です');
  if (window.CPU && window.CPU.interceptNext()) return; // CPU対戦：フェイズの終わりの効果をエンジンで処理
  const side = S.sides[g.turnPlayer];
  if (side.trig || side.dmgLeft || side.discard) return toast('処理中の選択があります');
  const i = PHASES.indexOf(g.phase);
  if (g.phase === 'end') return passTurn();
  g.phase = PHASES[i + 1];
  log(`${seatName(g.turnPlayer)}：${PHASE_LABEL[g.phase]}フェイズ`, 'sys');
  if (g.phase === 'end') doEnd(g.turnPlayer);
}
function doEnd(seat) {
  const side = S.sides[seat];
  for (const st of [...side.front, ...side.energy]) { if (st.rest) { if (st.freeze) st.freeze = false; else st.rest = false; } }
  log(`${seatName(seat)}：場のキャラ・フィールドをアクティブにしました`);
  if (side.zones.hand.length > HAND_MAX) {
    side.discard = side.zones.hand.length - HAND_MAX;
    log(`${seatName(seat)}：手札が${HAND_MAX}枚を超えています。${side.discard}枚をリムーブに置いてください`);
  }
}
function passTurn() {
  const g = S.game;
  const side = S.sides[g.turnPlayer];
  if (side.discard) return toast('手札をリムーブに置いてください');
  g.turnPlayer = other(g.turnPlayer);
  g.turn++;
  g.phase = 'start';
  g.battle = null;
}

// ---------- カードの使用（登場・レイド・イベント） ----------
/** このターン中に自分が直前に手札から使用したカード（{ id, raid }） */
function lastUsed(seat) { const l = S.sides[seat].lastUsed; return l && l.turn === S.game.turn ? l : null; }
function setLastUsed(seat, d, raid) { S.sides[seat].lastUsed = { turn: S.game.turn, id: d.id, raid: !!raid }; }
/** 手札にあるカードの消費AP。カードの効果テキストにある軽減（直前に使用したカード・場のキャラ）を入れた値 */
function apCost(seat, d) {
  if (!d) return 0;
  let ap = d.ap;
  const t = d.effect || '';
  const m = t.match(/このターン中に自分が直前に手札から使用したカードが(?:必要エナジーが(\d+)以上の)?〈(.+?)〉の場合、手札にあるこのカードの消費APを『?-(\d+)』?する。(?:その〈.+?〉がレイドしていた場合、『-(\d+)』に代わる。)?/);
  if (m) {
    const l = lastUsed(seat); const ld = l && DB[l.id];
    if (ld && ld.name === m[2] && (!m[1] || ld.need >= Number(m[1]))) ap -= l.raid && m[4] ? Number(m[4]) : Number(m[3]);
  }
  const m2 = t.match(/自分の場に〈(.+?)〉がある場合、手札にあるこのカードの消費APを-(\d+)する。/);
  if (m2) { const side = S.sides[seat]; if ([...side.front, ...side.energy].some((st) => topDef(st)?.name === m2[1])) ap -= Number(m2[2]); }
  return Math.max(0, ap);
}
function playCheck(seat, d, ap = apCost(seat, d)) {
  const probs = [];
  if (activeAP(seat) < ap) probs.push(`AP不足（必要${ap} / アクティブ${activeAP(seat)}）`);
  if (!energyOk(seat, d)) probs.push(`エナジー不足（必要 ${COLOR_JA[d.color] || ''}${d.need} / 現在${energyOf(seat)[d.color] || 0}）`);
  const g = S.game;
  if (!(g.started && g.turnPlayer === seat && g.phase === 'main')) probs.push('自分のメインフェイズではありません');
  return probs;
}
function raidTargets(seat, d) {
  const name = d.kws.raid;
  if (!name) return [];
  const side = S.sides[seat];
  return [...side.front, ...side.energy].filter((st) => topDef(st)?.name === name && topDef(st)?.typeCode === 'C');
}
/** 登場先のライン。method が 'front' ならフロントL、それ以外（normal / energy）はエナジーL */
function playLine(method) { return method === 'front' ? 'front' : 'energy'; }
/** 手札のカードを使う。method: front / energy（normal はエナジーL）/ raid:<stackUid> / replace:<stackUid>。apPay：支払うAP（省略時はカードの消費AP） */
function playCard(seat, uid, method = 'normal', apPay = null) {
  if (window.CPU && window.CPU.interceptPlay(seat, uid, method)) return; // CPU対戦：効果ごとエンジンで処理
  const side = S.sides[seat];
  const loc = locate(seat, uid);
  if (!loc || loc.kind !== 'card') return;
  const d = def(loc.card);
  if (!d) return;
  const ap = apPay === null ? apCost(seat, d) : apPay;
  const paid = restAP(seat, ap);
  const payAP = paid;
  if (d.typeCode === 'E') {
    takeCard(seat, uid);
    side.zones.trash.push(loc.card);
    setLastUsed(seat, d, false);
    log(`${seatName(seat)}：イベント「${d.name}」を使用（AP${payAP}）。効果を処理してください`);
    return;
  }
  if (method.startsWith('raid:')) {
    const target = locate(seat, method.slice(5));
    if (!target || target.kind !== 'stack') return;
    takeCard(seat, uid);
    target.stack.cards.push(loc.card);
    target.stack.rest = false;
    target.stack.tmp = null; target.stack.bpMod = 0; target.stack.kws = {}; target.stack.enMod = 0;
    setLastUsed(seat, d, true);
    log(`${seatName(seat)}：${d.name}を${cardName(target.stack.cards[target.stack.cards.length - 2])}にレイド（アクティブ／AP${payAP}）。【登場時】があれば処理してください`);
    if (target.line === 'energy' && side.front.length < LINE_MAX) {
      S.pick = { kind: 'raidMove', seat, uid: target.stack.uid };
    }
    return;
  }
  let line = playLine(method);
  if (method.startsWith('replace:')) {
    const t = locate(seat, method.slice(8));
    if (t?.kind === 'stack') { line = t.line; const nm = cardName(topCard(t.stack)); moveStack(seat, t.stack.uid, 'remove'); log(`${seatName(seat)}：${ZONE_LABEL[line]}がいっぱいのため、${nm}をリムーブに置きました`); }
  }
  if (side[line].length >= LINE_MAX) { toast(`${ZONE_LABEL[line]}に空きがありません`); return; }
  takeCard(seat, uid);
  putCards(seat, [loc.card], line, { rest: true });
  setLastUsed(seat, d, false);
  log(`${seatName(seat)}：${d.name}を登場（${ZONE_LABEL[line]}・レスト／AP${payAP}）${d.typeCode === 'C' ? '。【登場時】があれば処理してください' : ''}`);
}

// ---------- アタック・ブロック・バトル ----------
function declareAttack(seat, stUid, snipeUid = null) {
  const g = S.game;
  const loc = locate(seat, stUid);
  if (!loc || loc.line !== 'front') return;
  const st = loc.stack;
  st.rest = true;
  if (st.atk?.turn === g.turn) st.atk.n++; else st.atk = { turn: g.turn, n: 1 };
  g.battle = { aSeat: seat, aUid: stUid, step: 'atk', bUid: snipeUid, snipe: !!snipeUid };
  const t = snipeUid ? locate(other(seat), snipeUid) : null;
  log(`${seatName(seat)}：${cardName(topCard(st))}（BP${stackBP(st)}）でアタック${t ? `【狙い撃ち】→ ${cardName(topCard(t.stack))}` : ''}`);
}
function toBlockStep() {
  const b = S.game.battle; if (!b) return;
  b.step = b.snipe ? 'resolve' : 'block';
  if (b.snipe) log('【狙い撃ち】のため、ブロックはできません');
}
function chooseBlock(seat, uid) {
  const b = S.game.battle; if (!b) return;
  if (uid) {
    const loc = locate(seat, uid);
    if (!loc || loc.line !== 'front' || loc.stack.rest) return toast('アクティブのフロントLのキャラでブロックしてください');
    loc.stack.rest = true;
    if (loc.stack.blk?.turn === S.game.turn) loc.stack.blk.n++; else loc.stack.blk = { turn: S.game.turn, n: 1 };
    b.bUid = uid;
    log(`${seatName(seat)}：${cardName(topCard(loc.stack))}（BP${stackBP(loc.stack)}）でブロック`);
  } else {
    b.bUid = null;
    log(`${seatName(seat)}：ブロックしません`);
  }
  b.step = 'resolve';
}
/** 防御側が実行。BP比較 → 退場 → インパクト／ダメージ */
function resolveBattle() {
  const b = S.game.battle; if (!b) return;
  const dSeat = other(b.aSeat);
  const aLoc = locate(b.aSeat, b.aUid);
  if (!aLoc) { log('アタックしたキャラが場にいないため、バトルは終了しました'); return endBattle(); }
  const att = aLoc.stack;
  if (b.bUid) {
    const bLoc = locate(dSeat, b.bUid);
    if (!bLoc) { log('バトル相手が場にいないため、バトルは終了しました'); return endBattle(); }
    const blk = bLoc.stack;
    const aBP = stackBP(att), bBP = stackBP(blk);
    if (aBP >= bBP) {
      log(`バトル：${cardName(topCard(att))} ${aBP} ≧ ${cardName(topCard(blk))} ${bBP} → アタック側の勝ち`);
      const imp = stackKw(blk, 'noimp') ? 0 : stackKw(att, 'imp');
      OPS.retire(dSeat, { uid: blk.uid });
      if (stackKw(blk, 'noimp') && stackKw(att, 'imp')) log('【インパクト無効】のため、インパクトは発生しません');
      if (imp > 0) { log(`【インパクト（${imp}）】で${imp}ダメージ`); b.step = 'damage'; startDamage(dSeat, imp); return; }
    } else {
      log(`バトル：${cardName(topCard(att))} ${aBP} ＜ ${cardName(topCard(blk))} ${bBP} → ブロック側の勝ち（アタック側は退場しません）`);
      if (stackKw(blk, 'blk2') && blk.blk?.turn === S.game.turn && blk.blk.n === 1) { blk.rest = false; log(`${cardName(topCard(blk))}【2回ブロック】でアクティブになりました`); }
    }
    return endBattle();
  }
  const n = stackKw(att, 'dmg') || 1;
  log(`ブロックされなかったため、${seatName(dSeat)}に${n}ダメージ`);
  b.step = 'damage';
  startDamage(dSeat, n);
}
function endBattle() {
  const b = S.game.battle; if (!b) return;
  S.game.battle = null;
  op(b.aSeat, 'afterAttack', { uid: b.aUid });
}

// ---------- ダメージとトリガー ----------
function startDamage(seat, n) {
  S.sides[seat].dmgLeft += n;
  nextDamage(seat);
}
function nextDamage(seat) {
  const side = S.sides[seat];
  while (side.dmgLeft > 0 && !side.trig) {
    const c = side.zones.life.pop();
    if (!c) { side.dmgLeft = 0; break; }
    side.dmgLeft--;
    const d = def(c);
    side.zones.reveal.push(c);
    if (d?.trigger) {
      side.trig = { uid: c.uid };
      log(`${seatName(seat)}：ライフから${d.name}【${d.triggerName}トリガー】（残りライフ${side.zones.life.length}）`);
      return;
    }
    side.zones.reveal.pop();
    side.zones.trash.push(c);
    log(`${seatName(seat)}：ライフから${d ? d.name : 'カード'}を場外へ（残りライフ${side.zones.life.length}）`);
  }
  if (!side.trig && side.dmgLeft === 0) finishDamage(seat);
}
function finishDamage(seat) {
  const side = S.sides[seat];
  if (!side.zones.life.length) { lose(seat, 'ライフが0になりました'); return; }
  const b = S.game.battle;
  if (b && b.step === 'damage' && other(b.aSeat) === seat) endBattle();
}
/** トリガーの解決。choice: none / hand / draw / act:<uid> / raid:<uid> / sp:<uid> / colY:<uid> / colB:<uid> / colG:<handUid> / fin / manual */
function resolveTrigger(seat, choice) {
  const side = S.sides[seat];
  if (!side.trig) return;
  const loc = locate(seat, side.trig.uid);
  const c = loc?.card;
  const d = def(c);
  side.trig = null;
  const toTrash = () => { const i = side.zones.reveal.findIndex((x) => x.uid === c.uid); if (i >= 0) side.zones.trash.push(side.zones.reveal.splice(i, 1)[0]); };
  const [kind, arg] = choice.split(':');
  const opp = other(seat);
  switch (kind) {
    case 'hand': side.zones.reveal = side.zones.reveal.filter((x) => x.uid !== c.uid); side.zones.hand.push(c); log(`${seatName(seat)}：${d.name}を手札に加えました`); break;
    case 'draw': toTrash(); draw(seat, 1, 'トリガーで'); break;
    case 'act': {
      toTrash();
      const t = locate(seat, arg);
      if (t?.kind === 'stack') { t.stack.rest = false; addTmp(t.stack, { bp: 3000 }); log(`${seatName(seat)}：${cardName(topCard(t.stack))}をアクティブにし、BP+3000（このターン中）`); }
      break;
    }
    case 'raid': {
      const t = locate(seat, arg);
      side.zones.reveal = side.zones.reveal.filter((x) => x.uid !== c.uid);
      if (t?.kind === 'stack') {
        t.stack.cards.push(c); t.stack.rest = false; t.stack.tmp = null; t.stack.bpMod = 0; t.stack.kws = {};
        log(`${seatName(seat)}：トリガーで${d.name}を〈${d.kws.raid}〉にレイド（アクティブ）`);
        if (t.line === 'energy' && side.front.length < LINE_MAX) S.pick = { kind: 'raidMove', seat, uid: t.stack.uid };
      } else side.zones.hand.push(c);
      break;
    }
    case 'sp': toTrash(); log(`${seatName(seat)}：スペシャルトリガー`); op(opp, 'retire', { uid: arg }); break;
    case 'colY': toTrash(); op(opp, 'rest', { uid: arg, freeze: true }); break;
    case 'colB': toTrash(); op(opp, 'bounce', { uid: arg }); break;
    case 'colG': {
      toTrash();
      const h = locate(seat, arg);
      if (h?.kind === 'card') {
        const line = side.energy.length < LINE_MAX ? 'energy' : side.front.length < LINE_MAX ? 'front' : null;
        if (line) { takeCard(seat, arg); putCards(seat, [h.card], line, { rest: false }); log(`${seatName(seat)}：カラートリガーで${cardName(h.card)}を${ZONE_LABEL[line]}にアクティブで登場`); }
      }
      break;
    }
    case 'fin': {
      toTrash();
      const top1 = side.zones.deck.pop();
      if (top1) { side.zones.life.push(top1); log(`${seatName(seat)}：ファイナルトリガーで山札の上から1枚をライフに置きました`); }
      break;
    }
    case 'manual': toTrash(); log(`${seatName(seat)}：${d.name}のトリガーを手動で処理`); break;
    default: toTrash(); log(`${seatName(seat)}：トリガーを使いませんでした`);
  }
  nextDamage(seat);
}

// ---------- デッキ管理 ----------
function loadDecks() { try { return JSON.parse(localStorage.getItem(LS_DECKS)) || []; } catch { return []; } }
function saveDecks(decks) { localStorage.setItem(LS_DECKS, JSON.stringify(decks)); }
function deckCount(list) { return Object.values(list).reduce((a, b) => a + b, 0); }
function checkDeck(list) {
  const msgs = [];
  const n = deckCount(list);
  msgs.push({ ok: n === 50, text: `枚数 ${n} / 50` });
  const titles = new Set(Object.keys(list).filter((id) => list[id] > 0).map((id) => DB[id]?.title));
  msgs.push({ ok: titles.size <= 1, text: titles.size <= 1 ? '1作品のみ' : '複数の作品が混ざっています' });
  const over = Object.entries(list).filter(([, c]) => c > 4).map(([id]) => DB[id]?.name || id);
  msgs.push({ ok: !over.length, text: over.length ? `5枚以上：${over.join('、')}` : '同じカード番号は4枚まで' });
  for (const [k, label] of [['sp', 'スペシャル'], ['col', 'カラー'], ['fin', 'ファイナル']]) {
    const c = Object.entries(list).reduce((a, [id, cnt]) => a + (DB[id]?.trigger === k ? cnt : 0), 0);
    msgs.push({ ok: c <= 4, text: `${label}トリガー ${c} / 4` });
  }
  return msgs;
}
function deckToText(name, list) {
  const lines = [`# ${name}`];
  for (const [id, n] of Object.entries(list)) if (n > 0) lines.push(`${n} ${id} ${DB[id]?.name || ''}`);
  return lines.join('\n');
}
function textToDeck(text) {
  const list = {}; let name = '';
  const bad = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) { if (!name) name = line.slice(1).trim(); continue; }
    const m = line.match(/^(\d+)\s*[x×]?\s*(?:UA\w+\/)?([A-Z0-9]{2,4}-\d+-[A-Z0-9]+)/i);
    if (!m) { bad.push(line); continue; }
    const id = m[2].toUpperCase();
    if (!DB[id]) { bad.push(line); continue; }
    list[id] = (list[id] || 0) + Number(m[1]);
  }
  return { name, list, bad };
}
/** 色を指定して、構築ルールを守ったお試しデッキを自動で組む */
function sampleDeck(title, colors) {
  const pool = Object.values(DB).filter((d) => d.title === title && colors.includes(d.color));
  const list = {}; const trig = { sp: 0, col: 0, fin: 0 };
  const order = shuffle(pool.slice()).sort((a, b) => (a.typeCode === 'C' ? 0 : 1) - (b.typeCode === 'C' ? 0 : 1) || a.need - b.need);
  let total = 0;
  for (const pass of [4, 3, 2, 1]) {
    for (const d of order) {
      if (total >= 50) break;
      const have = list[d.id] || 0;
      if (have >= pass) continue;
      if (trig[d.trigger] !== undefined && trig[d.trigger] >= 4) continue;
      const add = Math.min(pass - have, 50 - total, trig[d.trigger] !== undefined ? 4 - trig[d.trigger] : 99);
      if (add <= 0) continue;
      list[d.id] = have + add; total += add;
      if (trig[d.trigger] !== undefined) trig[d.trigger] += add;
    }
  }
  return list;
}

// ---------- 自分のPCに保存したカード画像（ブラウザ内だけで使う） ----------
const IMG = {};
const IDB_NAME = 'uat_images';
const IDB_STORE = 'img';
const IMG_RE = /([A-Z0-9]+-\d+-[A-Z0-9]+)(_p\d+)?\.(png|jpe?g|webp)$/i;
function idbOpen() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbAll() {
  const db = await idbOpen();
  return new Promise((res) => {
    const out = {};
    const req = db.transaction(IDB_STORE).objectStore(IDB_STORE).openCursor();
    req.onsuccess = () => { const c = req.result; if (c) { out[c.key] = c.value; c.continue(); } else res(out); };
    req.onerror = () => res(out);
  });
}
async function idbPut(entries) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const st = tx.objectStore(IDB_STORE);
    for (const [k, v] of entries) st.put(v, k);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function idbClear() {
  const db = await idbOpen();
  return new Promise((res) => { const tx = db.transaction(IDB_STORE, 'readwrite'); tx.objectStore(IDB_STORE).clear(); tx.oncomplete = res; tx.onerror = res; });
}
async function loadImages() {
  try {
    const all = await idbAll();
    for (const [k, blob] of Object.entries(all)) { if (IMG[k]) URL.revokeObjectURL(IMG[k]); IMG[k] = URL.createObjectURL(blob); }
  } catch (e) { console.warn('画像を読み込めませんでした', e); }
}
/** 圧縮なし／deflate の ZIP から画像を取り出す */
async function unzipImages(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIPファイルとして読めません');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    const m = name.split('/').pop().match(IMG_RE);
    if (!m || m[2]) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    let data = buf.slice(start, start + csize);
    if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    else if (method !== 0) continue;
    const ext = m[3].toLowerCase();
    out.push([m[1].toUpperCase(), new Blob([data], { type: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg' })]);
  }
  return out;
}
async function importImages(fileList) {
  const entries = [];
  for (const f of fileList) {
    try {
      if (/\.zip$/i.test(f.name)) { entries.push(...await unzipImages(f)); continue; }
      const m = f.name.match(IMG_RE);
      if (m && !m[2]) entries.push([m[1].toUpperCase(), f]);
    } catch (e) { toast(`${f.name}：${e.message}`); }
  }
  if (!entries.length) { toast('カード番号の付いた画像が見つかりませんでした（例：UPD-1-001.png）'); return; }
  try { await idbPut(entries); } catch (e) { toast('ブラウザに保存できませんでした：' + e.message); return; }
  await loadImages();
  S.opts.useImg = true; saveOpts();
  const known = entries.filter(([k]) => DB[k]).length;
  toast(`画像を${entries.length}枚読み込みました（登録済みカード${known}種）`);
  render();
}
function saveOpts() { try { localStorage.setItem(LS_OPTS, JSON.stringify({ useImg: S.opts.useImg })); } catch { /* noop */ } }
function imgSrc(d) { return d && S.opts.useImg && IMG[d.id] ? IMG[d.id] : ''; }
function imageStats() {
  return window.UA_DATA.titles.map((t) => {
    const ids = Object.values(DB).filter((d) => d.title === t.code);
    return { name: t.name, have: ids.filter((d) => IMG[d.id]).length, total: ids.length };
  });
}

// ---------- 描画 ----------
function imgOf(d) { return d?.images?.[0] || ''; }
const TRIG_SHORT = { act: 'アクティブ', drw: 'ドロー', raid: 'レイド', col: 'カラー', get: 'ゲット', fin: 'ファイナル', sp: 'スペシャル' };
/** 画像を使わない文字のカード面（公式サイトの画像は他サイトから表示できないため） */
function textFace(d) {
  if (!d) return '<div class="tf"><div class="tn">？</div></div>';
  const col = COLOR_HEX[d.color] || '#777';
  const gen = d.gen.map((g) => `<i style="background:${COLOR_HEX[g] || '#777'}"></i>`).join('') + (d.genPlus ? '<i class="plus">+</i>' : '');
  const kw = [d.kws.raid ? 'レイド' : '', d.kws.imp ? `衝${d.kws.imp}` : '', d.kws.dmg ? `ダ${d.kws.dmg}` : '', d.kws.noimp ? '衝無' : '', d.kws.step ? 'ステ' : '', d.kws.snipe ? '狙' : '', d.kws.atk2 ? '2A' : '', d.kws.blk2 ? '2B' : ''].filter(Boolean).join(' ');
  return `<div class="tf t${d.typeCode}" style="--c:${col}">
    <div class="th"><b>${d.need}</b><span>AP${d.ap}</span></div>
    <div class="tn">${esc(d.name)}</div>
    ${kw ? `<div class="tk">${esc(kw)}</div>` : ''}
    <div class="tb">${d.typeCode === 'C' ? `<b>${d.bp}</b>` : `<small>${esc(d.type)}</small>`}<span class="tg">${gen}</span></div>
    ${d.trigger ? `<div class="tt">${TRIG_SHORT[d.trigger] || ''}</div>` : ''}
  </div>`;
}
function faceOf(d) {
  const src = imgSrc(d);
  return src ? `<img class="cimg" src="${src}" alt="${esc(d.name)}" draggable="false">` : textFace(d);
}
function cardFace(c, cls = '') {
  if (!c || c.hidden) return `<div class="card back ${cls}"></div>`;
  const d = def(c);
  return `<div class="card ${cls}" data-uid="${esc(c.uid)}" data-id="${esc(c.id)}" title="${esc(d?.name || '')}">${faceOf(d)}</div>`;
}
function stackHTML(seat, st, line) {
  const t = topCard(st);
  const d = def(t);
  const bp = stackBP(st);
  const base = d?.bp || 0;
  const badges = [];
  if (d?.typeCode === 'C') badges.push(`<b class="bp ${bp > base ? 'up' : bp < base ? 'down' : ''}">${bp}</b>`);
  const imp = stackKw(st, 'imp'); if (imp) badges.push(`<i>衝${imp}</i>`);
  const dm = stackKw(st, 'dmg'); if (dm) badges.push(`<i>ダ${dm}</i>`);
  if (stackKw(st, 'noimp')) badges.push('<i>衝無</i>');
  if (stackKw(st, 'snipe')) badges.push('<i>狙</i>');
  if (stackKw(st, 'atk2')) badges.push('<i>2A</i>');
  if (stackKw(st, 'blk2')) badges.push('<i>2B</i>');
  if (stackKw(st, 'step')) badges.push('<i>ステ</i>');
  if (st.freeze) badges.push('<i class="warn">凍</i>');
  if (st.enMod) badges.push(`<i>E${st.enMod > 0 ? '+' : ''}${st.enMod}</i>`);
  const b = S.game.battle;
  const inBattle = b && ((b.aSeat === seat && b.aUid === st.uid) || (b.aSeat !== seat && b.bUid === st.uid));
  const picking = S.pick && pickable(seat, st.uid);
  return `<div class="stack ${st.rest ? 'rest' : ''} ${inBattle ? 'battling' : ''} ${picking ? 'pickable' : ''}" data-seat="${seat}" data-stack="${esc(st.uid)}" data-line="${line}" draggable="${canEdit(seat)}">
    ${st.cards.length > 1 ? `<span class="under">${st.cards.length}</span>` : ''}
    ${t.hidden ? '<div class="card back"></div>' : cardFace(t)}
    <div class="badges">${badges.join('')}</div>
  </div>`;
}
function lineHTML(seat, line) {
  const side = S.sides[seat];
  const slots = side[line].map((st) => stackHTML(seat, st, line)).join('');
  const empty = Math.max(0, LINE_MAX - side[line].length);
  const extra = line === 'energy' ? energyText(seat) : `${side.front.length}/${LINE_MAX}`;
  return `<div class="line ${line}" data-drop="${line}" data-seat="${seat}">
    <div class="ll">${ZONE_LABEL[line]}<small>${extra}</small></div>
    <div class="slots">${slots}${'<div class="slot"></div>'.repeat(empty)}</div>
  </div>`;
}
function energyText(seat) {
  const e = energyOf(seat);
  const parts = Object.entries(e).filter(([, v]) => v).map(([k, v]) => `<span style="color:${COLOR_HEX[k]}">${COLOR_JA[k]}${v}</span>`);
  return parts.length ? parts.join(' ') : 'エナジー0';
}
function pileHTML(seat, zone, label) {
  const arr = S.sides[seat].zones[zone];
  const n = arr.length;
  const showTop = (zone === 'trash' || zone === 'remove') && n;
  const t = showTop ? arr[n - 1] : null;
  return `<div class="pile ${zone}" data-pile="${zone}" data-seat="${seat}" data-drop="${zone}">
    ${t && !t.hidden ? cardFace(t, 'mini') : n ? '<div class="card back mini"></div>' : '<div class="card empty mini"></div>'}
    <span class="pl">${label}<b>${n}</b></span>
  </div>`;
}
function apHTML(seat) {
  const side = S.sides[seat];
  const cells = [];
  for (let i = 0; i < 3; i++) {
    const a = side.ap[i];
    cells.push(`<div class="ap ${a ? (a.rest ? 'rest' : 'on') : 'off'}" data-ap="${i}" data-seat="${seat}">${a ? 'AP' : ''}</div>`);
  }
  return `<div class="aps"><div class="ll">AP<small>${activeAP(seat)}/${side.ap.length}</small></div><div class="apcells">${cells.join('')}</div></div>`;
}
function handHTML(seat, mine) {
  const side = S.sides[seat];
  const cards = side.zones.hand.map((c) => {
    if (c.hidden || (S.cpu && seat === S.cpu.seat)) return '<div class="card back"></div>';
    const d = def(c);
    const playable = mine && S.game.started && S.game.turnPlayer === seat && S.game.phase === 'main' && d && !playCheck(seat, d).length;
    const pick = S.pick && pickable(seat, c.uid);
    return `<div class="hcard ${playable ? 'playable' : ''} ${pick ? 'pickable' : ''}" data-seat="${seat}" data-hand="${esc(c.uid)}" draggable="${canEdit(seat)}">${cardFace(c)}</div>`;
  }).join('');
  return `<div class="hand ${mine ? 'mine' : 'theirs'}" data-drop="hand" data-seat="${seat}"><div class="ll">手札<small>${side.zones.hand.length}</small></div><div class="hcards">${cards}</div></div>`;
}
function sideHTML(seat, pos) {
  const side = S.sides[seat];
  const g = S.game;
  const isTurn = g.started && g.turnPlayer === seat;
  const lines = pos === 'bottom' ? lineHTML(seat, 'front') + lineHTML(seat, 'energy') : lineHTML(seat, 'energy') + lineHTML(seat, 'front');
  const piles = `<div class="piles">
    ${pileHTML(seat, 'deck', '山札')}${pileHTML(seat, 'life', 'ライフ')}
    ${pileHTML(seat, 'trash', '場外')}${pileHTML(seat, 'remove', 'リムーブ')}
    ${side.zones.reveal.length ? pileHTML(seat, 'reveal', '公開中') : ''}
  </div>`;
  const deckSel = !g.started && canEdit(seat) ? deckSelectHTML(seat) : `<span class="muted">${esc(side.deckName || '')}</span>`;
  const head = `<div class="sidehead ${isTurn ? 'turn' : ''}"><b>${esc(seatName(seat))}</b>${isTurn ? '<span class="tag">ターン中</span>' : ''}${side.lost ? '<span class="tag lose">敗北</span>' : ''}${g.winner === seat ? '<span class="tag win">勝利</span>' : ''} ${deckSel}</div>`;
  const hand = handHTML(seat, canEdit(seat) && (pos === 'bottom' || !online()));
  const body = `<div class="sidebody"><div class="field">${lines}</div><div class="sidecol">${apHTML(seat)}${piles}</div></div>`;
  return `<div class="side ${pos}">${pos === 'bottom' ? head + body + hand : hand + body + head}</div>`;
}
function deckSelectHTML(seat) {
  const decks = loadDecks();
  const side = S.sides[seat];
  return `<select data-deckselect="${seat}"><option value="">デッキを選ぶ…</option>${decks.map((d, i) => `<option value="${i}" ${side.deckName === d.name ? 'selected' : ''}>${esc(d.name)}（${deckCount(d.list)}）</option>`).join('')}</select>`;
}

// 中央のバー：フェイズ・ボタン・選択待ちの表示
function centerHTML() {
  const g = S.game;
  const parts = [];
  if (!g.started) {
    parts.push(setupHTML());
  } else {
    const tp = g.turnPlayer;
    const chips = PHASES.map((p) => `<span class="chip ${g.phase === p ? 'on' : ''}">${PHASE_LABEL[p]}</span>`).join('');
    parts.push(`<div class="phase"><b>${g.turn}</b>ターン目｜${esc(seatName(tp))}　${chips}</div>`);
    if (g.winner !== null) {
      parts.push(`<div class="prompt big">${esc(seatName(g.winner))} の勝利！ <button data-a="reset">もう一度（準備に戻る）</button></div>`);
    } else if (S.cpu && S.cpu.ask && !S.cpu.busy) {
      parts.push(window.CPU.askHTML());
    } else if (S.cpu && S.cpu.busy) {
      parts.push('<div class="prompt big"><span class="cpu-spin"></span>CPUが考えています…</div>');
    } else if (canEdit(tp) && !g.battle && !(S.cpu && tp === S.cpu.seat)) {
      const btns = [];
      if (g.phase === 'start') btns.push(`<button data-a="exdraw" ${S.sides[tp].exDraw ? 'disabled' : ''}>エクストラドロー（AP1）</button>`);
      btns.push(`<button class="primary" data-a="next">${g.phase === 'end' ? 'ターン終了 →' : `${PHASE_LABEL[PHASES[PHASES.indexOf(g.phase) + 1]]}フェイズへ →`}</button>`);
      parts.push(`<div class="btns">${btns.join('')}<span class="hint">${phaseHint(g.phase)}</span></div>`);
    }
    parts.push(battleHTML());
  }
  for (const seat of [0, 1]) parts.push(promptHTML(seat));
  if (S.pick && S.pick.kind !== 'cpuAsk') parts.push(pickHTML());
  return `<div class="center">${parts.join('')}</div>`;
}
function phaseHint(p) {
  return {
    start: 'アクティブ化・AP追加・ドローは自動で済んでいます',
    move: 'エナジーLのキャラをクリック →「フロントLへ」',
    main: '手札をクリック →「登場／使用」（AP・エナジーは自動で確認）',
    attack: 'フロントLのアクティブのキャラをクリック →「アタック」',
    end: 'アクティブ化・手札調整は自動。ターン中の効果はターン終了で切れます',
  }[p] || '';
}
function setupHTML() {
  const sides = S.sides;
  const seats = online() ? [S.mySeat] : [0, 1];
  const rows = [];
  for (const seat of seats) {
    const s = sides[seat];
    const label = esc(seatName(seat));
    if (s.stage === 'none') rows.push(`<div class="prompt">${label}：デッキを選んで <button class="primary" data-a="prepare" data-seat="${seat}" ${s.deckList ? '' : 'disabled'}>準備（シャッフル・7枚ドロー）</button></div>`);
    if (s.stage === 'ready') rows.push(`<div class="prompt">${label}：準備完了（手札${s.zones.hand.length}・ライフ${s.zones.life.length}）</div>`);
  }
  if (online()) {
    const opp = sides[other(S.mySeat)];
    rows.push(`<div class="prompt muted">${esc(seatName(other(S.mySeat)))}：${!S.connected ? '未接続' : opp.stage === 'ready' ? '準備完了' : opp.stage === 'mull' ? '引き直し検討中' : 'デッキ選択中'}</div>`);
  }
  const bothReady = sides[0].stage === 'ready' && sides[1].stage === 'ready';
  if (bothReady && (!online() || S.mode === 'host')) {
    rows.push(`<div class="prompt big">先攻を決める：<button class="primary" data-a="first" data-v="r">ランダム</button><button data-a="first" data-v="0">${esc(seatName(0))}</button><button data-a="first" data-v="1">${esc(seatName(1))}</button></div>`);
  } else if (bothReady) rows.push('<div class="prompt">ホストが先攻を決めるのを待っています…</div>');
  if (!online() && !loadDecks().length) rows.push('<div class="prompt">まずは上の「デッキ」からデッキを作ってください（色を選ぶだけのお試しデッキも作れます）</div>');
  return rows.join('');
}
function battleHTML() {
  const b = S.game.battle;
  if (!b) return '';
  const dSeat = other(b.aSeat);
  const a = locate(b.aSeat, b.aUid);
  const t = b.bUid ? locate(dSeat, b.bUid) : null;
  const aName = a ? `${cardName(topCard(a.stack))}（BP${stackBP(a.stack)}）` : '？';
  const tName = t ? `${cardName(topCard(t.stack))}（BP${stackBP(t.stack)}）` : '';
  let body = `<b>バトル</b> ${esc(seatName(b.aSeat))}の${esc(aName)}${b.snipe ? ' 【狙い撃ち】→ ' + esc(tName) : ''}`;
  if (b.step === 'atk') {
    body += canEdit(b.aSeat) ? ` <span class="hint">【アタック時】効果があれば処理してから</span><button class="primary" data-a="toblock">${b.snipe ? 'バトルへ' : 'ブロック確認へ'} →</button><button data-a="cancelatk">アタック取消</button>` : ' <span class="muted">相手が【アタック時】効果を処理中…</span>';
  } else if (b.step === 'block') {
    if (canEdit(dSeat)) {
      const cands = S.sides[dSeat].front.filter((st) => !st.rest);
      body += `<div class="choices">${esc(seatName(dSeat))}：ブロックする？ ${cands.map((st) => `<button data-a="block" data-v="${esc(st.uid)}">${esc(cardName(topCard(st)))}（BP${stackBP(st)}）</button>`).join('')}<button class="primary" data-a="block" data-v="">ブロックしない</button></div>`;
    } else body += ' <span class="muted">相手がブロックを選んでいます…</span>';
  } else if (b.step === 'resolve') {
    body += t ? ` vs ${esc(tName)}` : ' ／ ブロックなし';
    body += canEdit(dSeat) ? ` <span class="hint">【ブロック時】やBP修正を済ませてから</span><button class="primary" data-a="resolve">バトル解決 →</button>` : ' <span class="muted">相手がバトルを解決します…</span>';
  } else if (b.step === 'damage') body += ' ／ ダメージ処理中…';
  return `<div class="prompt battle">${body}</div>`;
}
function promptHTML(seat) {
  if (!canEdit(seat)) return '';
  const side = S.sides[seat];
  const label = esc(seatName(seat));
  if (side.stage === 'mull' && !S.game.started) {
    return `<div class="prompt big">${label}：初期手札7枚。引き直しますか？（1回のみ） <button data-a="mull" data-seat="${seat}" data-v="0" class="primary">このまま</button><button data-a="mull" data-seat="${seat}" data-v="1">引き直す</button></div>`;
  }
  if (side.discard) return `<div class="prompt">${label}：手札が多すぎます。手札から${side.discard}枚をクリックしてリムーブに置いてください</div>`;
  if (side.trig) return triggerHTML(seat);
  return '';
}
function triggerHTML(seat) {
  const side = S.sides[seat];
  const c = side.zones.reveal.find((x) => x.uid === side.trig.uid);
  const d = def(c);
  if (!d) return '';
  const opp = other(seat);
  const oppFront = S.sides[opp].front;
  const myField = [...side.front, ...side.energy].filter((st) => topDef(st)?.typeCode === 'C');
  const btn = (v, label, cls = '') => `<button class="${cls}" data-a="trig" data-seat="${seat}" data-v="${esc(v)}">${esc(label)}</button>`;
  const choices = [];
  switch (d.trigger) {
    case 'get': choices.push(btn('hand', '手札に加える', 'primary')); break;
    case 'drw': choices.push(btn('draw', '1枚引く', 'primary')); break;
    case 'act': for (const st of myField) choices.push(btn('act:' + st.uid, `${cardName(topCard(st))}をアクティブ・BP+3000`)); break;
    case 'raid': {
      choices.push(btn('hand', '手札に加える', 'primary'));
      if (energyOk(seat, d)) for (const st of raidTargets(seat, d)) choices.push(btn('raid:' + st.uid, `${cardName(topCard(st))}にレイド`));
      break;
    }
    case 'sp': for (const st of oppFront) choices.push(btn('sp:' + st.uid, `${cardName(topCard(st))}を退場`)); break;
    case 'col':
      if (d.color === 'Y') for (const st of oppFront) choices.push(btn('colY:' + st.uid, `${cardName(topCard(st))}をレスト（次の1回アクティブにならない）`));
      else if (d.color === 'B') for (const st of oppFront.filter((x) => stackBP(x) <= 3500)) choices.push(btn('colB:' + st.uid, `${cardName(topCard(st))}を手札に戻す`));
      else if (d.color === 'G') for (const h of side.zones.hand.filter((x) => { const hd = def(x); return hd && hd.typeCode === 'C' && hd.color === 'G' && hd.need <= 2 && hd.ap === 1; })) choices.push(btn('colG:' + h.uid, `${cardName(h)}をアクティブで登場`));
      else choices.push(btn('manual', '効果を手動で処理した', 'primary'));
      break;
    case 'fin': if (!side.zones.life.length) choices.push(btn('fin', '山札の上から1枚をライフに置く', 'primary')); break;
    default: choices.push(btn('manual', '効果を手動で処理した', 'primary'));
  }
  choices.push(btn('none', '使わない'));
  return `<div class="prompt trig"><div class="trigcard">${cardFace(c, 'mini')}</div><div><b>${esc(seatName(seat))}：${esc(d.name)}【${esc(d.triggerName)}トリガー】</b><div class="ttext">${esc(d.triggerText || 'カードのトリガー効果を確認してください')}</div><div class="choices">${choices.join('')}</div>${side.dmgLeft ? `<div class="muted">このあと残り${side.dmgLeft}ダメージ</div>` : ''}</div></div>`;
}
function pickable(seat, uid) {
  const p = S.pick; if (!p) return false;
  if (p.kind === 'snipe') return seat === other(p.seat) && S.sides[seat].front.some((st) => st.uid === uid);
  if (p.kind === 'raidMove') return false;
  if (p.kind === 'cpuAsk') return p.uids.includes(uid); // CPU対戦：効果の対象の候補
  return false;
}
function pickHTML() {
  const p = S.pick;
  if (p.kind === 'snipe') return `<div class="prompt">【狙い撃ち】：相手のフロントLのキャラをクリックして選んでください <button data-a="pickcancel">やめる</button></div>`;
  if (p.kind === 'raidMove') return `<div class="prompt">レイドしたキャラをフロントLに移動しますか？ <button class="primary" data-a="raidmove" data-v="1">移動する</button><button data-a="raidmove" data-v="0">エナジーLのまま</button></div>`;
  return '';
}
const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
function headerHTML() {
  const solo = !online();
  return `
    <button class="mob-only" data-a="mobmenu">≡ メニュー</button>
    <button class="mob-only" data-a="undo">元に戻す</button>
    <span class="hc-more">
    <button data-a="decks">デッキ</button>
    <button data-a="images">画像${Object.keys(IMG).length ? `（${S.opts.useImg ? 'ON' : 'OFF'}）` : ''}</button>
    ${solo ? `<button data-a="cpu" class="${S.cpu ? 'primary' : ''}">${window.CPU ? esc(window.CPU.label()) : 'CPU対戦'}</button>` : ''}
    ${solo ? (S.cpu ? '' : `<button data-a="host">ルームを作る</button><button data-a="joinmodal">ルームに入る</button>`) : `<span class="room">ルーム <b>${esc(S.room)}</b> ${S.connected ? '<span class="ok">接続中</span>' : '<span class="ng">待機中</span>'}</span><button data-a="room">招待リンク</button><button data-a="leave">退室</button>`}
    ${solo && !S.cpu ? `<button data-a="switch">操作側を入れ替え（今：${esc(seatName(S.ctrl))}）</button>` : ''}
    <button data-a="undo" title="Ctrl+Z">元に戻す</button>
    <button data-a="dice">サイコロ</button>
    <button data-a="reset">準備に戻る</button>
    <button data-a="help">使い方</button>
    </span>`;
}
function render() {
  $('#header-controls').innerHTML = headerHTML();
  const bottom = online() ? S.mySeat : S.ctrl;
  $('#board').innerHTML = sideHTML(other(bottom), 'top') + centerHTML() + sideHTML(bottom, 'bottom');
  renderPreview();
  renderModal();
  if (window.CPU) window.CPU.afterRender();
}
function renderLog() {
  const el = $('#log');
  el.innerHTML = S.logs.map((e) => `<div class="le ${e.kind || ''}"><span>${esc(e.t)}</span>${esc(e.text)}</div>`).join('');
  el.scrollTop = el.scrollHeight;
}
function renderPreview() {
  const el = $('#preview');
  const d = S.preview ? DB[S.preview] : null;
  if (!d) return;
  el.innerHTML = cardDetailHTML(d);
  const dd = $('#deck-detail');
  if (dd) dd.innerHTML = cardDetailHTML(d);
}
function cardDetailHTML(d) {
  const kw = Object.entries(d.kws).map(([k, v]) => ({ raid: `レイド〈${v}〉`, imp: `インパクト(${v})`, dmg: `ダメージ(${v})`, noimp: 'インパクト無効', step: 'ステップ', snipe: '狙い撃ち', atk2: '2回アタック', blk2: '2回ブロック' }[k] || k));
  return `<div class="pbig ${imgSrc(d) ? 'hasimg' : ''}">${faceOf(d)}</div>
    <div class="pinfo"><b>${esc(d.name)}</b> <small>${esc(d.no)} ${esc(d.rarity)}</small><br>
    ${esc(d.type)}／<span style="color:${COLOR_HEX[d.color] || '#888'}">${esc(COLOR_JA[d.color] || '無')}</span>
    必要エナジー${d.need}／AP${d.ap}${d.typeCode === 'C' ? `／BP${d.bp}` : ''}／発生エナジー${d.gen.map((g) => COLOR_JA[g]).join('') || '-'}${d.genPlus ? '＋条件' : ''}
    ${kw.length ? `<br>キーワード：${esc(kw.join('・'))}` : ''}
    ${d.attr ? `<br>特徴：${esc(d.attr)}` : ''}
    ${d.trigger ? `<br>トリガー：<b>${esc(d.triggerName)}</b> ${esc(d.triggerText)}` : ''}</div>
    ${d.effect ? `<div class="peff">${esc(d.effect).replace(/\n/g, '<br>')}</div>` : ''}
    ${d.kws.raid ? '<div class="muted small">※【レイド】の行から下（レイド枠内）のテキストは、レイドしている時だけ有効です。枠外のテキストは常に有効です。</div>' : ''}
    <div class="plink"><a href="https://www.unionarena-tcg.com/jp/cardlist/detail.php?card_no=${encodeURIComponent(d.no)}" target="_blank" rel="noopener">公式カードリストで画像を見る ↗</a></div>`;
}

// ---------- メニュー ----------
const menuPos = { x: 0, y: 0 };
function openMenu(x, y, title, items) {
  menuPos.x = x; menuPos.y = y;
  const m = $('#menu');
  m.innerHTML = `<div class="mt">${esc(title)}</div>` + items.map((it, i) => it === '-' ? '<hr>' : `<button data-mi="${i}" ${it.disabled ? 'disabled' : ''} class="${it.cls || ''}">${esc(it.label)}</button>`).join('');
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
  m.onclick = (e) => {
    const b = e.target.closest('[data-mi]'); if (!b) return;
    const it = items[Number(b.dataset.mi)];
    closeMenu();
    it.fn();
  };
}
function closeMenu() { $('#menu').hidden = true; }
function stackMenu(seat, stUid) {
  const loc = locate(seat, stUid);
  if (!loc) return [];
  const st = loc.stack; const d = topDef(st);
  const g = S.game;
  const items = [];
  const myTurn = g.started && g.turnPlayer === seat && !g.battle;
  if (myTurn && g.phase === 'move' && loc.line === 'energy' && d?.typeCode === 'C') items.push({ label: 'フロントLへ移動', cls: 'primary', fn: act(() => { if (moveStack(seat, stUid, 'front')) log(`${seatName(seat)}：${d.name}をフロントLへ移動`); }) });
  if (myTurn && g.phase === 'move' && loc.line === 'front' && stackKw(st, 'step')) items.push({ label: 'エナジーLへ移動（ステップ）', cls: 'primary', fn: act(() => { if (moveStack(seat, stUid, 'energy')) log(`${seatName(seat)}：${d.name}を【ステップ】でエナジーLへ`); }) });
  if (myTurn && g.phase === 'attack' && loc.line === 'front' && !st.rest && d?.typeCode === 'C') {
    items.push({ label: 'アタック', cls: 'primary', fn: act(() => declareAttack(seat, stUid)) });
    if (stackKw(st, 'snipe') && S.sides[other(seat)].front.length) items.push({ label: '【狙い撃ち】でアタック', cls: 'primary', fn: () => { S.pick = { kind: 'snipe', seat, uid: stUid }; render(); } });
  }
  if (window.CPU) items.push(...window.CPU.extraStackItems(seat, stUid));
  if (items.length) items.push('-');
  items.push({ label: st.rest ? 'アクティブにする' : 'レストにする', fn: act(() => { st.rest = !st.rest; }) });
  items.push({ label: 'BP +1000（このターン）', fn: act(() => addTmp(st, { bp: 1000 })) });
  items.push({ label: 'BP -1000（このターン）', fn: act(() => addTmp(st, { bp: -1000 })) });
  items.push({ label: 'BP +500（このターン）', fn: act(() => addTmp(st, { bp: 500 })) });
  items.push({ label: 'インパクト+1（このターン）', fn: act(() => addTmp(st, { kws: { impPlus: 1 } })) });
  items.push({ label: 'ダメージ2を得る（このターン）', fn: act(() => addTmp(st, { kws: { dmg: 2 } })) });
  items.push({ label: '狙い撃ちを得る（このターン）', fn: act(() => addTmp(st, { kws: { snipe: true } })) });
  items.push({ label: 'インパクト無効を得る（このターン）', fn: act(() => addTmp(st, { kws: { noimp: true } })) });
  items.push({ label: '永続BP修正…', fn: () => { const v = prompt('BPの修正値（例：1000, -500）。0で解除', String(st.bpMod || 0)); if (v !== null && /^-?\d+$/.test(v.trim())) act(() => { st.bpMod = Number(v); })(); } });
  if (loc.line === 'energy') items.push({ label: `発生エナジー +1（今：${st.enMod || 0}）`, fn: act(() => { st.enMod = (st.enMod || 0) + 1; }) }, { label: '発生エナジー -1', fn: act(() => { st.enMod = (st.enMod || 0) - 1; }) });
  items.push({ label: st.freeze ? '「次の1回アクティブにならない」を解除' : '次の1回アクティブにならない', fn: act(() => { st.freeze = !st.freeze; }) });
  items.push('-');
  items.push({ label: loc.line === 'front' ? 'エナジーLへ移動' : 'フロントLへ移動', fn: act(() => { if (moveStack(seat, stUid, loc.line === 'front' ? 'energy' : 'front')) log(`${seatName(seat)}：${d?.name}を移動`); }) });
  items.push({ label: '退場させる（場外へ）', fn: act(() => OPS.retire(seat, { uid: stUid })) });
  items.push({ label: '手札に戻す', fn: act(() => OPS.bounce(seat, { uid: stUid })) });
  items.push({ label: '山札の上へ', fn: act(() => { moveStack(seat, stUid, 'deckTop'); log(`${seatName(seat)}：${d?.name}を山札の上へ`); }) });
  items.push({ label: '山札の下へ', fn: act(() => { moveStack(seat, stUid, 'deckBottom'); log(`${seatName(seat)}：${d?.name}を山札の下へ`); }) });
  items.push({ label: 'リムーブへ', fn: act(() => { moveStack(seat, stUid, 'remove'); log(`${seatName(seat)}：${d?.name}をリムーブへ`); }) });
  if (st.cards.length > 1) items.push({ label: `重なっている札を見る（${st.cards.length}枚）`, fn: () => openModal({ type: 'stack', seat, uid: stUid }) });
  return items;
}
function handMenu(seat, uid) {
  const loc = locate(seat, uid);
  const d = def(loc.card);
  const items = [];
  if (d) {
    const probs = playCheck(seat, d);
    const label = d.typeCode === 'E' ? '使用する' : '登場させる';
    const apc = apCost(seat, d);
    const cost = `（AP${apc}${apc < d.ap ? `（-${d.ap - apc}）` : ''}・${COLOR_JA[d.color] || ''}${d.need}）${probs.length ? ' ⚠' : ''}`;
    if (d.typeCode === 'E') items.push({ label: `${label}${cost}`, cls: 'primary', fn: () => tryPlay(seat, uid) });
    else {
      items.push({ label: `フロントLに${label}${cost}`, cls: 'primary', fn: () => tryPlay(seat, uid, 'front') });
      items.push({ label: `エナジーLに${label}${cost}`, cls: 'primary', fn: () => tryPlay(seat, uid, 'energy') });
    }
    if (d.typeCode === 'C' && d.kws.raid) {
      for (const st of raidTargets(seat, d)) items.push(...raidItems(seat, uid, st.uid, `レイド → ${cardName(topCard(st))}`));
    }
    if (apc > 0) {
      if (d.typeCode === 'E') items.push({ label: `APを減らして${label}…`, fn: () => openMenu(menuPos.x, menuPos.y, `${d.name}：支払うAP`, apChoiceItems(seat, uid, 'normal')) });
      else for (const ln of ['front', 'energy']) items.push({ label: `APを減らして${ZONE_LABEL[ln]}に${label}…`, fn: () => openMenu(menuPos.x, menuPos.y, `${d.name}：支払うAP（${ZONE_LABEL[ln]}）`, apChoiceItems(seat, uid, ln)) });
    }
  }
  items.push('-');
  items.push({ label: 'コストを払わずエナジーLへ（効果で登場）', fn: act(() => { if (S.sides[seat].energy.length >= LINE_MAX) return toast('エナジーLに空きがありません'); takeCard(seat, uid); putCards(seat, [loc.card], 'energy', { rest: true }); log(`${seatName(seat)}：${d.name}をエナジーLに登場（効果）`); }) });
  items.push({ label: 'コストを払わずフロントLへ（効果で登場）', fn: act(() => { if (S.sides[seat].front.length >= LINE_MAX) return toast('フロントLに空きがありません'); takeCard(seat, uid); putCards(seat, [loc.card], 'front', { rest: true }); log(`${seatName(seat)}：${d.name}をフロントLに登場（効果）`); }) });
  items.push({ label: '場外に置く', fn: act(() => { takeCard(seat, uid); putCards(seat, [loc.card], 'trash'); log(`${seatName(seat)}：手札の${d.name}を場外に置きました`); }) });
  items.push({ label: 'リムーブに置く', fn: act(() => { takeCard(seat, uid); putCards(seat, [loc.card], 'remove'); log(`${seatName(seat)}：手札の${d.name}をリムーブに置きました`); }) });
  items.push({ label: '山札の上に置く', fn: act(() => { takeCard(seat, uid); putCards(seat, [loc.card], 'deckTop'); log(`${seatName(seat)}：手札を1枚山札の上に置きました`); }) });
  items.push({ label: '山札の下に置く', fn: act(() => { takeCard(seat, uid); putCards(seat, [loc.card], 'deckBottom'); log(`${seatName(seat)}：手札を1枚山札の下に置きました`); }) });
  items.push({ label: '相手に公開する／やめる', fn: act(() => { loc.card.revealed = !loc.card.revealed; log(`${seatName(seat)}：手札の${d.name}を${loc.card.revealed ? '公開' : '非公開に'}`); }) });
  return items;
}
/** レイドのメニュー項目（消費APどおり／APを減らす） */
function raidItems(seat, uid, targetUid, label) {
  const d = def(locate(seat, uid)?.card);
  if (!d) return [];
  const probs = playCheck(seat, d);
  const apc = apCost(seat, d);
  const items = [{ label: `${label}（AP${apc}）${probs.length ? ' ⚠' : ''}`, cls: 'primary', fn: () => tryPlay(seat, uid, 'raid:' + targetUid) }];
  for (let ap = apc - 1; ap >= 0; ap--) items.push({ label: `${label}（AP${ap}・コスト軽減）`, cls: 'primary', fn: () => tryPlay(seat, uid, 'raid:' + targetUid, ap) });
  return items;
}
function apChoiceItems(seat, uid, method) {
  const d = def(locate(seat, uid)?.card);
  const items = [];
  for (let ap = apCost(seat, d) - 1; ap >= 0; ap--) items.push({ label: `AP${ap}を支払う`, cls: 'primary', fn: () => tryPlay(seat, uid, method, ap) });
  return items;
}
function tryPlay(seat, uid, method = 'normal', apPay = null) {
  const loc = locate(seat, uid);
  if (!loc) return;
  const d = def(loc.card);
  const probs = playCheck(seat, d, apPay === null ? apCost(seat, d) : apPay);
  if (probs.length && !confirm(`${probs.join('\n')}\n\nそれでも${d.typeCode === 'E' ? '使用' : '登場'}しますか？（AP不足の場合は払える分だけ払います）`)) return;
  const side = S.sides[seat];
  if (['normal', 'front', 'energy'].includes(method) && d.typeCode !== 'E' && side[playLine(method)].length >= LINE_MAX) {
    openModal({ type: 'replace', seat, uid, apPay, line: playLine(method) });
    return;
  }
  act(() => playCard(seat, uid, method, apPay))();
}
function pileMenu(seat, zone) {
  const side = S.sides[seat];
  const items = [];
  if (zone === 'deck') {
    items.push({ label: '1枚引く', fn: act(() => draw(seat, 1)) });
    items.push({ label: '上からN枚を見る…', fn: () => { const n = Number(prompt('何枚見ますか？', '3')); if (n > 0) act(() => startLook(seat, n))(); } });
    items.push({ label: '上から1枚を場外に置く', fn: act(() => { const c = side.zones.deck.pop(); if (c) { side.zones.trash.push(c); log(`${seatName(seat)}：山札の上から${cardName(c)}を場外へ`); } }) });
    items.push({ label: '上から1枚をライフに置く', fn: act(() => { const c = side.zones.deck.pop(); if (c) { side.zones.life.push(c); log(`${seatName(seat)}：山札の上から1枚をライフへ`); } }) });
    items.push({ label: 'シャッフル', fn: act(() => { shuffle(side.zones.deck); log(`${seatName(seat)}：山札をシャッフル`); }) });
  }
  if (zone === 'life') {
    items.push({ label: 'ダメージを1受ける（トリガー確認あり）', cls: 'primary', fn: act(() => startDamage(seat, 1)) });
    items.push({ label: 'ライフの上から1枚を手札へ', fn: act(() => { const c = side.zones.life.pop(); if (c) { side.zones.hand.push(c); log(`${seatName(seat)}：ライフから1枚を手札へ`); } }) });
  }
  if (['trash', 'remove', 'reveal'].includes(zone)) items.push({ label: `${ZONE_LABEL[zone]}を見る（${side.zones[zone].length}枚）`, fn: () => openModal({ type: 'zone', seat, zone }) });
  return items;
}
function startLook(seat, n) {
  const side = S.sides[seat];
  for (let i = 0; i < n; i++) { const c = side.zones.deck.pop(); if (c) side.zones.look.push(c); }
  log(`${seatName(seat)}：山札の上から${side.zones.look.length}枚を見ています`);
  openModal({ type: 'look', seat });
}

// ---------- モーダル ----------
function openModal(m) { S.modal = m; renderModal(); }
function closeModal() { S.modal = null; renderModal(); }
function renderModal() {
  const root = $('#modal-root');
  const m = S.modal;
  if (!m) { root.innerHTML = ''; return; }
  let html = '';
  if (m.type === 'room') {
    const url = `${location.origin}${location.pathname}?room=${S.room}`;
    html = `<h2>ルーム ${esc(S.room)}</h2><p>この招待リンクを相手に送ってください。相手が開くと自動で入室します。</p>
      <input class="wide" readonly value="${esc(url)}" onclick="this.select()"><p><button data-a="copylink" data-v="${esc(url)}">リンクをコピー</button></p>
      <p class="muted">ページを閉じるとルームは消えます。会社や学校のネットワークでは繋がらないことがあります。</p>`;
  } else if (m.type === 'join') {
    html = `<h2>ルームに入る</h2><p>ルームコード（6文字）</p><input id="join-code" class="wide" maxlength="10" autocomplete="off"><p>あなたの名前</p><input id="join-name" class="wide" maxlength="20" value="${esc(myName())}"><p><button class="primary" data-a="join">入る</button></p>`;
  } else if (m.type === 'help') {
    html = helpHTML();
  } else if (m.type === 'look') {
    const side = S.sides[m.seat];
    html = `<h2>山札の上から見たカード（左が一番上）</h2><div class="zonegrid">${side.zones.look.slice().reverse().map((c) => `<div class="zcard">${cardFace(c)}<div class="zbtns">${['hand', 'deckTop', 'deckBottom', 'trash', 'life', 'remove'].map((to) => `<button data-a="lookto" data-uid="${esc(c.uid)}" data-v="${to}">${{ hand: '手札', deckTop: '山札上', deckBottom: '山札下', trash: '場外', life: 'ライフ', remove: 'リムーブ' }[to]}</button>`).join('')}</div></div>`).join('') || '<p class="muted">すべて移動しました</p>'}</div>
      <p><button class="primary" data-a="lookdone">残りを山札の上に戻して閉じる</button> <button data-a="lookbottom">残りを山札の下に置いて閉じる</button></p>`;
  } else if (m.type === 'zone') {
    const side = S.sides[m.seat];
    const arr = side.zones[m.zone];
    const edit = canEdit(m.seat);
    html = `<h2>${esc(seatName(m.seat))}の${ZONE_LABEL[m.zone]}（${arr.length}枚）</h2><div class="zonegrid">${arr.slice().reverse().map((c) => `<div class="zcard">${cardFace(c)}${edit ? `<div class="zbtns">${['hand', 'deckTop', 'deckBottom', 'trash', 'remove', 'energy'].filter((to) => to !== m.zone).map((to) => `<button data-a="zoneto" data-uid="${esc(c.uid)}" data-v="${to}">${{ hand: '手札', deckTop: '山札上', deckBottom: '山札下', trash: '場外', remove: 'リムーブ', energy: 'エナジーL' }[to]}</button>`).join('')}</div>` : ''}</div>`).join('')}</div>`;
  } else if (m.type === 'stack') {
    const loc = locate(m.seat, m.uid);
    if (!loc) { S.modal = null; root.innerHTML = ''; return; }
    html = `<h2>重なっている札（右が一番上）</h2><div class="zonegrid">${loc.stack.cards.map((c) => `<div class="zcard">${cardFace(c)}${canEdit(m.seat) && loc.stack.cards.length > 1 ? `<div class="zbtns"><button data-a="underto" data-uid="${esc(c.uid)}" data-v="trash">場外へ</button><button data-a="underto" data-uid="${esc(c.uid)}" data-v="hand">手札へ</button></div>` : ''}</div>`).join('')}</div>`;
  } else if (m.type === 'replace') {
    const side = S.sides[m.seat];
    const ln = m.line || 'energy';
    html = `<h2>${ZONE_LABEL[ln]}がいっぱいです</h2><p>どれをリムーブに置いて登場させますか？</p><div class="zonegrid">${side[ln].map((st) => `<div class="zcard">${cardFace(topCard(st))}<div class="zbtns"><button data-a="replace" data-v="${esc(st.uid)}">これをリムーブへ</button></div></div>`).join('')}</div>`;
  } else if (m.type === 'decks') {
    html = deckModalHTML(m);
  } else if (m.type === 'images') {
    const stats = imageStats();
    html = `<h2>カード画像（自分のPCの画像を使う）</h2>
      <p>公式サイトのカード画像は、公式サイトの設定で他のサイトから直接表示できません。自分のPCに保存した画像を読み込むと、このブラウザの中だけで画像表示になります（GitHubや対戦相手には送られません）。</p>
      <ol>
        <li>PCのChromeで <a href="https://www.unionarena-tcg.com/jp/cardlist/" target="_blank" rel="noopener">公式カードリスト</a> を開き、F12 →「Console」に <a href="tools/save-images.js" target="_blank" rel="noopener">tools/save-images.js</a> の中身を貼り付けて Enter（最後の行のタイトル名を書き換えると他の作品も保存できます）</li>
        <li>ダウンロードされた <b>ua-images-○○○.zip</b> を下の「ZIPを読み込む」で選ぶ（解凍した画像フォルダでもOK）</li>
      </ol>
      <p><button class="primary" data-a="imgzip">ZIPを読み込む</button> <button data-a="imgdir">画像フォルダを読み込む</button>
      <label class="chk"><input type="checkbox" data-a="imgtoggle" ${S.opts.useImg ? 'checked' : ''}> 画像で表示する</label></p>
      <table class="imgstat">${stats.map((t) => `<tr><td>${esc(t.name)}</td><td>${t.have} / ${t.total}</td></tr>`).join('')}</table>
      <p class="muted">画像はこのブラウザ（IndexedDB）に保存されます。別のPC・ブラウザでは読み込み直してください。保存した画像は自分で使うだけにして、公開しないでください。</p>
      <p><button data-a="imgclear">保存した画像をすべて消す</button></p>
      <input type="file" id="img-zip" accept=".zip,image/*" multiple hidden>
      <input type="file" id="img-dir" webkitdirectory multiple hidden>`;
  } else if (m.type === 'card') {
    html = DB[m.id] ? `<div class="carddetail">${cardDetailHTML(DB[m.id])}</div>` : '';
  } else if (m.type === 'dice') {
    html = `<h2>サイコロ</h2><p class="dice">${m.v}</p>`;
  }
  root.innerHTML = `<div class="overlay" data-overlay="1"><div class="modal ${m.type === 'decks' ? 'wide' : ''}"><button class="close" data-a="closemodal">×</button>${html}</div></div>`;
  if (m.type === 'decks') bindDeckModal(m);
}
function helpHTML() {
  return `<h2>使い方</h2>
  <ol>
  <li>「デッキ」でデッキを作る（作品・色・種類で絞り込み → カードをクリックで追加、右クリックで1枚減らす）。色を選ぶだけのお試しデッキも作れます。</li>
  <li>盤面の名前の横でデッキを選び「準備」→ 引き直すか決める → ライフ7枚が置かれます。</li>
  <li>先攻を決めるとゲーム開始。<b>スタートフェイズの処理（アクティブ化・AP追加・ドロー）は自動</b>です。</li>
  <li>ムーブ：エナジーLのキャラをクリック →「フロントLへ」。【ステップ】持ちはフロントLからエナジーLにも戻せます。</li>
  <li>メイン：手札をクリック →「フロントLに登場させる／エナジーLに登場させる／使用する」（ラインへドラッグしても同じ）。直前に使ったカードなどによる消費APの軽減は自動で入ります。AP・必要エナジー（色ごと）を自動で確認し、APを支払います。【レイド】は重ねる先を選べます。</li>
  <li>アタック：フロントLのアクティブのキャラ →「アタック」。相手がブロックを選び、BP比較・退場・【インパクト】・ダメージ・トリガーまで自動で進みます。</li>
  <li>エンド：場のキャラのアクティブ化と、手札9枚以上の調整（8枚までリムーブへ）を自動で行います。</li>
  </ol>
  <h3>自動にしていないこと</h3>
  <p>カードの効果（【登場時】【アタック時】【起動メイン】など）は自動では処理しません。カードのメニュー（BP修正・キーワード付与・移動・退場など）で手動で処理してください。トリガーは選択肢から選ぶだけで処理されます。</p>
  <h3>オンライン対戦</h3>
  <p>「ルームを作る」→ 招待リンクを相手に送る。相手の手札・山札・ライフの中身は送られません。相手の場への効果（スペシャルトリガーの退場など）は、相手のブラウザで自動的に反映されます。</p>
  <p>カードの右クリック・クリックでメニュー、ドラッグで移動もできます。Ctrl+Zで元に戻す（自分の盤面のみ）。</p>
  <p class="muted">非公式のファンツールです。UNION ARENA に関する権利は各権利者に帰属します。公式サイトのカード画像は他のサイトから表示できないため、カードは文字で表示しています（右のパネルから公式カードリストを開けます）。</p>`;
}

// ---------- デッキ編集 ----------
function deckModalHTML(m) {
  const decks = loadDecks();
  const titles = window.UA_DATA.titles;
  const f = m.f;
  const list = m.list;
  const pool = Object.values(DB).filter((d) => d.title === f.title
    && (!f.color || d.color === f.color) && (!f.type || d.typeCode === f.type)
    && (!f.trig || d.trigger === f.trig) && (!f.q || d.name.includes(f.q) || d.attr.includes(f.q) || d.effect.includes(f.q) || d.id.includes(f.q.toUpperCase())));
  pool.sort((a, b) => (f.sort === 'need' ? a.need - b.need || a.id.localeCompare(b.id) : a.id.localeCompare(b.id)));
  const checks = checkDeck(list);
  const entries = Object.entries(list).filter(([, n]) => n > 0).map(([id, n]) => ({ d: DB[id], n })).filter((e) => e.d)
    .sort((a, b) => a.d.need - b.d.need || a.d.id.localeCompare(b.d.id));
  const sel = (key, opts) => `<select data-f="${key}">${opts.map(([v, l]) => `<option value="${v}" ${f[key] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  return `<h2>デッキ編集</h2>
  <div class="deckbar">
    <select data-deckload="1"><option value="">保存済みデッキを開く…</option>${decks.map((d, i) => `<option value="${i}">${esc(d.name)}（${deckCount(d.list)}）</option>`).join('')}</select>
    <input id="deck-name" value="${esc(m.name)}" placeholder="デッキ名">
    <button class="primary" data-a="decksave">保存</button>
    <button data-a="decknew">新規</button>
    <button data-a="deckdel">削除</button>
    <button data-a="decktext">テキストで編集・共有</button>
    <span class="muted">お試し：</span>${['Y', 'B', 'G', 'R', 'P'].filter((c) => Object.values(DB).some((d) => d.title === f.title && d.color === c)).map((c) => `<button data-a="decksample" data-v="${c}" style="color:${COLOR_HEX[c]}">${COLOR_JA[c]}単</button>`).join('')}
  </div>
  <div class="deckwrap">
    <div class="deckpool">
      <div class="filters">
        ${sel('title', titles.map((t) => [t.code, t.name]))}
        ${sel('color', [['', '全色'], ...['Y', 'B', 'G', 'R', 'P'].map((c) => [c, COLOR_JA[c]])])}
        ${sel('type', [['', '全種類'], ['C', 'キャラ'], ['E', 'イベント'], ['F', 'フィールド']])}
        ${sel('trig', [['', 'トリガー全て'], ...Object.entries(window.UA_DATA.TRIGGER).map(([k, v]) => [k, v.name])])}
        ${sel('sort', [['id', '番号順'], ['need', 'エナジー順']])}
        <input data-f="q" value="${esc(f.q || '')}" placeholder="名前・特徴・効果・番号">
      </div>
      <div class="pool">${pool.map((d) => `<div class="pcard ${imgSrc(d) ? 'hasimg' : ''}" data-add="${d.id}" title="${esc(d.effect || d.name)}">${faceOf(d)}${list[d.id] ? `<b class="cnt">${list[d.id]}</b>` : ''}<span class="pe">${esc((d.effect || '（効果なし）').replace(/\n/g, ' '))}</span></div>`).join('') || '<p class="muted">該当するカードがありません</p>'}</div>
    </div>
    <div class="deckdetail" id="deck-detail">${S.preview && DB[S.preview] ? cardDetailHTML(DB[S.preview]) : '<p class="muted">カードにマウスを乗せると、ここに大きく表示されます</p>'}</div>
    <div class="decklist">
      <div class="checks">${checks.map((c) => `<div class="${c.ok ? 'ok' : 'ng'}">${c.ok ? '✓' : '✗'} ${esc(c.text)}</div>`).join('')}</div>
      <div class="curve">${(() => { const cs = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => entries.filter((e) => Math.min(e.d.need, 7) === n).reduce((a, e) => a + e.n, 0)); const mx = Math.max(1, ...cs); return cs.map((c, n) => `<div><i style="height:${Math.round((c / mx) * 56)}px"></i><span>${n === 7 ? '7+' : n}</span><small>${c}</small></div>`).join(''); })()}</div>
      ${entries.map((e) => `<div class="drow" data-add="${e.d.id}"><b style="color:${COLOR_HEX[e.d.color] || '#888'}">${e.d.need}</b> ${esc(e.d.name)} <small>${esc(e.d.id)}${e.d.trigger ? ' ' + esc(e.d.triggerName) : ''}</small><span class="dn"><button data-sub="${e.d.id}">−</button>${e.n}<button data-plus="${e.d.id}">＋</button></span></div>`).join('')}
    </div>
  </div>`;
}
function bindDeckModal(m) {
  const root = $('#modal-root');
  root.querySelectorAll('[data-f]').forEach((el) => {
    let composing = false;
    if (el.tagName === 'INPUT') {
      el.addEventListener('compositionstart', () => { composing = true; });
      el.addEventListener('compositionend', () => { composing = false; el.dispatchEvent(new Event('input')); });
    }
    el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', (ev) => {
      if (composing || ev.isComposing) return; // 日本語の変換中は検索しない
      if (m.f[el.dataset.f] === el.value) return;
      m.f[el.dataset.f] = el.value;
      const pos = el.tagName === 'INPUT' ? el.selectionStart : null;
      renderModal();
      if (pos !== null) { const i = $('#modal-root [data-f="q"]'); i.focus(); i.setSelectionRange(pos, pos); }
    });
  });
  root.querySelector('#deck-name').addEventListener('input', (e) => { m.name = e.target.value; });
  const pool = root.querySelector('.pool');
  const keep = (fn) => { const p = root.querySelector('.pool')?.scrollTop; const l = root.querySelector('.decklist')?.scrollTop; fn(); renderModal(); const np = root.querySelector('.pool'); if (np) np.scrollTop = p; const nl = root.querySelector('.decklist'); if (nl) nl.scrollTop = l; };
  const change = (id, delta) => {
    if (delta > 0 && (m.list[id] || 0) >= 4) return toast('同じカード番号は4枚までです');
    keep(() => { m.list[id] = Math.max(0, (m.list[id] || 0) + delta); if (!m.list[id]) delete m.list[id]; });
  };
  pool.addEventListener('click', (e) => { const c = e.target.closest('[data-add]'); if (c) change(c.dataset.add, 1); });
  pool.addEventListener('contextmenu', (e) => { const c = e.target.closest('[data-add]'); if (c) { e.preventDefault(); change(c.dataset.add, -1); } });
  pool.addEventListener('mouseover', (e) => { const c = e.target.closest('[data-add]'); if (c && S.preview !== c.dataset.add) { S.preview = c.dataset.add; renderPreview(); } });
  const dl = root.querySelector('.decklist');
  dl.addEventListener('click', (e) => {
    const s = e.target.closest('[data-sub]'); if (s) return change(s.dataset.sub, -1);
    const p = e.target.closest('[data-plus]'); if (p) return change(p.dataset.plus, 1);
  });
  dl.addEventListener('mouseover', (e) => { const c = e.target.closest('[data-add]'); if (c && S.preview !== c.dataset.add) { S.preview = c.dataset.add; renderPreview(); } });
}
function openDecks() {
  const first = window.UA_DATA.titles[0]?.code || '';
  openModal({ type: 'decks', f: { title: first, color: '', type: '', trig: '', q: '', sort: 'id' }, list: {}, name: '', idx: null });
}

// ---------- イベント ----------
function handleAction(a, el) {
  const v = el.dataset.v;
  const seat = el.dataset.seat !== undefined ? Number(el.dataset.seat) : null;
  const m = S.modal;
  switch (a) {
    case 'mobmenu': $('#top').classList.toggle('open'); return;
    case 'decks': openDecks(); break;
    case 'images': openModal({ type: 'images' }); break;
    case 'imgzip': $('#img-zip')?.click(); break;
    case 'imgdir': $('#img-dir')?.click(); break;
    case 'imgtoggle': return;
    case 'imgclear':
      if (!confirm('このブラウザに保存したカード画像をすべて消しますか？')) return;
      idbClear().then(() => { for (const k of Object.keys(IMG)) { URL.revokeObjectURL(IMG[k]); delete IMG[k]; } toast('画像を消しました'); render(); });
      break;
    case 'help': openModal({ type: 'help' }); break;
    case 'closemodal':
      if (m?.type === 'look') return;
      closeModal(); break;
    case 'host': hostRoom(); break;
    case 'joinmodal': openModal({ type: 'join' }); break;
    case 'join': {
      const name = $('#join-name')?.value.trim(); if (name) localStorage.setItem(LS_NAME, name);
      joinRoom($('#join-code')?.value); closeModal(); break;
    }
    case 'room': openModal({ type: 'room' }); break;
    case 'copylink': navigator.clipboard?.writeText(v).then(() => toast('コピーしました')); break;
    case 'leave': if (confirm('ルームから退室しますか？')) leaveRoom(false); break;
    case 'switch': S.ctrl = other(S.ctrl); S.opts.autoSwitch = false; toast('自動の入れ替えを止めました（もう一度押すたびに切り替え）'); render(); break;
    case 'undo': undo(); break;
    case 'dice': { const n = 1 + Math.floor(Math.random() * 6); log(`${seatName(online() ? S.mySeat : S.ctrl)}：サイコロ → ${n}`); openModal({ type: 'dice', v: n }); break; }
    case 'reset':
      if (!confirm('ゲームを終了して準備からやり直しますか？')) return;
      act(() => {
        for (const s of [0, 1]) if (canEdit(s)) resetSide(S.sides[s]);
        S.game = newGame(); S.pick = null; S.opts.autoSwitch = true;
        log('準備に戻りました', 'sys');
      })();
      break;
    case 'prepare': act(() => prepare(seat))(); break;
    case 'mull': act(() => finishMulligan(seat, v === '1'))(); break;
    case 'first': {
      const f = v === 'r' ? Math.floor(Math.random() * 2) : Number(v);
      act(() => startGame(f))(); break;
    }
    case 'next': act(nextPhase)(); break;
    case 'exdraw': act(() => extraDraw(S.game.turnPlayer))(); break;
    case 'toblock': if (window.CPU && window.CPU.humanAttack()) break; act(toBlockStep)(); break;
    case 'cpuans': if (window.CPU) window.CPU.answer(Number(v)); break;
    case 'cancelatk': act(() => { const b = S.game.battle; const l = locate(b.aSeat, b.aUid); if (l) { l.stack.rest = false; if (l.stack.atk) l.stack.atk.n--; } S.game.battle = null; log('アタックを取り消しました'); })(); break;
    case 'block': if (S.game.battle?.cpu) { window.CPU.humanBlock(v || null); break; } act(() => chooseBlock(other(S.game.battle.aSeat), v || null))(); break;
    case 'cpu': if (window.CPU) window.CPU.openSetup(); else toast('CPU対戦を読み込めませんでした'); break;
    case 'resolve': act(resolveBattle)(); break;
    case 'trig': act(() => resolveTrigger(seat, v))(); break;
    case 'pickcancel': S.pick = null; render(); break;
    case 'raidmove': act(() => { const p = S.pick; S.pick = null; if (v === '1' && moveStack(p.seat, p.uid, 'front')) log(`${seatName(p.seat)}：レイドしたキャラをフロントLへ移動`); })(); break;
    case 'lookto': act(() => { const s = m.seat; const c = takeCard(s, el.dataset.uid); if (c) { putCards(s, [c], v); log(`${seatName(s)}：見たカードを1枚${{ hand: '手札', deckTop: '山札の上', deckBottom: '山札の下', trash: '場外', life: 'ライフ', remove: 'リムーブ' }[v]}へ`); } })(); break;
    case 'lookdone': case 'lookbottom': act(() => { const s = m.seat; const side = S.sides[s]; const rest = side.zones.look.splice(0); if (rest.length) { putCards(s, rest, a === 'lookdone' ? 'deckTop' : 'deckBottom'); log(`${seatName(s)}：残り${rest.length}枚を山札の${a === 'lookdone' ? '上' : '下'}へ`); } S.modal = null; })(); break;
    case 'zoneto': act(() => { const s = m.seat; const c = takeCard(s, el.dataset.uid); if (c) { if (v === 'energy' && S.sides[s].energy.length >= LINE_MAX) { S.sides[s].zones[m.zone].push(c); return toast('エナジーLに空きがありません'); } putCards(s, [c], v, { rest: true }); log(`${seatName(s)}：${ZONE_LABEL[m.zone]}の${cardName(c)}を${{ hand: '手札', deckTop: '山札の上', deckBottom: '山札の下', trash: '場外', remove: 'リムーブ', energy: 'エナジーL' }[v]}へ`); } })(); break;
    case 'underto': act(() => { const s = m.seat; const c = takeCard(s, el.dataset.uid); if (c) { putCards(s, [c], v); log(`${seatName(s)}：重なっていた${cardName(c)}を${v === 'hand' ? '手札' : '場外'}へ`); } })(); break;
    case 'replace': { const { seat: s, uid, apPay } = m; S.modal = null; act(() => playCard(s, uid, 'replace:' + v, apPay ?? null))(); break; }
    // デッキ編集
    case 'decksave': {
      const name = (m.name || '').trim() || '無題のデッキ';
      const decks = loadDecks();
      const i = decks.findIndex((d) => d.name === name);
      const entry = { name, list: { ...m.list } };
      if (i >= 0) { if (!confirm(`「${name}」を上書きしますか？`)) return; decks[i] = entry; } else decks.push(entry);
      saveDecks(decks); m.name = name; toast('保存しました'); renderModal(); render(); break;
    }
    case 'decknew': m.list = {}; m.name = ''; renderModal(); break;
    case 'deckdel': {
      const decks = loadDecks(); const i = decks.findIndex((d) => d.name === m.name);
      if (i < 0) return toast('保存済みのデッキを開いてから削除してください');
      if (!confirm(`「${m.name}」を削除しますか？`)) return;
      decks.splice(i, 1); saveDecks(decks); m.list = {}; m.name = ''; renderModal(); render(); break;
    }
    case 'decktext': {
      const t = prompt('デッキのテキスト（1行に「枚数 カード番号」）。共有するときはコピー、取り込むときは貼り付けてOK', deckToText(m.name || 'デッキ', m.list).replace(/\n/g, ' / '));
      if (t === null) break;
      const r = textToDeck(t.replace(/ \/ /g, '\n'));
      if (!Object.keys(r.list).length) { toast('カードを読み取れませんでした'); break; }
      m.list = r.list; if (r.name) m.name = r.name;
      if (r.bad.length) toast(`読めなかった行：${r.bad.slice(0, 3).join('、')}`);
      renderModal(); break;
    }
    case 'decksample': m.list = sampleDeck(m.f.title, [v]); m.name = `お試し${COLOR_JA[v]}単`; renderModal(); break;
  }
}
function onBoardClick(e) {
  if (e.target.matches('[data-overlay]')) { if (S.modal?.type !== 'look') closeModal(); return; }
  const btn = e.target.closest('[data-a]');
  if (btn && btn.tagName === 'INPUT') return;
  if (btn && !btn.disabled && btn.tagName !== 'A') {
    e.preventDefault();
    if (btn.dataset.a !== 'mobmenu' && btn.closest('#header-controls')) $('#top').classList.remove('open');
    handleAction(btn.dataset.a, btn); return;
  }
  if (e.target.closest('#modal-root')) return;
  closeMenu();
  const stEl = e.target.closest('[data-stack]');
  const handEl = e.target.closest('[data-hand]');
  const pileEl = e.target.closest('[data-pile]');
  const apEl = e.target.closest('[data-ap]');
  // CPU対戦：効果の対象を選ぶ
  if (S.pick?.kind === 'cpuAsk' && (stEl || handEl) && window.CPU) {
    const uid = stEl ? stEl.dataset.stack : handEl.dataset.hand;
    if (window.CPU.answerUid(uid)) return;
  }
  // 狙い撃ちの対象選択
  if (S.pick?.kind === 'snipe' && stEl) {
    const seat = Number(stEl.dataset.seat);
    if (pickable(seat, stEl.dataset.stack)) { const p = S.pick; S.pick = null; act(() => declareAttack(p.seat, p.uid, stEl.dataset.stack))(); }
    return;
  }
  if (stEl) {
    const seat = Number(stEl.dataset.seat);
    const uid = stEl.dataset.stack;
    const loc = locate(seat, uid); if (!loc) return;
    S.preview = topCard(loc.stack).id || S.preview;
    renderPreview();
    const detail = { label: 'カードの詳細を見る', fn: () => openModal({ type: 'card', id: topCard(loc.stack).id }) };
    if (!canEdit(seat)) { if (isMobile() && !topCard(loc.stack).hidden) detail.fn(); return; }
    openMenu(e.clientX, e.clientY, cardName(topCard(loc.stack)), isMobile() ? [detail, '-', ...stackMenu(seat, uid)] : stackMenu(seat, uid));
    return;
  }
  if (handEl) {
    const seat = Number(handEl.dataset.seat);
    const uid = handEl.dataset.hand;
    const loc = locate(seat, uid); if (!loc) return;
    if (!loc.card.hidden) { S.preview = loc.card.id; renderPreview(); }
    if (!canEdit(seat)) { if (isMobile() && !loc.card.hidden) openModal({ type: 'card', id: loc.card.id }); return; }
    const side = S.sides[seat];
    if (side.discard) {
      act(() => { takeCard(seat, uid); side.zones.remove.push(loc.card); side.discard--; log(`${seatName(seat)}：手札の${cardName(loc.card)}をリムーブへ`); })();
      return;
    }
    const items = handMenu(seat, uid);
    if (isMobile()) items.unshift({ label: 'カードの詳細を見る', fn: () => openModal({ type: 'card', id: loc.card.id }) }, '-');
    openMenu(e.clientX, e.clientY, cardName(loc.card), items);
    return;
  }
  if (pileEl) {
    const seat = Number(pileEl.dataset.seat);
    const zone = pileEl.dataset.pile;
    if (!canEdit(seat)) { if (['trash', 'remove', 'reveal'].includes(zone)) openModal({ type: 'zone', seat, zone }); return; }
    const items = pileMenu(seat, zone);
    if (items.length) openMenu(e.clientX, e.clientY, `${ZONE_LABEL[zone]}（${S.sides[seat].zones[zone].length}枚）`, items);
    return;
  }
  if (apEl) {
    const seat = Number(apEl.dataset.seat);
    const i = Number(apEl.dataset.ap);
    if (!canEdit(seat)) return;
    const side = S.sides[seat];
    if (!side.ap[i]) {
      if (confirm('APカードを1枚追加しますか？')) act(() => { side.ap.push({ rest: false }); log(`${seatName(seat)}：APカードを追加`); })();
      return;
    }
    act(() => { side.ap[i].rest = !side.ap[i].rest; log(`${seatName(seat)}：AP${i + 1}を${side.ap[i].rest ? 'レスト' : 'アクティブ'}に`); })();
  }
}
// ドラッグ＆ドロップ（手動の自由移動）
let drag = null;
function onDragStart(e) {
  const st = e.target.closest('[data-stack]');
  const h = e.target.closest('[data-hand]');
  if (st && canEdit(Number(st.dataset.seat))) drag = { seat: Number(st.dataset.seat), stack: st.dataset.stack };
  else if (h && canEdit(Number(h.dataset.seat))) drag = { seat: Number(h.dataset.seat), card: h.dataset.hand };
  else { e.preventDefault(); return; }
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'ua');
}
function onDragOver(e) {
  if (!drag) return;
  const z = e.target.closest('[data-drop]');
  if (z && Number(z.dataset.seat) === drag.seat) { e.preventDefault(); z.classList.add('over'); }
}
function onDragLeave(e) { const z = e.target.closest('[data-drop]'); if (z) z.classList.remove('over'); }
function onDrop(e) {
  const z = e.target.closest('[data-drop]');
  document.querySelectorAll('.over').forEach((x) => x.classList.remove('over'));
  if (!drag || !z) return;
  e.preventDefault();
  const d = drag; drag = null;
  dropAt(d, e.target, e.clientX, e.clientY);
}
/** ドロップ先の要素に応じて移動・レイドを行う（マウスのドラッグ＆ドロップとスマホのスワイプで共通） */
function dropAt(d, el, x, y) {
  const z = el?.closest('[data-drop]');
  if (!z || Number(z.dataset.seat) !== d.seat) return;
  // 手札のカードを場のキャラに重ねてドロップ → レイド
  const stEl = el.closest('[data-stack]');
  if (d.card && stEl && Number(stEl.dataset.seat) === d.seat) {
    const target = locate(d.seat, stEl.dataset.stack);
    const hc = locate(d.seat, d.card);
    const hd = def(hc?.card);
    if (target?.kind === 'stack' && hd) {
      const items = [];
      const tName = cardName(topCard(target.stack));
      if (hd.kws.raid && hd.kws.raid === topDef(target.stack)?.name) items.push(...raidItems(d.seat, d.card, target.stack.uid, `${tName}にレイド`));
      else if (hd.typeCode === 'C') items.push({ label: `（〈${tName}〉は${hd.kws.raid ? `レイド先〈${hd.kws.raid}〉と違います` : 'レイドできません'}）`, disabled: true, fn: () => {} });
      items.push({ label: '上に重ねるだけ（手動・コストなし）', fn: act(() => { const c = takeCard(d.seat, d.card); const t = locate(d.seat, target.stack.uid); if (c && t) { t.stack.cards.push(c); log(`${seatName(d.seat)}：${cardName(c)}を${tName}に重ねました（手動）`); } }) });
      openMenu(x, y, hd.name, items);
      return;
    }
  }
  if (d.stack && stEl && stEl.dataset.stack === d.stack) return;
  const to = z.dataset.drop === 'deck' ? 'deckTop' : z.dataset.drop;
  // 自分のメインフェイズに手札のキャラ・フィールドをラインへ置いたら、ふつうの登場（APを支払う）として扱う
  if (d.card && (to === 'front' || to === 'energy')) {
    const hd = def(locate(d.seat, d.card)?.card);
    const g = S.game;
    if (hd && hd.typeCode !== 'E' && g.started && g.turnPlayer === d.seat && g.phase === 'main' && !g.battle) { tryPlay(d.seat, d.card, to); return; }
  }
  act(() => {
    if (d.stack) { const name = cardName(topCard(locate(d.seat, d.stack).stack)); if (moveStack(d.seat, d.stack, to)) log(`${seatName(d.seat)}：${name}を${ZONE_LABEL[to] || '山札の上'}へ`); }
    else {
      const side = S.sides[d.seat];
      if ((to === 'front' || to === 'energy') && side[to].length >= LINE_MAX) return toast(`${ZONE_LABEL[to]}に空きがありません`);
      const c = takeCard(d.seat, d.card); if (!c) return;
      putCards(d.seat, [c], to, { rest: true });
      log(`${seatName(d.seat)}：手札の${cardName(c)}を${ZONE_LABEL[to] || '山札の上'}へ（手動）`);
    }
  })();
}
// ---------- スマホ：カードを指でなぞって移動（スワイプでのドラッグ＆ドロップ） ----------
// 指で触ったときだけ動く（マウス操作には影響しない）。手札は横方向は手札のスクロール、上下方向に動かすと移動になる。
const touchDrag = { st: null, ghost: null, active: false, suppressClick: false };
function onPointerDown(e) {
  if (e.pointerType !== 'touch') return;
  const st = e.target.closest('[data-stack]');
  const h = e.target.closest('[data-hand]');
  const el = st || h;
  if (!el || !canEdit(Number(el.dataset.seat))) return;
  touchDrag.st = { el, x: e.clientX, y: e.clientY, id: e.pointerId, d: st ? { seat: Number(st.dataset.seat), stack: st.dataset.stack } : { seat: Number(h.dataset.seat), card: h.dataset.hand } };
}
function onPointerMove(e) {
  const t = touchDrag.st;
  if (!t || e.pointerId !== t.id) return;
  const dx = e.clientX - t.x, dy = e.clientY - t.y;
  if (t.mode === 'scroll') { e.preventDefault(); t.box.scrollLeft = t.sl - dx; return; }
  if (!touchDrag.active) {
    if (Math.hypot(dx, dy) < 12) return;
    // 手札を横になぞったときは手札のスクロール、上下になぞったときはカードの移動
    const box = t.el.closest('.hcards');
    if (box && Math.abs(dx) > Math.abs(dy) && box.scrollWidth > box.clientWidth) {
      t.mode = 'scroll'; t.box = box; t.sl = box.scrollLeft + dx; e.preventDefault(); return;
    }
    touchDrag.active = true;
    closeMenu();
    const card = t.el.querySelector('.card') || t.el;
    const r = card.getBoundingClientRect();
    const g = card.cloneNode(true);
    g.classList.add('touch-ghost');
    g.style.width = r.width + 'px'; g.style.height = r.height + 'px';
    document.body.appendChild(g);
    touchDrag.ghost = g;
    t.el.classList.add('dragging');
  }
  e.preventDefault();
  const g = touchDrag.ghost;
  g.style.left = e.clientX - g.offsetWidth / 2 + 'px';
  g.style.top = e.clientY - g.offsetHeight * 0.8 + 'px';
  document.querySelectorAll('.over').forEach((x) => x.classList.remove('over'));
  const under = document.elementFromPoint(e.clientX, e.clientY);
  const z = under?.closest('[data-drop]');
  if (z && Number(z.dataset.seat) === t.d.seat) (under.closest('[data-stack]') || z).classList.add('over');
}
function endTouchDrag(e, drop) {
  const t = touchDrag.st;
  if (!t || e.pointerId !== t.id) return;
  touchDrag.st = null;
  if (t.mode === 'scroll') { touchDrag.suppressClick = true; setTimeout(() => { touchDrag.suppressClick = false; }, 600); return; }
  if (!touchDrag.active) return;
  touchDrag.active = false;
  touchDrag.ghost?.remove(); touchDrag.ghost = null;
  t.el.classList.remove('dragging');
  document.querySelectorAll('.over').forEach((x) => x.classList.remove('over'));
  touchDrag.suppressClick = true;
  setTimeout(() => { touchDrag.suppressClick = false; }, 600);
  if (drop) dropAt(t.d, document.elementFromPoint(e.clientX, e.clientY), e.clientX, e.clientY);
}
function onHover(e) {
  const c = e.target.closest('.card[data-id]');
  if (c && S.preview !== c.dataset.id) { S.preview = c.dataset.id; renderPreview(); }
}

function init() {
  try { Object.assign(S.opts, JSON.parse(localStorage.getItem(LS_OPTS)) || {}); } catch { /* noop */ }
  if (S.opts.useImg === undefined) S.opts.useImg = true;
  loadImages().then(() => render());
  S.opts.autoSwitch = true;
  document.addEventListener('click', (e) => {
    if (e.target.closest('#menu')) return;
    if (e.target.closest('#board') || e.target.closest('#header-controls') || e.target.closest('#modal-root')) onBoardClick(e);
    else closeMenu();
  });
  document.addEventListener('contextmenu', (e) => { if (e.target.closest('#board [data-stack], #board [data-hand]')) { e.preventDefault(); onBoardClick(e); } });
  document.addEventListener('change', (e) => {
    const s = e.target.closest('[data-deckselect]');
    if (s) {
      const seat = Number(s.dataset.deckselect);
      const d = loadDecks()[Number(s.value)];
      const side = S.sides[seat];
      if (d) { side.deckList = d.list; side.deckName = d.name; } else { side.deckList = null; side.deckName = ''; }
      commit();
    }
    if (e.target.matches('[data-a="imgtoggle"]')) { S.opts.useImg = e.target.checked; saveOpts(); render(); return; }
    if (e.target.id === 'img-zip' || e.target.id === 'img-dir') { const files = [...e.target.files]; e.target.value = ''; importImages(files); return; }
    const l = e.target.closest('[data-deckload]');
    if (l && S.modal?.type === 'decks') {
      const d = loadDecks()[Number(l.value)];
      if (d) { S.modal.list = { ...d.list }; S.modal.name = d.name; const t = DB[Object.keys(d.list)[0]]?.title; if (t) S.modal.f.title = t; renderModal(); }
    }
  });
  const board = $('#board');
  board.addEventListener('dragstart', onDragStart);
  board.addEventListener('dragover', onDragOver);
  board.addEventListener('dragleave', onDragLeave);
  board.addEventListener('drop', onDrop);
  board.addEventListener('dragend', () => { drag = null; });
  board.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove, { passive: false });
  document.addEventListener('pointerup', (e) => endTouchDrag(e, true));
  document.addEventListener('pointercancel', (e) => endTouchDrag(e, false));
  // スワイプで移動した直後のタップ扱い（メニューが開く）を止める
  document.addEventListener('pointerdown', () => { touchDrag.suppressClick = false; }, true);
  document.addEventListener('click', (e) => {
    if (!touchDrag.suppressClick) return;
    touchDrag.suppressClick = false;
    if (e.target.closest('#menu, #modal-root, #top')) return; // メニュー等の操作は止めない
    e.stopPropagation(); e.preventDefault();
  }, true);
  document.addEventListener('mouseover', onHover);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); undo(); }
    if (e.key === 'Escape') { closeMenu(); if (S.modal && S.modal.type !== 'look') closeModal(); }
  });
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const i = $('#chat-input'); const text = i.value.trim(); if (!text) return;
    addLog({ t: now(), text: `${online() ? myName() : 'メモ'}: ${text}`, kind: 'chat' });
    if (online()) send({ t: 'chat', from: myName(), text });
    i.value = '';
  });
  const room = new URLSearchParams(location.search).get('room');
  addLog({ t: now(), text: 'UA 対戦テーブルへようこそ。「使い方」から操作を確認できます', kind: 'sys' });
  if (room) {
    const name = prompt('ルームに入ります。あなたの名前は？', myName());
    if (name) localStorage.setItem(LS_NAME, name.trim());
    joinRoom(room);
  }
  render();
}
init();
