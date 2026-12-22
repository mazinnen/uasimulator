'use strict';
/* CPU対戦のエンジン（Web Worker）
 * ua.wasm は研究用の対戦シミュレーター（sim.cpp）を WebAssembly にしたもの。ルール処理・カード効果・CPUの思考はすべてこの中。
 * 画面（cpu.js）とはメッセージでやりとりする：
 *   → {type:'init'}                                       … ua.wasm と cards.tsv を読み込む
 *   → {type:'new', decks:[{cards,w},{cards,w}], human, lv, seed} … 新しい対戦（human: 人間の席 0先攻 1後攻）
 *   → {type:'choose', i}                                  … 候補の i 番目を選ぶ
 *   ← {type:'state', state, log}                          … 人間の判断待ち（または終了）の状態と、その間のログ
 */
let X = null;
const enc = new TextEncoder();
const dec = new TextDecoder();
const mem = () => new Uint8Array(X.memory.buffer);
function put(s) { const b = enc.encode(s + '\0'); mem().set(b, X.ua_inbuf()); }
function get(p) { const m = mem(); let e = p; while (m[e]) e++; return dec.decode(m.subarray(p, e)); }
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
      m.decks.forEach((d, o) => {
        put(d.cards.join(' '));
        const w = d.w && d.w.length === 9 ? d.w : [-1, 0, 0, 0, 0, 0, 0, 0, 0];
        X.ua_set_deck(o, ...w);
      });
      X.ua_log_clear();
      X.ua_new(m.seed, m.human, m.lv, 0);
      reply();
    } else if (m.type === 'choose') {
      if (!X.ua_choose(m.i)) throw new Error('その操作は選べません');
      reply();
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
