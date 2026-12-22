'use strict';
/* UA CPU対戦（ユニオンアリーナ 非公式）
 * ルール処理・カード効果・CPUの思考は cpu/ua.wasm（研究用シミュレーター sim.cpp を WebAssembly にしたもの）が
 * Web Worker（cpu/cpu-worker.js）の中で行う。このファイルは画面の表示と操作だけ。
 * 人間が選ぶのは「引き直し・移動・メインフェイズの行動・アタック・ブロック」。効果の対象などはおまかせ（CPUと同じルール）。
 * いまはウマ娘 プリティーダービー（UPD）のカードだけに対応。
 */
(() => {
  const $ = (q, el = document) => el.querySelector(q);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const COLOR_HEX = { R: '#d9534f', B: '#3b7dd8', Y: '#d9a91e', P: '#8a4fbf', G: '#3a9a5b' };
  const TRIG_SHORT = { act: 'アクティブ', drw: 'ドロー', raid: 'レイド', col: 'カラー', get: 'ゲット', fin: 'ファイナル', sp: 'スペシャル' };
  const DB = window.UA_DATA.cards;
  // エンジンのカード番号 n は cards/upd.js の並び順（1〜113）
  const UPD = Object.values(DB).filter((d) => d.title === 'UPD');
  const NUM = {};
  UPD.forEach((d, i) => { NUM[d.id] = i + 1; });
  const def = (n) => UPD[n - 1];
  const LV = [
    { v: 0, name: 'やさしい', desc: '先読みなし' },
    { v: 1, name: 'ふつう', desc: '1手先読み' },
    { v: 2, name: 'つよい', desc: 'メインフェイズを試し打ちで選ぶ' },
    { v: 3, name: '最強', desc: 'メインフェイズとブロックを試し打ちで選ぶ（研究用シミュレーターの DEPTH=3）' },
  ];
  const LS_DECKS = 'uat_decks_v1'; // 対戦テーブルで保存したデッキ
  const LS_CPU = 'uat_cpu_v1';
  const PEND = { MULL: 1, MOVE: 2, MAIN: 3, ATK: 4, BLK: 5, OVER: 9 };

  let cfg = { me: 'p:0', cpu: 'p:1', seat: 'random', lv: 3, think: false, img: true };
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(LS_CPU)) || {}); } catch { /* 初回 */ }
  const saveCfg = () => { try { localStorage.setItem(LS_CPU, JSON.stringify(cfg)); } catch { /* 保存できなくても続ける */ } };

  let worker = null, ready = false, busy = false;
  let G = null;          // エンジンの状態（JSON）
  let game = null;       // 今の対戦の設定 { human, me, cpu, lv }
  let logs = [];         // { text, cls }
  let hl = null;         // 候補にマウスを乗せたときに光らせるカード

  // ---------- デッキ ----------
  function savedDecks() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(LS_DECKS)) || []; } catch { list = []; }
    const out = [];
    list.forEach((d, i) => {
      const cards = [];
      let ok = true;
      for (const [id, c] of Object.entries(d.list || {})) {
        if (!c) continue;
        if (!NUM[id]) { ok = false; break; }
        for (let k = 0; k < c; k++) cards.push(NUM[id]);
      }
      if (ok && cards.length === 50) out.push({ key: 's:' + i, name: d.name || `デッキ${i + 1}`, cards, w: null });
    });
    return out;
  }
  function allDecks() {
    const pre = (window.UA_CPU_DECKS || []).map((d, i) => ({ key: 'p:' + i, name: d.name, cards: d.cards, w: d.w, preset: true }));
    return [...savedDecks(), ...pre];
  }
  const deckOf = (key) => allDecks().find((d) => d.key === key) || allDecks()[0];

  // ---------- 画像（対戦テーブルで読み込んだものを、このブラウザの IndexedDB から使う） ----------
  const IMG = {};
  function loadImages() {
    return new Promise((res) => {
      let r;
      try { r = indexedDB.open('uat_images', 1); } catch { res(); return; }
      r.onupgradeneeded = () => r.result.createObjectStore('img');
      r.onerror = () => res();
      r.onsuccess = () => {
        try {
          const req = r.result.transaction('img').objectStore('img').openCursor();
          req.onsuccess = () => { const c = req.result; if (c) { IMG[c.key] = URL.createObjectURL(c.value); c.continue(); } else res(); };
          req.onerror = () => res();
        } catch { res(); }
      };
    });
  }
  const imgSrc = (d) => (d && cfg.img && IMG[d.id]) || '';

  // ---------- カードの見た目（対戦テーブルと同じ） ----------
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
  const cardHTML = (n, cls = '') => `<div class="card ${cls}" data-n="${n}">${faceOf(def(n))}</div>`;
  const backHTML = (cls = '') => `<div class="card back ${cls}"></div>`;

  function previewHTML(n) {
    const d = def(n);
    if (!d) return '';
    const info = [d.type, d.typeCode === 'C' ? `BP${d.bp}` : '', `必要エナジー${d.need}`, `AP${d.ap}`, d.attr ? `特徴：${d.attr}` : ''].filter(Boolean).join(' ／ ');
    return `<div class="pbig ${imgSrc(d) ? 'hasimg' : ''}">${faceOf(d)}</div>
      <div class="pinfo"><b>${esc(d.name)}</b> <span class="muted">${esc(d.no)}</span><br>${esc(info)}</div>
      ${d.effect ? `<div class="peff">${esc(d.effect).replace(/\n/g, '<br>')}</div>` : ''}
      ${d.trigger ? `<div class="peff"><b>トリガー：${esc(d.triggerName)}</b> ${esc(d.triggerText)}</div>` : ''}`;
  }

  // ---------- ログ ----------
  const seatName = (o) => (game && o === game.human ? 'あなた' : 'CPU');
  function addLog(chunk) {
    for (let line of chunk.split('\n')) {
      if (!line.trim()) continue;
      let cls = '';
      if (/^\s*\[MC/.test(line)) cls = 'think';
      else if (/^\s*\[(先攻|後攻)\]/.test(line) || /^\s*手札:/.test(line)) continue; // 盤面のまとめと自分の手札は画面で見えるので省く
      else if (/^---/.test(line)) cls = 'turn';
      if (cls === 'think') line = line.replace(/(?<![\d=])(\d{3})(?!\d)/g, (m, n) => (def(Number(n)) ? def(Number(n)).name : m)); // 見込みの行はカード番号を名前に
      else {
        // カード番号（3けた）：後ろに名前が続いていれば番号だけ取り、続いていなければ名前に置き換える
        line = line.replace(/(?<!\d)(\d{3})(?=[^\x00-\x7F])/g, (m, n, at, str) => {
          const d = def(Number(n));
          if (!d) return m;
          return str.startsWith(d.name, at + 3) ? '' : d.name;
        });
      }
      if (game) {
        line = line.replace(/^--- (先攻|後攻)/, (m, s) => `--- ${seatName(s === '先攻' ? 0 : 1)}（${s}）`)
          .replace(/^(先攻|後攻) マリガン/, (m, s) => `${seatName(s === '先攻' ? 0 : 1)}：手札を引き直し`);
      }
      logs.push({ text: line.trim(), cls });
    }
    if (logs.length > 1500) logs = logs.slice(-1200);
  }
  function renderLog() {
    const el = $('#log');
    el.innerHTML = logs.filter((l) => cfg.think || l.cls !== 'think')
      .map((l) => `<div class="le ${l.cls}">${esc(l.text)}</div>`).join('');
    el.scrollTop = el.scrollHeight;
  }

  // ---------- 設定画面 ----------
  function renderSetup() {
    game = null; G = null;
    const decks = allDecks();
    const opt = (sel) => decks.map((d) => `<option value="${d.key}" ${d.key === sel ? 'selected' : ''}>${esc(d.name)}${d.preset ? '' : '（保存したデッキ）'}</option>`).join('');
    $('#board').innerHTML = `<div class="setup">
      <h2>CPUと対戦する</h2>
      <div class="frow"><label>あなたのデッキ</label><select id="s-me">${opt(cfg.me)}</select></div>
      <div class="frow"><label>CPUのデッキ</label><select id="s-cpu">${opt(cfg.cpu)}</select></div>
      <div class="frow"><label>先攻・後攻</label><select id="s-seat">
        <option value="random" ${cfg.seat === 'random' ? 'selected' : ''}>ランダム</option>
        <option value="first" ${cfg.seat === 'first' ? 'selected' : ''}>あなたが先攻</option>
        <option value="second" ${cfg.seat === 'second' ? 'selected' : ''}>あなたが後攻</option></select></div>
      <div class="frow"><label>CPUの強さ</label><select id="s-lv">${LV.map((l) => `<option value="${l.v}" ${l.v === cfg.lv ? 'selected' : ''}>${l.name}（${esc(l.desc)}）</option>`).join('')}</select></div>
      <div class="frow"><label></label><label class="chk"><input type="checkbox" id="s-img" ${cfg.img ? 'checked' : ''}> カード画像で表示する（対戦テーブルで読み込んだ画像：${Object.keys(IMG).length}枚）</label></div>
      <p><button class="primary big" id="s-start" ${ready ? '' : 'disabled'}>${ready ? '対戦開始' : '準備中…'}</button></p>
      <div class="notes">
        <p><b>できること</b>：手札の引き直し・移動・メインフェイズの行動（登場・レイド・起動・イベント・エクストラドロー）・アタック・ブロックを選べます。</p>
        <p><b>おまかせになるところ</b>：カード効果の対象や、引いたカードから選ぶものなどは、CPUと同じルールで自動で決まります。メインフェイズで選べる行動も、CPUが使える行動に限られます（例：入れ替え登場は一番弱いキャラとの入れ替えだけ）。</p>
        <p><b>対応カード</b>：ウマ娘 プリティーダービー（UPD）だけです。対戦テーブルで保存した UPD の50枚デッキも選べます。</p>
        <p class="muted">CPUの思考は研究用の対戦シミュレーターと同じです（「最強」はメインフェイズとブロックを96回ずつ試し打ちして選びます）。思考はこのブラウザの中だけで行い、サーバーには何も送りません。</p>
      </div>
    </div>`;
    $('#preview').innerHTML = '<p class="muted">カードにマウスを乗せる／タップすると、ここに詳細が出ます</p>';
    $('#choices').innerHTML = '';
    $('#s-start').onclick = () => {
      cfg.me = $('#s-me').value; cfg.cpu = $('#s-cpu').value; cfg.seat = $('#s-seat').value; cfg.lv = Number($('#s-lv').value); cfg.img = $('#s-img').checked;
      saveCfg();
      startGame();
    };
  }

  function startGame(same) {
    if (!same) {
      const human = cfg.seat === 'first' ? 0 : cfg.seat === 'second' ? 1 : (Math.random() < 0.5 ? 0 : 1);
      game = { human, me: deckOf(cfg.me), cpu: deckOf(cfg.cpu), lv: cfg.lv };
    }
    const decks = [];
    decks[game.human] = { cards: game.me.cards, w: game.me.w };
    decks[1 - game.human] = { cards: game.cpu.cards, w: game.cpu.w };
    logs = [{ text: `あなた：${game.me.name}（${game.human ? '後攻' : '先攻'}） ／ CPU：${game.cpu.name}（${LV[game.lv].name}）`, cls: 'turn' }];
    G = null;
    send({ type: 'new', decks, human: game.human, lv: game.lv, seed: Math.floor(Math.random() * 2 ** 31) + 1 });
  }

  // ---------- 対戦画面 ----------
  function unitHTML(o, u, cls) {
    const d = def(u.c);
    let bp = '';
    if (d && d.typeCode === 'C') bp = `<b class="${u.bp > d.bp ? 'up' : u.bp < d.bp ? 'down' : ''}">${u.bp}</b>`;
    return `<div class="stack ${u.act ? '' : 'rest'} ${cls}" data-o="${o}" data-i="${u.i}">
      ${cardHTML(u.c)}
      <div class="badges">${bp}${u.under ? '<i>レイド</i>' : ''}${u.stun ? '<i class="warn">行動不可</i>' : ''}</div>
    </div>`;
  }
  function lineHTML(o, p, line, label) {
    const units = p.f.filter((u) => u.line === line);
    const cells = units.map((u) => unitHTML(o, u, unitClass(o, u.i))).join('');
    const empty = Array.from({ length: Math.max(0, 4 - units.length) }, () => '<div class="slot"></div>').join('');
    return `<div class="line ${line === 0 ? 'front' : 'energy'}"><div class="ll">${label}<small>${units.length}/4</small></div><div class="slots">${cells}${empty}</div></div>`;
  }
  function unitClass(o, i) {
    let c = '';
    if (G.pend === PEND.BLK && o !== game.human && i === G.atk) c += ' battling';
    if (hl && hl.f === i && o === hl.o) c += ' pickable';
    return c;
  }
  function sideHTML(o) {
    const p = G.p[o];
    const me = o === game.human;
    const turn = G.cur === o && G.pend !== PEND.OVER && G.pend !== PEND.MULL;
    const trash = p.trash.length ? `<span class="pile-t" data-trash="${o}">場外 <b>${p.trash.length}</b></span>` : '<span>場外 <b>0</b></span>';
    const head = `<div class="sidehead ${turn ? 'turn' : ''}">
      <b>${me ? 'あなた' : `CPU（${LV[game.lv].name}）`}</b><span class="tag">${o ? '後攻' : '先攻'}</span>${turn ? '<span class="tag">手番</span>' : ''}
      <span class="stats"><span class="life">ライフ <b>${p.life}</b></span><span>手札 <b>${p.nh}</b></span><span>山札 <b>${p.deck}</b></span>${trash}
      <span>AP <b>${p.ap}</b>/${p.apm}</span><span>エナジー <b>${p.en}</b></span></span></div>`;
    const front = lineHTML(o, p, 0, 'フロントL');
    const energy = lineHTML(o, p, 1, 'エナジーL');
    let hand;
    if (me) {
      hand = `<div class="handrow">${p.hand.map((n, i) => `<div class="hcard ${hl && hl.h === i ? 'pick' : ''}" data-h="${i}">${cardHTML(n)}</div>`).join('') || '<span class="muted">手札なし</span>'}</div>`;
    } else {
      hand = `<div class="handrow cpuhand">${Array.from({ length: p.nh }, () => backHTML('mini')).join('')}</div>`;
    }
    const life = `<div class="lifebar">${Array.from({ length: p.life }, () => '<i></i>').join('')}</div>`;
    return `<section class="side ${me ? 'me' : 'opp'} ${turn ? 'active' : ''}">${head}${life}${me ? front + energy + hand : hand + energy + front}</section>`;
  }
  function renderGame() {
    if (!G) { $('#board').innerHTML = '<p class="muted">準備中…</p>'; return; }
    const cpu = 1 - game.human;
    let banner = '';
    if (G.pend === PEND.OVER) {
      const res = G.win < 0 ? '引き分け（60ターン経過）' : G.win === game.human ? 'あなたの勝ち！' : 'CPUの勝ち';
      banner = `<div class="banner ${G.win === game.human ? 'win' : 'lose'}"><b>${res}</b> <span class="muted">通算${G.t + 1}ターン</span>
        <button class="primary" data-a="again">同じデッキでもう一度</button> <button data-a="setup">設定に戻る</button></div>`;
    }
    $('#board').innerHTML = `${sideHTML(cpu)}${banner}${sideHTML(game.human)}`;
    renderChoices();
  }
  function choiceTitle() {
    const me = G.p[game.human];
    switch (G.pend) {
      case PEND.MULL: return '最初の手札です。引き直しますか？';
      case PEND.MOVE: return '移動フェイズ：キャラを移動しますか？';
      case PEND.MAIN: return `メインフェイズ：行動を選んでください（AP残り${me.ap}・エナジー${me.en}）`;
      case PEND.ATK: return 'アタックフェイズ：アタックするキャラを選んでください';
      case PEND.BLK: {
        const u = G.p[1 - game.human].f.find((x) => x.i === G.atk);
        return u ? `CPUの「${def(u.c).name}」（BP${u.bp}）がアタックしてきました。ブロックしますか？` : 'ブロックしますか？';
      }
      default: return '';
    }
  }
  // 同じ文字の候補が並ぶとき（同じ名前のキャラが2体など）、場所を書き足して区別できるようにする
  function placeHint(c) {
    if (c.f == null || c.f < 0) return '';
    if (G.cand.filter((x) => x.label === c.label).length < 2) return '';
    const side = G.p[G.pend === PEND.BLK ? game.human : G.cur];
    const u = side.f.find((x) => x.i === c.f);
    if (!u) return '';
    const pos = side.f.filter((x) => x.line === u.line).findIndex((x) => x.i === c.f) + 1;
    return `［${u.line === 0 ? 'フロントL' : 'エナジーL'}の左から${pos}番目］`;
  }
  function renderChoices() {
    const el = $('#choices');
    if (busy) { el.innerHTML = '<div class="thinking"><span class="spin"></span>CPUが考えています…</div>'; return; }
    if (!G || !G.cand.length) {
      el.innerHTML = '';
      return;
    }
    // 「終える／しない」（0番）は一番下に
    const order = G.pend === PEND.MULL ? G.cand.map((c, i) => i) : [...G.cand.map((c, i) => i).slice(1), 0];
    el.innerHTML = `<div class="ctitle">${esc(choiceTitle())}</div><div class="clist">${order.map((i) => {
      const c = G.cand[i];
      const sub = (G.pend !== PEND.MULL && i === 0) ? 'end' : '';
      return `<button class="cbtn ${sub}" data-c="${i}">${esc(c.label)}${esc(placeHint(c))}</button>`;
    }).join('')}</div>
    <label class="chk small"><input type="checkbox" id="c-think" ${cfg.think ? 'checked' : ''}> ログにCPUの考え（試し打ちの見込み）を出す <span class="muted">※CPUの手札が分かります</span></label>`;
  }

  // ---------- ワーカーとのやりとり ----------
  function send(m) {
    busy = true;
    renderChoices();
    worker.postMessage(m);
  }
  function onWorker(e) {
    const m = e.data;
    if (m.type === 'ready') {
      ready = true;
      $('#cpu-status').textContent = '';
      if (!game) renderSetup();
      return;
    }
    if (m.type === 'error') {
      busy = false;
      $('#cpu-status').textContent = 'エラー：' + m.message;
      $('#cpu-status').className = 'ng';
      renderChoices();
      return;
    }
    if (m.type === 'state') {
      busy = false;
      G = m.state;
      hl = null;
      if (m.log) addLog(m.log);
      if (G.pend === PEND.OVER) logs.push({ text: G.win < 0 ? '引き分け' : G.win === game.human ? 'あなたの勝ち' : 'CPUの勝ち', cls: 'turn' });
      renderGame();
      renderLog();
    }
  }

  // ---------- 操作 ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-c]');
    if (b && !busy && G) { hl = null; send({ type: 'choose', i: Number(b.dataset.c) }); return; }
    const a = e.target.closest('[data-a]');
    if (a) {
      if (a.dataset.a === 'again') startGame(true);
      if (a.dataset.a === 'setup') renderSetup();
      return;
    }
    const t = e.target.closest('[data-trash]');
    if (t && G) {
      const o = Number(t.dataset.trash);
      $('#preview').innerHTML = `<div class="pinfo"><b>${seatName(o)}の場外（${G.p[o].trash.length}枚）</b></div><div class="trashlist">${G.p[o].trash.map((n) => cardHTML(n, 'mini')).join('')}</div>`;
      return;
    }
    const c = e.target.closest('[data-n]');
    if (c) $('#preview').innerHTML = previewHTML(Number(c.dataset.n));
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'c-think') { cfg.think = e.target.checked; saveCfg(); renderLog(); }
  });
  document.addEventListener('mouseover', (e) => {
    const c = e.target.closest('[data-n]');
    if (c && !c.closest('.trashlist')) $('#preview').innerHTML = previewHTML(Number(c.dataset.n));
    const b = e.target.closest('[data-c]');
    const next = b && G ? (() => {
      const k = G.cand[Number(b.dataset.c)] || {};
      // 光らせる場所：メイン・アタックは自分の手札/場、ブロックは自分の場
      return { h: k.h ?? -1, f: k.f ?? -1, o: game.human };
    })() : null;
    if (JSON.stringify(next) !== JSON.stringify(hl)) {
      hl = next;
      if (G && game) { const sc = $('#board').scrollTop; renderBoardOnly(); $('#board').scrollTop = sc; }
    }
  });
  function renderBoardOnly() {
    const cpu = 1 - game.human;
    const banner = $('#board .banner') ? $('#board .banner').outerHTML : '';
    $('#board').innerHTML = `${sideHTML(cpu)}${banner}${sideHTML(game.human)}`;
  }

  // ---------- 開始 ----------
  async function init() {
    if (UPD.length !== 113) {
      $('#cpu-status').textContent = 'カードデータの読み込みに失敗しました';
      return;
    }
    await loadImages();
    renderSetup();
    try {
      worker = new Worker('cpu/cpu-worker.js');
      worker.onmessage = onWorker;
      worker.onerror = (e) => { $('#cpu-status').textContent = 'エンジンを起動できません：' + (e.message || ''); $('#cpu-status').className = 'ng'; };
      worker.postMessage({ type: 'init' });
    } catch (err) {
      $('#cpu-status').textContent = 'このブラウザでは動きません（Web Worker が使えません）';
    }
  }
  init();
})();
