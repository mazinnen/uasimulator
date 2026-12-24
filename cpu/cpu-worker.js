'use strict';
/* CPU対戦のエンジン（Web Worker）
 * ua.wasm は研究用の対戦シミュレーター（sim.cpp）を WebAssembly にしたもの。ルール処理・カード効果・CPUの思考はすべてこの中。
 * 画面（cpu.js）とはメッセージでやりとりする：
 *   → {type:'init'}                                       … ua.wasm と cards.tsv を読み込む
 *   → {type:'new', decks:[{cards,w},{cards,w}], human, lv, seed} … 新しい対戦（human: 人間の席 0先攻 1後攻）
 *   → {type:'choose', i}                                  … 候補の i 番目を選ぶ
 *   ← {type:'state', state, log}                          … 人間の判断待ち（または終了）の状態と、その間のログ
 * 対戦テーブル（index.html）の CPU対戦用（cpu/table-cpu.js が使う）：
 *   → {type:'tturn', id, decks, data, seed, lv}   … テーブルの盤面（整数の並び）を読み込み、CPUの1ターンを進める
 *   → {type:'tchoose', id, i}                     … CPUのアタックに対する人間のブロック（候補の i 番目）
 *   → {type:'tblock', id, decks, data, seed, b, lv} … 人間のアタックを CPU がブロックするか決める
 *   → {type:'top', id, decks, data, seed, k, a, b, c, d, lv} … 人間の手番の操作（登場・起動・移動・アタック・フェイズの終わり）をエンジンで処理する
 *   → {type:'tanswer', id, v}                     … エンジンからの質問（効果の対象など）への答え
 *   ← {type:'table', id, full, log, blk}           … 盤面すべて（JSON。質問中なら ask も）・ログ・ブロックの答え
 */
let X = null;
const enc = new TextEncoder();
const dec = new TextDecoder();
const mem = () => new Uint8Array(X.memory.buffer);
function put(s) { const b = enc.encode(s + '\0'); mem().set(b, X.ua_inbuf()); }
function get(p) { const m = mem(); let e = p; while (m[e]) e++; return dec.decode(m.subarray(p, e)); }
function putInts(a) {
  const v = new Int32Array(X.memory.buffer, X.ua_inbuf(), a.length);
  v.set(a);
  return a.length;
}
function setDecks(decks) {
  decks.forEach((d, o) => {
    put(d.cards.join(' '));
    const w = d.w && d.w.length === 9 ? d.w : [-1, 0, 0, 0, 0, 0, 0, 0, 0];
    X.ua_set_deck(o, ...w);
  });
}
function replyTable(id, blk) {
  const log = get(X.ua_log());
  X.ua_log_clear();
  postMessage({ type: 'table', id, full: JSON.parse(get(X.ua_full())), log, blk });
}
function reply() {
  const log = get(X.ua_log());
  X.ua_log_clear();
  postMessage({ type: 'state', state: JSON.parse(get(X.ua_state())), log });
}
onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      const [bin, tsv] = await Promise.all([
        fetch('ua.wasm').then((r) => { if (!r.ok) throw new Error('ua.wasm を読み込めません'); return r.arrayBuffer(); }),
        fetch('cards.tsv').then((r) => { if (!r.ok) throw new Error('cards.tsv を読み込めません'); return r.text(); }),
      ]);
      const { instance } = await WebAssembly.instantiate(bin, {});
      X = instance.exports;
      X.__wasm_call_ctors();
      put(tsv);
      const n = X.ua_load_cards();
      postMessage({ type: 'ready', cards: n });
    } else if (m.type === 'new') {
      setDecks(m.decks);
      X.ua_log_clear();
      X.ua_new(m.seed, m.human, m.lv, 0);
      reply();
    } else if (m.type === 'tturn' || m.type === 'tblock') {
      setDecks(m.decks);
      const n = putInts(m.data);
      X.ua_import(n, m.seed);
      X.ua_log_clear();
      let blk = null;
      if (m.type === 'tturn') X.ua_cpu_turn(m.lv);
      else blk = X.ua_cpu_block(m.b, m.lv);
      replyTable(m.id, blk);
    } else if (m.type === 'top') {
      setDecks(m.decks);
      const n = putInts(m.data);
      X.ua_import(n, m.seed);
      X.ua_log_clear();
      X.ua_op(m.k, m.a | 0, m.b | 0, m.c | 0, m.d | 0, m.lv);
      replyTable(m.id, null);
    } else if (m.type === 'tanswer') {
      if (!X.ua_answer(m.v)) throw new Error('いまは選ぶ場面ではありません');
      replyTable(m.id, null);
    } else if (m.type === 'tchoose') {
      if (!X.ua_choose(m.i)) throw new Error('その操作は選べません');
      replyTable(m.id, null);
    } else if (m.type === 'choose') {
      if (!X.ua_choose(m.i)) throw new Error('その操作は選べません');
      reply();
    }
  } catch (err) {
    postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
  }
};
