// 매점콕 서버 (Cloudflare Workers + Durable Object). 모든 요청을 Store 하나가 차례로 처리하고 내장 SQLite에 저장한다.
// 처음 가입한 사람이 매점 관리자가 된다. 선택 사항: 비밀 값 OWNER_CODE를 넣으면 그 코드로 관리자를 더 만들 수 있다.
import crypto from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';

/* ---------- 저장소: 메모리에 두고 바뀔 때마다 SQLite에 기록 ---------- */
const COL = ['users', 'sessions', 'products', 'photos', 'orders', 'errands', 'debts', 'posts', 'chats', 'reqs', 'wishes', 'settings'];
const db = Object.fromEntries(COL.map(c => [c, new Map()]));
let disk = null, abort = null, OWNER_CODE = '', rev = 1, dirty = new Map();
function load(ctx, env) {
  disk = ctx.storage; abort = m => ctx.abort(m); OWNER_CODE = env.OWNER_CODE || ''; rev = Date.now(); dirty = new Map(); hits.clear(); pending.clear();
  for (const c of COL) db[c].clear();
  disk.sql.exec('create table if not exists kv(c text, id text, d text not null, primary key(c,id)) without rowid');
  for (const x of disk.sql.exec("select c,id,d from kv where c<>'photos'")) db[x.c]?.set(x.id, JSON.parse(x.d));
  if (!db.settings.has('store')) put('settings', { id: 'store', open: true, notice: '', bank: '', acc: '', holder: '', credit: false, limit: 5000, slots: ['1교시 쉬는 시간', '2교시 쉬는 시간', '3교시 쉬는 시간', '점심시간', '5교시 쉬는 시간', '방과 후'] });
  if (!db.settings.has('join')) put('settings', { id: 'join', code: newCode() });
  for (const c of list('chats')) if (!c.read) { c.read = { [c.a]: c.at, [c.b]: c.at }; put('chats', c); } // 읽음 표시 이전에 만든 대화
  for (const d of list('debts')) if (d.to === 'store' && d.st !== 'done' && !d.pc) { d.pc = payCode(); put('debts', d); }
  flush();
}
const put = (c, o) => { db[c].set(o.id, o); dirty.set(c + '\n' + o.id, [c, o.id]); rev++; return o; };
const del = (c, id) => { db[c].delete(id); dirty.set(c + '\n' + id, [c, id]); rev++; };
// 한 요청에서 바뀐 내용은 한 트랜잭션으로 저장. 실패하면 메모리와 어긋나지 않게 다시 시작한다. 사진은 메모리에 남기지 않는다.
function flush() {
  if (!dirty.size) return;
  try {
    disk.transactionSync(() => { for (const [c, id] of dirty.values()) db[c].has(id) ? disk.sql.exec('insert into kv values(?,?,?) on conflict(c,id) do update set d=excluded.d', c, id, JSON.stringify(db[c].get(id))) : disk.sql.exec('delete from kv where c=? and id=?', c, id); });
  } catch (e) { console.error('저장 실패', e.message); abort('저장 실패'); throw e; }
  dirty = new Map(); db.photos.clear();
}

/* ---------- 도구 ---------- */
class Bad extends Error { constructor(m, s = 400) { super(m); this.s = s; } }
const need = (x, m, s) => { if (!x) throw new Bad(m, s); return x; };
const newCode = () => Array.from({ length: 8 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[crypto.randomInt(31)]).join('');
const uid = () => crypto.randomBytes(9).toString('base64url');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(String(a))), Buffer.from(sha(String(b))));
const str = (v, max, m) => { const s = String(v ?? '').trim(); need(s, m); need(s.length <= max, `${max}자까지 쓸 수 있어요`); return s; };
const opt = (v, max) => String(v ?? '').trim().slice(0, max);
const int = (v, lo, hi, m) => { const n = Number(v); need(Number.isInteger(n) && n >= lo && n <= hi, m); return n; };
const get = (c, id, m = '찾을 수 없어요') => need(db[c].get(String(id)), m, 404);
const list = c => [...db[c].values()];
const store = () => db.settings.get('store');
const scrypt = (p, s) => new Promise((ok, no) => crypto.scrypt(p, s, 32, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const clean = (t, digits = true) => { need(!/대필|대신\s*(써|작성|제출)|과제\s*대행|수행\s*대행/.test(t), '과제를 대신 해 주는 내용은 올릴 수 없어요'); if (digits) need(!/\d(?:[\s.-]?\d){8,}/.test(t), '전화번호나 계좌번호로 보이는 숫자는 올릴 수 없어요'); return t; };
const hits = new Map();
const limit = (k, n, ms) => { const t = Date.now(), a = (hits.get(k) || []).filter(x => t - x < ms); need(a.length < n, '너무 자주 시도했어요. 잠시 뒤에 다시 해 주세요', 429); a.push(t); hits.set(k, a); };
const who = id => { const u = db.users.get(id); return u ? { id, name: u.name, no: u.no } : { id, name: '탈퇴한 회원', no: '' }; };
const account = o => o && o.acc ? { bank: o.bank, acc: o.acc, holder: o.holder } : null;
const setAcc = (o, b) => { o.bank = opt(b.bank, 20); o.acc = opt(b.acc, 30).replace(/[^\d]/g, ''); o.holder = opt(b.holder, 20); if (o.acc) { need(o.bank && o.holder, '은행과 예금주를 입력해 주세요'); need(o.acc.length >= 8, '계좌번호를 확인해 주세요'); } };
const code = () => { const used = new Set(list('orders').filter(o => !['done', 'cancel'].includes(o.st)).map(o => o.code)); let c; do c = String(crypto.randomInt(1000, 10000)); while (used.has(c)); return c; };
// 통장에 찍히는 표시. 매점이 어느 주문의 돈인지 구분하는 데 쓴다.
const payCode = () => { const used = new Set([...list('orders').filter(o => ['pay', 'sent'].includes(o.st)), ...list('debts').filter(d => d.st !== 'done')].map(x => x.pc)); let c; do c = '콕' + crypto.randomInt(100, 1000); while (used.has(c) && used.size < 800); return c; };
const creditUsed = u => list('debts').filter(d => d.to === 'store' && d.from === u && d.st !== 'done').reduce((s, d) => s + d.amt, 0) + list('orders').filter(o => o.u === u && o.st === 'credit').reduce((s, o) => s + o.total, 0);
const restock = o => o.items.forEach(i => { const p = db.products.get(i.id); if (p) { p.q += i.q; put('products', p); } });
// 실명 대화는 두 사람당 하나. 한쪽이라도 익명이면 다른 대화와 이어지지 않게 매번 새로 만든다.
const chat = (a, b, anon, topic) => { const hide = anon && (anon[a] || anon[b]), id = hide ? uid() : [a, b].sort().join('.'); return db.chats.get(id) || put('chats', { id, a, b, m: [], at: Date.now(), read: {}, ...(hide ? { anon, topic } : {}) }); };
const STICKERS = ['hi', 'ok', 'thx', 'sorry', 'lol', 'cry', 'wow', 'hungry', 'going', 'here', 'sleepy', 'fight'];
const inDays = n => new Date(Date.now() + 9 * 36e5 + n * 864e5).toISOString().slice(0, 10);

/* ---------- 화면에 보내는 정보: 본인이 볼 수 있는 것만 ---------- */
function view(u) {
  const S = store(), own = u.role === 'owner', now = Date.now();
  const O = o => ({ id: o.id, items: o.items, total: o.total, slot: o.slot, method: o.method, st: o.st, at: o.at, msg: o.msg, pc: o.pc, back: o.back || 0 });
  const D = d => ({ id: d.id, amt: d.amt, due: d.due, note: d.note, st: d.st, at: d.at, by: d.by, pc: d.pc, back: d.back || 0, from: who(d.from), to: d.to === 'store' ? { id: 'store', name: '매점' } : who(d.to), acc: d.from === u.id && ['on', 'sent'].includes(d.st) ? account(d.to === 'store' ? S : db.users.get(d.to)) : null });
  const asked = new Set(list('reqs').filter(r => r.from === u.id).map(r => r.post));
  const Po = p => ({ id: p.id, alias: p.alias, cat: p.cat, t: p.t, at: p.at, mine: p.u === u.id, asked: asked.has(p.id), likes: p.likes.length, liked: p.likes.includes(u.id), cm: p.cm.map(c => ({ t: c.t, at: c.at, mine: c.u === u.id, op: c.u === p.u })) });
  const v = { rev, me: { id: u.id, name: u.name, no: u.no, role: u.role, acc: account(u), credit: creditUsed(u.id) }, store: { ...S },
    products: list('products').sort((a, b) => b.at - a.at), wishes: list('wishes').map(w => ({ id: w.id, t: w.t, n: w.v.length, on: w.v.includes(u.id), mine: w.u === u.id })).sort((a, b) => b.n - a.n) };
  if (own) {
    v.join = db.settings.get('join').code;
    v.orders = list('orders').filter(o => !['done', 'cancel'].includes(o.st) || now - o.at < 864e5).sort((a, b) => a.at - b.at).map(o => ({ ...O(o), code: o.code, u: who(o.u), to: o.to ? who(o.to) : null }));
    v.debts = list('debts').filter(d => d.to === 'store' && (d.st !== 'done')).map(D);
    v.members = list('users').map(x => ({ id: x.id, name: x.name, no: x.no, role: x.role, ban: !!x.ban }));
    v.reports = list('posts').filter(p => p.rep.length && !p.ok).map(p => ({ ...Po(p), rep: p.rep.length, hid: !!p.hid }));
    v.chatReports = list('chats').filter(c => c.rep && !c.rep.done).map(c => ({ id: c.id, at: c.rep.at, m: c.rep.m }));
    return v;
  }
  v.orders = list('orders').filter(o => o.u === u.id).sort((a, b) => b.at - a.at).slice(0, 40).map(o => ({ ...O(o), code: o.to ? null : o.code, to: o.to ? who(o.to) : null }));
  v.gifts = list('orders').filter(o => o.to === u.id && ['ready', 'done'].includes(o.st)).sort((a, b) => b.at - a.at).map(o => ({ ...O(o), code: o.code, from: who(o.u) }));
  v.errands = list('errands').filter(e => e.st === 'open' || ((e.u === u.id || e.helper === u.id) && (!['done', 'cancel'].includes(e.st) || now - e.at < 6048e5))).sort((a, b) => b.at - a.at).map(e => {
    const o = e.order && db.orders.get(e.order), mine = e.u === u.id, help = e.helper === u.id;
    return { id: e.id, what: e.what, place: e.place, reward: e.reward, amt: e.amt, note: e.note, st: e.st, at: e.at, u: who(e.u), helper: e.helper ? who(e.helper) : null, mine, help, paid: !!o, pick: o && help && e.st === 'taken' ? { code: o.code, slot: o.slot, st: o.st } : null, acc: mine && ['pay', 'sent'].includes(e.st) ? account(db.users.get(e.helper)) : null };
  });
  v.debts = list('debts').filter(d => (d.from === u.id || d.to === u.id) && d.st !== 'done').sort((a, b) => b.at - a.at).map(D);
  v.posts = list('posts').filter(p => !p.hid && !p.rep.includes(u.id)).sort((a, b) => b.at - a.at).slice(0, 100).map(Po);
  v.chats = list('chats').filter(c => c.a === u.id || c.b === u.id).sort((a, b) => b.at - a.at).map(c => { const o = c.a === u.id ? c.b : c.a; return { id: c.id, w: c.anon?.[o] ? { name: '익명', no: '' } : who(o), anon: !!c.anon?.[u.id], topic: c.topic || '', unread: c.m.filter(m => m.u === o && m.at > (c.read[u.id] || 0)).length, m: c.m.slice(-100).map(m => ({ me: m.u === u.id, t: m.t, s: m.s, at: m.at, ...(m.u === u.id ? { r: m.at <= (c.read[o] || 0) } : {}) })), blocked: !!c.block, iBlocked: c.block === u.id }; });
  v.reqs = list('reqs').filter(r => r.st === 'wait' && (r.to === u.id || r.from === u.id)).map(r => ({ id: r.id, inc: r.to === u.id, post: r.post, t: r.t, anon: !!r.anon }));
  return v;
}

/* ---------- 동작 ---------- */
const party = (e, u) => need(e, '', 404) && need(e === u.id, '권한이 없어요', 403);
const student = {
  order(u, b) {
    const S = store(); need(S.open, '지금은 주문을 받지 않아요');
    need(list('orders').filter(o => o.u === u.id && ['pay', 'credit', 'ready', 'sent'].includes(o.st)).length < 5, '진행 중인 주문이 너무 많아요');
    need(Array.isArray(b.items) && b.items.length && b.items.length <= 20, '상품을 담아 주세요');
    const seen = new Set(), items = b.items.map(x => { const p = get('products', x.id, '판매가 끝난 상품이 있어요'); need(!seen.has(p.id), '같은 상품이 두 번 들어 있어요'); seen.add(p.id); const q = int(x.q, 1, 20, '개수를 확인해 주세요'); need(p.q >= q, `${p.n} 재고가 ${p.q}개 남았어요`); return { id: p.id, n: p.n, p: p.p, q }; });
    const total = items.reduce((s, i) => s + i.p * i.q, 0); need(Number(b.total) === total, '그사이 가격이 바뀌었어요. 다시 확인해 주세요', 409);
    const to = b.to ? get('users', b.to, '받을 친구를 찾을 수 없어요') : null; if (to) need(to.id !== u.id && to.role === 'student' && !to.ban, '받을 친구를 확인해 주세요');
    need(to || S.slots.includes(b.slot), '받을 시간을 골라 주세요');
    need(['bank', 'cash', 'credit'].includes(b.method), '결제 방법을 골라 주세요');
    if (b.method === 'bank') need(S.acc, '매점 계좌가 아직 등록되지 않았어요');
    if (b.method === 'credit') { need(S.credit, '지금은 외상을 받지 않아요'); need(creditUsed(u.id) + total <= S.limit, `외상 한도 ${S.limit.toLocaleString()}원을 넘어요`); }
    if (to) need(b.method === 'bank', '선물은 송금으로만 보낼 수 있어요');
    items.forEach(i => { const p = db.products.get(i.id); p.q -= i.q; put('products', p); });
    return { id: put('orders', { id: uid(), u: u.id, items, total, slot: to ? '' : b.slot, method: b.method, st: { bank: 'pay', cash: 'ready', credit: 'credit' }[b.method], code: code(), to: to?.id || null, msg: to ? opt(b.msg, 60) : '', at: Date.now(), ...(b.method === 'bank' ? { pc: payCode(), due: Date.now() + 18e5 } : {}) }).id };
  },
  orderSent(u, b) { const o = get('orders', b.id); party(o.u, u); need(o.st === 'pay', '이미 처리된 주문이에요'); o.st = 'sent'; put('orders', o); },
  orderCancel(u, b) { const o = get('orders', b.id); party(o.u, u); need(o.st === 'pay' || o.st === 'credit' || (o.st === 'ready' && o.method === 'cash'), '돈을 보낸 뒤에는 매점에 취소를 요청해 주세요'); need(!list('errands').some(e => e.order === o.id && ['open', 'taken'].includes(e.st)), '배달 부탁을 먼저 취소해 주세요'); o.st = 'cancel'; restock(o); put('orders', o); },
  errand(u, b) {
    let what, order = null; if (b.order) { const o = get('orders', b.order); party(o.u, u); need(!o.to && o.method !== 'cash' && ['sent', 'credit', 'ready'].includes(o.st), '송금했거나 외상으로 한 주문만 배달을 맡길 수 있어요'); need(!list('errands').some(e => e.order === o.id && e.st !== 'cancel'), '이미 부탁한 주문이에요'); order = o.id; what = o.items.map(i => `${i.n} ${i.q}개`).join(', '); } else what = clean(str(b.what, 60, '무엇을 부탁할지 적어 주세요'));
    need(['돈', '무료', '친목', '수행 도움'].includes(b.reward), '보답을 골라 주세요');
    need(list('errands').filter(e => e.u === u.id && ['open', 'taken'].includes(e.st)).length < 5, '진행 중인 부탁이 너무 많아요');
    put('errands', { id: uid(), u: u.id, what, order, place: clean(str(b.place, 40, '어디로 가져다줄지 적어 주세요')), reward: b.reward, amt: b.reward === '돈' ? int(b.amt, 100, 10000, '배달비는 100원에서 10,000원까지예요') : 0, note: clean(opt(b.note, 100)), st: 'open', at: Date.now() });
  },
  errandTake(u, b) { const e = get('errands', b.id); need(e.u !== u.id, '내 부탁은 맡을 수 없어요'); need(e.st === 'open', '다른 친구가 먼저 맡았어요', 409); if (e.reward === '돈') need(u.acc, '배달비를 받을 계좌를 먼저 등록해 주세요'); e.st = 'taken'; e.helper = u.id; put('errands', e); chat(e.u, u.id); },
  errandDrop(u, b) { const e = get('errands', b.id); need(e.st === 'taken' && e.helper === u.id, '취소할 수 없어요'); e.st = 'open'; e.helper = null; put('errands', e); },
  errandCancel(u, b) { const e = get('errands', b.id); party(e.u, u); need(e.st === 'open', '이미 친구가 맡았어요. 갠챗으로 이야기해 주세요'); e.st = 'cancel'; put('errands', e); },
  errandGot(u, b) { const e = get('errands', b.id); party(e.u, u); need(e.st === 'taken', '이미 처리됐어요'); e.st = e.reward === '돈' ? 'pay' : 'done'; put('errands', e); },
  errandSent(u, b) { const e = get('errands', b.id); party(e.u, u); need(e.st === 'pay', '이미 처리됐어요'); e.st = 'sent'; put('errands', e); },
  errandPaid(u, b) { const e = get('errands', b.id); need(e.helper === u.id && ['pay', 'sent'].includes(e.st), '처리할 수 없어요'); e.st = 'done'; put('errands', e); },
  credit(u, b) { const S = store(); need(S.credit, '지금은 매점에서 외상을 받지 않아요'); need(/^\d{4}-\d\d-\d\d$/.test(b.due) && b.due >= inDays(0) && b.due <= inDays(60), '갚을 날짜를 확인해 주세요'); const amt = int(b.amt, 10, 100000, '금액을 확인해 주세요'); need(creditUsed(u.id) + amt <= S.limit, `외상 한도 ${S.limit.toLocaleString()}원을 넘어요`); put('debts', { id: uid(), from: u.id, to: 'store', amt, due: b.due, note: clean(str(b.note, 60, '무엇을 외상했는지 적어 주세요')), by: u.id, st: 'ask', at: Date.now(), pc: payCode() }); },
  debtAnswer(u, b) { const d = get('debts', b.id); need((d.from === u.id || d.to === u.id), '권한이 없어요', 403); need(d.st === 'ask', '이미 처리됐어요'); if (b.ok) { need(d.by !== u.id, '상대방이 확인해야 해요'); d.st = 'on'; put('debts', d); } else del('debts', d.id); },
  debtSent(u, b) { const d = get('debts', b.id); party(d.from, u); need(d.st === 'on', '이미 처리됐어요'); d.st = 'sent'; put('debts', d); },
  debtPaid(u, b) { const d = get('debts', b.id); party(d.to, u); need(['on', 'sent'].includes(d.st), '처리할 수 없어요'); d.st = 'done'; put('debts', d); },
  post(u, b) { limit('post' + u.id, 5, 6e5); need(['매점', '부탁', '수다'].includes(b.cat), '분류를 골라 주세요'); put('posts', { id: uid(), u: u.id, alias: '익명', cat: b.cat, t: clean(str(b.t, 300, '내용을 적어 주세요')), at: Date.now(), likes: [], rep: [], cm: [] }); },
  postDel(u, b) { const p = get('posts', b.id); party(p.u, u); del('posts', p.id); },
  like(u, b) { const p = get('posts', b.id), i = p.likes.indexOf(u.id); i < 0 ? p.likes.push(u.id) : p.likes.splice(i, 1); put('posts', p); },
  comment(u, b) { limit('cm' + u.id, 20, 6e5); const p = get('posts', b.id); need(!p.hid, '가려진 글이에요'); need(p.cm.length < 200, '댓글이 너무 많아요'); p.cm.push({ u: u.id, t: clean(str(b.t, 200, '댓글을 적어 주세요')), at: Date.now() }); put('posts', p); },
  report(u, b) { const p = get('posts', b.id); need(p.u !== u.id, '내 글은 신고할 수 없어요'); if (!p.rep.includes(u.id)) p.rep.push(u.id); if (p.rep.length >= 3 && !p.ok) p.hid = true; put('posts', p); },
  ask(u, b) { limit('ask' + u.id, 10, 36e5); const p = get('posts', b.id); need(p.u !== u.id, '내 글이에요'); need(!list('reqs').some(r => r.from === u.id && r.post === p.id), '이미 신청한 글이에요'); put('reqs', { id: uid(), from: u.id, to: p.u, post: p.id, t: p.t.slice(0, 60), anon: !!b.anon, st: 'wait', at: Date.now() }); },
  answer(u, b) { const r = get('reqs', b.id); party(r.to, u); need(r.st === 'wait', '이미 답했어요'); r.st = b.ok ? 'ok' : 'no'; put('reqs', r); if (b.ok) return { chat: chat(r.from, r.to, { [r.from]: !!r.anon, [r.to]: !!b.anon }, r.t).id }; },
  say(u, b) { limit('say' + u.id, 60, 6e4); const c = get('chats', b.id); need(c.a === u.id || c.b === u.id, '권한이 없어요', 403); need(!c.block, '차단된 대화예요'); const at = Math.max(Date.now(), (c.m.at(-1)?.at || 0) + 1); if (b.s) { need(STICKERS.includes(b.s), '없는 이모티콘이에요'); c.m.push({ u: u.id, t: '', s: b.s, at }); } else c.m.push({ u: u.id, t: str(b.t, 500, '메시지를 적어 주세요'), at }); c.read[u.id] = at; if (c.m.length > 300) c.m.splice(0, c.m.length - 300); c.at = Date.now(); put('chats', c); },
  read(u, b) { const c = get('chats', b.id); need(c.a === u.id || c.b === u.id, '권한이 없어요', 403); const at = c.m.at(-1)?.at || 0; if ((c.read[u.id] || 0) < at) { c.read[u.id] = at; put('chats', c); } },
  unmask(u, b) { const c = get('chats', b.id); need(c.a === u.id || c.b === u.id, '권한이 없어요', 403); need(c.anon?.[u.id], '이미 이름이 공개된 대화예요'); c.anon[u.id] = false; put('chats', c); },
  chatReport(u, b) { const c = get('chats', b.id); need(c.a === u.id || c.b === u.id, '권한이 없어요', 403); need(!c.rep, '이미 신고한 대화예요'); need(c.m.some(m => m.u !== u.id), '상대가 보낸 메시지가 없어요'); c.rep = { by: u.id, at: Date.now(), m: c.m.slice(-30).map(m => ({ o: m.u !== u.id, t: m.s ? '(이모티콘)' : m.t })) }; if (!c.block) c.block = u.id; put('chats', c); },
  block(u, b) { const c = get('chats', b.id); need(c.a === u.id || c.b === u.id, '권한이 없어요', 403); if (c.block) { need(c.block === u.id, '상대방이 차단했어요'); c.block = null; } else c.block = u.id; put('chats', c); },
  wish(u, b) { need(list('wishes').filter(w => w.u === u.id).length < 3, '한 사람이 3개까지 제안할 수 있어요'); const t = clean(str(b.t, 30, '상품 이름을 적어 주세요')); need(!list('wishes').some(w => w.t === t), '이미 있는 제안이에요. 그 상품에 투표해 주세요'); put('wishes', { id: uid(), t, u: u.id, v: [u.id] }); },
  vote(u, b) { const w = get('wishes', b.id), i = w.v.indexOf(u.id); i < 0 ? w.v.push(u.id) : w.v.splice(i, 1); put('wishes', w); },
  find(u, b) { limit('find' + u.id, 40, 6e4); const q = opt(b.q, 20); if (q.length < 2) return { list: [] }; return { list: list('users').filter(x => x.role === 'student' && !x.ban && x.id !== u.id && x.name.startsWith(q)).slice(0, 10).map(x => who(x.id)) }; },
  account(u, b) { setAcc(u, b); put('users', u); }
};
const owner = {
  product(u, b) {
    const old = b.id ? get('products', b.id) : null, p = old || { id: uid(), at: Date.now() };
    const n = str(b.n, 30, '상품 이름을 적어 주세요'), c = str(b.c, 10, '분류를 적어 주세요'), pr = int(b.p, 10, 100000, '가격을 확인해 주세요'), q = int(b.q, 0, 9999, '재고를 확인해 주세요');
    if (b.photo) { need(/^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/.test(b.photo) && b.photo.length < 4e5, '사진을 다시 골라 주세요'); put('photos', { id: p.id, d: b.photo }); p.v = Date.now(); }
    put('products', Object.assign(p, { n, c, p: pr, q, nw: !!b.nw }));
  },
  stock(u, b) { const p = get('products', b.id); p.q = Math.max(0, p.q + int(b.d, -9999, 9999, '숫자를 확인해 주세요')); put('products', p); },
  productDel(u, b) { get('products', b.id); del('products', b.id); del('photos', b.id); },
  orderOk(u, b) { const o = get('orders', b.id); need(['pay', 'sent', 'credit'].includes(o.st), '이미 처리됐어요'); if (o.st === 'credit') put('debts', { id: uid(), from: o.u, to: 'store', amt: o.total, due: inDays(7), note: o.items.map(i => `${i.n} ${i.q}개`).join(', '), by: o.u, st: 'on', at: Date.now(), pc: payCode() }); o.st = 'ready'; put('orders', o); },
  // 학생은 송금했다고 했지만 통장에 돈이 없을 때 되돌림
  orderBack(u, b) { const o = get('orders', b.id); need(o.st === 'sent', '이미 처리됐어요'); o.st = 'pay'; o.back = (o.back || 0) + 1; o.due = Date.now() + 18e5; put('orders', o); },
  debtBack(u, b) { const d = get('debts', b.id); need(d.to === 'store' && d.st === 'sent', '이미 처리됐어요'); d.st = 'on'; d.back = (d.back || 0) + 1; put('debts', d); },
  matched(u, b) { let n = 0; for (const i of [].concat(b.o || []).slice(0, 200)) { const o = db.orders.get(String(i)); if (o && o.method === 'bank' && ['pay', 'sent'].includes(o.st)) { o.st = 'ready'; put('orders', o); n++; } } for (const i of [].concat(b.d || []).slice(0, 200)) { const d = db.debts.get(String(i)); if (d && d.to === 'store' && ['on', 'sent'].includes(d.st)) { d.st = 'done'; put('debts', d); n++; } } need(n, '이미 처리됐어요'); return { n }; },
  orderDone(u, b) { const o = get('orders', b.id); need(o.st === 'ready', '아직 건넬 수 없는 주문이에요'); o.st = 'done'; put('orders', o); },
  orderNo(u, b) { const o = get('orders', b.id); need(!['done', 'cancel'].includes(o.st), '이미 끝난 주문이에요'); need(!(o.method === 'credit' && o.st === 'ready'), '승인한 외상은 장부에서 정리한 뒤 물건을 건네 주세요'); o.st = 'cancel'; restock(o); put('orders', o); list('errands').filter(e => e.order === o.id && ['open', 'taken'].includes(e.st)).forEach(e => { e.st = 'cancel'; put('errands', e); }); },
  debtPaid(u, b) { const d = get('debts', b.id); need(d.to === 'store' && ['on', 'sent'].includes(d.st), '처리할 수 없어요'); d.st = 'done'; put('debts', d); },
  debtAnswer(u, b) { const d = get('debts', b.id); need(d.to === 'store' && d.st === 'ask', '이미 처리됐어요'); if (b.ok) { d.st = 'on'; put('debts', d); } else del('debts', d.id); },
  settings(u, b) { const S = store(), t = { ...S }; setAcc(t, b); t.open = !!b.open; t.credit = !!b.credit; t.limit = int(b.limit, 0, 100000, '외상 한도를 확인해 주세요'); t.notice = opt(b.notice, 100); t.slots = String(b.slots || '').split('\n').map(x => x.trim().slice(0, 20)).filter(Boolean).slice(0, 12); need(t.slots.length, '받을 시간을 하나 이상 적어 주세요'); put('settings', t); },
  judge(u, b) { const p = get('posts', b.id); if (b.del) { if (b.ban) { const w = db.users.get(p.u); if (w && w.role === 'student') { w.ban = true; put('users', w); kick(w.id); } } del('posts', p.id); } else { p.ok = true; p.hid = false; put('posts', p); } },
  chatJudge(u, b) { const c = get('chats', b.id); need(c.rep && !c.rep.done, '이미 처리됐어요'); if (b.ban) { const w = db.users.get(c.rep.by === c.a ? c.b : c.a); if (w && w.role === 'student') { w.ban = true; put('users', w); kick(w.id); } } c.rep.done = true; c.rep.m = []; put('chats', c); },
  ban(u, b) { const w = get('users', b.id); need(w.role === 'student', '관리자는 정지할 수 없어요'); w.ban = !w.ban; put('users', w); if (w.ban) kick(w.id); },
  async reset(u, b) { const w = get('users', b.id); need(w.role === 'student', '학생만 초기화할 수 있어요'); const pw = crypto.randomBytes(5).toString('hex'); w.salt = uid(); w.hash = await scrypt(pw, w.salt); put('users', w); kick(w.id); return { pw }; },
  promote(u, b) { const w = get('users', b.id); need(w.role === 'student' && !w.ban, '관리자로 지정할 수 없어요'); need(!list('orders').some(o => (o.u === w.id || o.to === w.id) && !['done', 'cancel'].includes(o.st)) && !list('errands').some(e => (e.u === w.id || e.helper === w.id) && !['done', 'cancel'].includes(e.st)) && !list('debts').some(d => (d.from === w.id || d.to === w.id) && d.st !== 'done'), '이 학생의 남은 주문, 부탁, 외상을 먼저 정리해 주세요'); w.role = 'owner'; put('users', w); },
  newJoin() { put('settings', { id: 'join', code: newCode() }); },
  wishDel(u, b) { get('wishes', b.id); del('wishes', b.id); }
};
const kick = id => list('sessions').filter(s => s.u === id).forEach(s => del('sessions', s.id));
const login = u => { const t = crypto.randomBytes(32).toString('base64url'); put('sessions', { id: sha(t), u: u.id, at: Date.now() }); return { token: t }; };
const common = {
  logout(u, b, sid) { del('sessions', sid); },
  async password(u, b) { limit('pw' + u.id, 5, 6e5); need(await scrypt(String(b.old || ''), u.salt) === u.hash, '지금 비밀번호가 맞지 않아요'); const n = String(b.pw || ''); need(n.length >= 8 && n.length <= 100, '비밀번호는 8자 이상이어야 해요'); u.salt = uid(); u.hash = await scrypt(n, u.salt); put('users', u); kick(u.id); return login(u); },
  async leave(u, b) { limit('pw' + u.id, 5, 6e5); need(await scrypt(String(b.old || ''), u.salt) === u.hash, '비밀번호가 맞지 않아요'); need(u.role === 'student', '관리자 계정은 앱에서 탈퇴할 수 없어요'); need(!list('debts').some(d => (d.from === u.id || d.to === u.id) && d.st !== 'done') && !list('orders').some(o => (o.u === u.id || o.to === u.id) && !['done', 'cancel'].includes(o.st)) && !list('errands').some(e => (e.u === u.id || e.helper === u.id) && !['done', 'cancel'].includes(e.st)), '남은 주문, 부탁, 외상을 먼저 정리해 주세요'); list('posts').filter(p => p.u === u.id).forEach(p => del('posts', p.id)); list('chats').filter(c => c.a === u.id || c.b === u.id).forEach(c => del('chats', c.id)); list('reqs').filter(r => r.from === u.id || r.to === u.id).forEach(r => del('reqs', r.id)); kick(u.id); del('users', u.id); }
};
const pending = new Set();
const guest = {
  state() { return { first: !list('users').some(x => x.role === 'owner') }; },
  async join(b, ip) {
    limit('join' + ip, 400, 36e5); const first = !list('users').some(x => x.role === 'owner'), own = first || (!!OWNER_CODE && same(String(b.code || '').trim(), OWNER_CODE)); if (!own && !same(String(b.code || '').trim(), db.settings.get('join').code)) { limit('badcode' + ip, 60, 36e5); throw new Bad('가입 코드가 맞지 않아요'); }
    const no = str(b.no, 20, '학번을 적어 주세요'), name = str(b.name, 10, '이름을 적어 주세요'), pw = String(b.pw || '');
    need(/^[\w가-힣-]+$/.test(no), '학번을 확인해 주세요'); need(/^[가-힣a-zA-Z ]+$/.test(name), '이름을 확인해 주세요'); need(pw.length >= 8 && pw.length <= 100, '비밀번호는 8자 이상이어야 해요');
    need(!pending.has(no) && !list('users').some(x => x.no === no), '이미 가입한 학번이에요', 409); need(!first || !pending.has('첫 관리자'), '지금 다른 사람이 가입하고 있어요'); pending.add(no); if (first) pending.add('첫 관리자');
    try { const salt = uid(), hash = await scrypt(pw, salt); return login(put('users', { id: uid(), no, name, salt, hash, role: own ? 'owner' : 'student', at: Date.now() })); } finally { pending.delete(no); if (first) pending.delete('첫 관리자'); }
  },
  async login(b, ip) {
    const no = opt(b.no, 20); limit('login' + ip, 600, 6e5); limit('login:' + no, 8, 6e5);
    const u = list('users').find(x => x.no === no), h = await scrypt(String(b.pw || '').slice(0, 100), u?.salt || 'x'); need(u && h === u.hash, '학번이나 비밀번호가 맞지 않아요', 401); need(!u.ban, '이용이 정지된 계정이에요. 매점에 문의해 주세요', 403); hits.delete('login:' + no); return login(u);
  }
};

/* ---------- 요청 처리 ---------- */
const HEAD = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'" };
const send = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { ...HEAD, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const has = (o, k) => typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : null;
async function body(q) { need(Number(q.headers.get('content-length') || 0) <= 6e5, '보내는 내용이 너무 커요', 413); const t = await q.text(); need(t.length <= 6e5, '보내는 내용이 너무 커요', 413); try { const j = JSON.parse(t || '{}'); return j && typeof j === 'object' ? j : {}; } catch { throw new Bad('잘못된 요청이에요'); } }
async function handle(q) {
  try {
    const url = new URL(q.url);
    if (url.pathname.startsWith('/photo/')) { const x = [...disk.sql.exec("select d from kv where c='photos' and id=?", url.pathname.slice(7))][0]; if (!x) return send(404, { error: '사진이 없어요' }); const m = /^data:([^;]+);base64,(.+)$/.exec(JSON.parse(x.d).d); return new Response(Buffer.from(m[2], 'base64'), { headers: { ...HEAD, 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable' } }); }
    if (q.method !== 'POST') return send(404, { error: '없는 주소예요' });
    sweep();
    const b = await body(q), ip = q.headers.get('cf-connecting-ip') || '-';
    if (url.pathname === '/api/guest') { const fn = need(has(guest, b.a), '없는 기능이에요', 404), x = await fn(b, ip); flush(); return send(200, x); }
    const sid = sha((q.headers.get('authorization') || '').replace(/^Bearer /, '')), s = db.sessions.get(sid), u = s && Date.now() - s.at < 90 * 864e5 && db.users.get(s.u);
    if (!u || u.ban) return send(401, { error: '다시 로그인해 주세요' });
    if (url.pathname === '/api/sync') return send(200, b.rev === rev ? { same: 1 } : view(u));
    need(url.pathname === '/api/do', '없는 주소예요', 404);
    const fn = need(has(common, b.a) || has(u.role === 'owner' ? owner : student, b.a), '없는 기능이에요', 404);
    const x = await fn(u, b, sid) || {}; flush(); return send(200, { ...x, view: db.sessions.has(sid) ? view(u) : null });
  } catch (e) { if (dirty.size) flush(); if (e instanceof Bad) return send(e.s, { error: e.message }); console.error(e); return send(500, { error: '서버에 문제가 생겼어요. 잠시 뒤에 다시 해 주세요' }); }
}
// 30분 동안 송금하지 않은 주문은 자동 취소하고 재고를 되돌림. 오래된 기록 정리.
let swept = 0;
const sweep = () => { const t = Date.now(); if (t - swept < 6e4) return; swept = t; list('orders').filter(o => o.st === 'pay' && t > (o.due || o.at + 18e5)).forEach(o => { o.st = 'cancel'; restock(o); put('orders', o); }); list('sessions').filter(s => t - s.at > 90 * 864e5).forEach(s => del('sessions', s.id)); for (const [k, a] of hits) if (t - a.at(-1) > 36e5) hits.delete(k); flush(); };

export class Store extends DurableObject {
  constructor(ctx, env) { super(ctx, env); load(ctx, env); }
  fetch(q) { return handle(q); }
}
export default {
  fetch(q, env) { return env.STORE.get(env.STORE.idFromName('main'), { locationHint: 'apac' }).fetch(q); }
};
