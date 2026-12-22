'use strict';
// 매점콕 서버. 환경 변수: DATABASE_URL(Postgres), OWNER_CODE(매점 관리자 가입 코드), JOIN_CODE(처음 쓸 학생 가입 코드, 없으면 자동으로 만듦)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DATABASE_URL, JOIN_CODE, OWNER_CODE, PORT = 3000 } = process.env;
if (!OWNER_CODE || JOIN_CODE === OWNER_CODE) { console.error('OWNER_CODE를 JOIN_CODE와 다르게 설정해야 합니다.'); process.exit(1); }
// Render에서 DB 없이 켜면 시험 모드: 서버가 쉬거나 재시작할 때 기록이 사라진다. 화면에 안내를 띄운다.
const TRIAL = !DATABASE_URL && !!process.env.RENDER;
if (TRIAL) console.warn('시험 모드: DATABASE_URL이 없어 재시작하면 기록이 사라집니다.');

/* ---------- 저장소: 메모리에 두고 바뀔 때마다 DB에 기록 ---------- */
const COL = ['users', 'sessions', 'products', 'photos', 'orders', 'errands', 'debts', 'posts', 'chats', 'reqs', 'wishes', 'settings'];
const db = Object.fromEntries(COL.map(c => [c, new Map()]));
const FILE = path.join(__dirname, 'data.json');
let pool = null, rev = Date.now(), dirty = new Map(), chain = Promise.resolve();
async function load() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: DATABASE_URL, max: 3 });
    pool.on('error', e => console.error('DB 연결 오류', e.message));
    await pool.query('create table if not exists kv(c text, id text, d jsonb not null, primary key(c,id))');
    for (const r of (await pool.query('select c,id,d from kv')).rows) db[r.c]?.set(r.id, r.d);
  } else if (fs.existsSync(FILE)) for (const [c, id, d] of JSON.parse(fs.readFileSync(FILE, 'utf8'))) db[c]?.set(id, d);
  if (!db.settings.has('store')) put('settings', { id: 'store', open: true, notice: '', bank: '', acc: '', holder: '', credit: false, limit: 5000, slots: ['1교시 쉬는 시간', '2교시 쉬는 시간', '3교시 쉬는 시간', '점심시간', '5교시 쉬는 시간', '방과 후'] });
  if (!db.settings.has('join')) put('settings', { id: 'join', code: JOIN_CODE || newCode() });
  await flush();
}
const put = (c, o) => { db[c].set(o.id, o); dirty.set(c + '\n' + o.id, [c, o.id]); rev++; return o; };
const del = (c, id) => { db[c].delete(id); dirty.set(c + '\n' + id, [c, id]); rev++; };
// 한 요청에서 바뀐 내용은 한 트랜잭션으로 저장. 저장에 실패하면 메모리와 DB가 어긋나지 않게 재시작한다.
function flush() {
  if (!dirty.size) return chain;
  const rows = [...dirty.values()].map(([c, id]) => [c, id, db[c].has(id) ? JSON.stringify(db[c].get(id)) : null]); dirty = new Map();
  chain = chain.then(async () => {
    if (!pool) { const t = FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(COL.flatMap(c => [...db[c]].map(([i, d]) => [c, i, d])))); fs.renameSync(t, FILE); return; }
    for (let n = 0; ; n++) {
      let k; try {
        k = await pool.connect(); await k.query('begin');
        for (const [c, id, d] of rows) d === null ? await k.query('delete from kv where c=$1 and id=$2', [c, id]) : await k.query('insert into kv values($1,$2,$3) on conflict(c,id) do update set d=excluded.d', [c, id, d]);
        await k.query('commit'); k.release(); return;
      } catch (e) { k?.release(e); console.error('저장 실패', e.message); if (n >= 2) process.exit(1); await new Promise(r => setTimeout(r, 500)); }
    }
  });
  return chain;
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
const creditUsed = u => list('debts').filter(d => d.to === 'store' && d.from === u && d.st !== 'done').reduce((s, d) => s + d.amt, 0) + list('orders').filter(o => o.u === u && o.st === 'credit').reduce((s, o) => s + o.total, 0);
const restock = o => o.items.forEach(i => { const p = db.products.get(i.id); if (p) { p.q += i.q; put('products', p); } });
const chat = (a, b) => { const id = [a, b].sort().join('.'); return db.chats.get(id) || put('chats', { id, a, b, m: [], at: Date.now() }); };
const inDays = n => new Date(Date.now() + 9 * 36e5 + n * 864e5).toISOString().slice(0, 10);

/* ---------- 화면에 보내는 정보: 본인이 볼 수 있는 것만 ---------- */
function view(u) {
  const S = store(), own = u.role === 'owner', now = Date.now();
  const O = o => ({ id: o.id, items: o.items, total: o.total, slot: o.slot, method: o.method, st: o.st, at: o.at, msg: o.msg });
  const D = d => ({ id: d.id, amt: d.amt, due: d.due, note: d.note, st: d.st, at: d.at, by: d.by, from: who(d.from), to: d.to === 'store' ? { id: 'store', name: '매점' } : who(d.to), acc: d.from === u.id && ['on', 'sent'].includes(d.st) ? account(d.to === 'store' ? S : db.users.get(d.to)) : null });
  const Po = p => ({ id: p.id, alias: p.alias, cat: p.cat, t: p.t, at: p.at, mine: p.u === u.id, likes: p.likes.length, liked: p.likes.includes(u.id), cm: p.cm.map(c => ({ t: c.t, at: c.at, mine: c.u === u.id, op: c.u === p.u })) });
  const v = { rev, trial: TRIAL, me: { id: u.id, name: u.name, no: u.no, role: u.role, acc: account(u), credit: creditUsed(u.id) }, store: { ...S },
    products: list('products').sort((a, b) => b.at - a.at), wishes: list('wishes').map(w => ({ id: w.id, t: w.t, n: w.v.length, on: w.v.includes(u.id), mine: w.u === u.id })).sort((a, b) => b.n - a.n) };
  if (own) {
    v.join = db.settings.get('join').code;
    v.orders = list('orders').filter(o => !['done', 'cancel'].includes(o.st) || now - o.at < 864e5).sort((a, b) => a.at - b.at).map(o => ({ ...O(o), code: o.code, u: who(o.u), to: o.to ? who(o.to) : null }));
    v.debts = list('debts').filter(d => d.to === 'store' && (d.st !== 'done')).map(D);
    v.members = list('users').map(x => ({ id: x.id, name: x.name, no: x.no, role: x.role, ban: !!x.ban }));
    v.reports = list('posts').filter(p => p.rep.length && !p.ok).map(p => ({ ...Po(p), rep: p.rep.length, hid: !!p.hid }));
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
  v.chats = list('chats').filter(c => c.a === u.id || c.b === u.id).sort((a, b) => b.at - a.at).map(c => ({ id: c.id, w: who(c.a === u.id ? c.b : c.a), m: c.m.slice(-100).map(m => ({ me: m.u === u.id, t: m.t, at: m.at })), blocked: !!c.block, iBlocked: c.block === u.id }));
  v.reqs = list('reqs').filter(r => r.st === 'wait' && (r.to === u.id || r.from === u.id)).map(r => ({ id: r.id, inc: r.to === u.id, post: r.post, t: r.t }));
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
    return { id: put('orders', { id: uid(), u: u.id, items, total, slot: to ? '' : b.slot, method: b.method, st: { bank: 'pay', cash: 'ready', credit: 'credit' }[b.method], code: code(), to: to?.id || null, msg: to ? opt(b.msg, 60) : '', at: Date.now() }).id };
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
  debt(u, b) { const w = get('users', b.to, '친구를 찾을 수 없어요'); need(w.id !== u.id && w.role === 'student', '친구를 확인해 주세요'); need(['in', 'out'].includes(b.dir), '방향을 골라 주세요'); need(/^\d{4}-\d\d-\d\d$/.test(b.due) && b.due >= inDays(0), '갚을 날짜를 확인해 주세요'); put('debts', { id: uid(), from: b.dir === 'in' ? w.id : u.id, to: b.dir === 'in' ? u.id : w.id, amt: int(b.amt, 100, 50000, '100원에서 50,000원까지 적을 수 있어요'), due: b.due, note: clean(opt(b.note, 60)), by: u.id, st: 'ask', at: Date.now() }); },
  debtAnswer(u, b) { const d = get('debts', b.id); need((d.from === u.id || d.to === u.id), '권한이 없어요', 403); need(d.st === 'ask', '이미 처리됐어요'); if (b.ok) { need(d.by !== u.id, '상대방이 확인해야 해요'); d.st = 'on'; put('debts', d); } else del('debts', d.id); },
  debtSent(u, b) { const d = get('debts', b.id); party(d.from, u); need(d.st === 'on', '이미 처리됐어요'); d.st = 'sent'; put('debts', d); },
  debtPaid(u, b) { const d = get('debts', b.id); party(d.to, u); need(['on', 'sent'].includes(d.st), '처리할 수 없어요'); d.st = 'done'; put('debts', d); },
  post(u, b) { limit('post' + u.id, 5, 6e5); need(['매점', '부탁', '수다'].includes(b.cat), '분류를 골라 주세요'); put('posts', { id: uid(), u: u.id, alias: '익명', cat: b.cat, t: clean(str(b.t, 300, '내용을 적어 주세요')), at: Date.now(), likes: [], rep: [], cm: [] }); },
  postDel(u, b) { const p = get('posts', b.id); party(p.u, u); del('posts', p.id); },
  like(u, b) { const p = get('posts', b.id), i = p.likes.indexOf(u.id); i < 0 ? p.likes.push(u.id) : p.likes.splice(i, 1); put('posts', p); },
  comment(u, b) { limit('cm' + u.id, 20, 6e5); const p = get('posts', b.id); need(!p.hid, '가려진 글이에요'); need(p.cm.length < 200, '댓글이 너무 많아요'); p.cm.push({ u: u.id, t: clean(str(b.t, 200, '댓글을 적어 주세요')), at: Date.now() }); put('posts', p); },
  report(u, b) { const p = get('posts', b.id); need(p.u !== u.id, '내 글은 신고할 수 없어요'); if (!p.rep.includes(u.id)) p.rep.push(u.id); if (p.rep.length >= 3 && !p.ok) p.hid = true; put('posts', p); },
  ask(u, b) { limit('ask' + u.id, 10, 36e5); const p = get('posts', b.id); need(p.u !== u.id, '내 글이에요'); need(!list('reqs').some(r => r.from === u.id && r.post === p.id), '이미 신청한 글이에요'); put('reqs', { id: uid(), from: u.id, to: p.u, post: p.id, t: p.t.slice(0, 60), st: 'wait', at: Date.now() }); },
  answer(u, b) { const r = get('reqs', b.id); party(r.to, u); need(r.st === 'wait', '이미 답했어요'); r.st = b.ok ? 'ok' : 'no'; put('reqs', r); if (b.ok) return { chat: chat(r.from, r.to).id }; },
  say(u, b) { limit('say' + u.id, 60, 6e4); const c = get('chats', b.id); need(c.a === u.id || c.b === u.id, '권한이 없어요', 403); need(!c.block, '차단된 대화예요'); c.m.push({ u: u.id, t: str(b.t, 500, '메시지를 적어 주세요'), at: Date.now() }); if (c.m.length > 300) c.m.splice(0, c.m.length - 300); c.at = Date.now(); put('chats', c); },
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
  productDel(u, b) { get('products', b.id); del('products', b.id); if (db.photos.has(b.id)) del('photos', b.id); },
  orderOk(u, b) { const o = get('orders', b.id); need(['pay', 'sent', 'credit'].includes(o.st), '이미 처리됐어요'); if (o.st === 'credit') put('debts', { id: uid(), from: o.u, to: 'store', amt: o.total, due: inDays(7), note: o.items.map(i => `${i.n} ${i.q}개`).join(', '), by: o.u, st: 'on', at: Date.now() }); o.st = 'ready'; put('orders', o); },
  orderDone(u, b) { const o = get('orders', b.id); need(o.st === 'ready', '아직 건넬 수 없는 주문이에요'); o.st = 'done'; put('orders', o); },
  orderNo(u, b) { const o = get('orders', b.id); need(!['done', 'cancel'].includes(o.st), '이미 끝난 주문이에요'); need(!(o.method === 'credit' && o.st === 'ready'), '승인한 외상은 장부에서 정리한 뒤 물건을 건네 주세요'); o.st = 'cancel'; restock(o); put('orders', o); list('errands').filter(e => e.order === o.id && ['open', 'taken'].includes(e.st)).forEach(e => { e.st = 'cancel'; put('errands', e); }); },
  debtPaid(u, b) { const d = get('debts', b.id); need(d.to === 'store' && ['on', 'sent'].includes(d.st), '처리할 수 없어요'); d.st = 'done'; put('debts', d); },
  settings(u, b) { const S = store(), t = { ...S }; setAcc(t, b); t.open = !!b.open; t.credit = !!b.credit; t.limit = int(b.limit, 0, 100000, '외상 한도를 확인해 주세요'); t.notice = opt(b.notice, 100); t.slots = String(b.slots || '').split('\n').map(x => x.trim().slice(0, 20)).filter(Boolean).slice(0, 12); need(t.slots.length, '받을 시간을 하나 이상 적어 주세요'); put('settings', t); },
  judge(u, b) { const p = get('posts', b.id); if (b.del) { if (b.ban) { const w = db.users.get(p.u); if (w && w.role === 'student') { w.ban = true; put('users', w); kick(w.id); } } del('posts', p.id); } else { p.ok = true; p.hid = false; put('posts', p); } },
  ban(u, b) { const w = get('users', b.id); need(w.role === 'student', '관리자는 정지할 수 없어요'); w.ban = !w.ban; put('users', w); if (w.ban) kick(w.id); },
  async reset(u, b) { const w = get('users', b.id); need(w.role === 'student', '학생만 초기화할 수 있어요'); const pw = crypto.randomBytes(5).toString('hex'); w.salt = uid(); w.hash = await scrypt(pw, w.salt); put('users', w); kick(w.id); return { pw }; },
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
  async join(b, ip) {
    limit('join' + ip, 400, 36e5); const own = same(String(b.code || '').trim(), OWNER_CODE); if (!own && !same(String(b.code || '').trim(), db.settings.get('join').code)) { limit('badcode' + ip, 60, 36e5); throw new Bad('가입 코드가 맞지 않아요'); }
    const no = str(b.no, 20, '학번을 적어 주세요'), name = str(b.name, 10, '이름을 적어 주세요'), pw = String(b.pw || '');
    need(/^[\w가-힣-]+$/.test(no), '학번을 확인해 주세요'); need(/^[가-힣a-zA-Z ]+$/.test(name), '이름을 확인해 주세요'); need(pw.length >= 8 && pw.length <= 100, '비밀번호는 8자 이상이어야 해요');
    need(!pending.has(no) && !list('users').some(x => x.no === no), '이미 가입한 학번이에요', 409); pending.add(no);
    try { const salt = uid(), hash = await scrypt(pw, salt); return login(put('users', { id: uid(), no, name, salt, hash, role: own ? 'owner' : 'student', at: Date.now() })); } finally { pending.delete(no); }
  },
  async login(b, ip) {
    const no = opt(b.no, 20); limit('login' + ip, 600, 6e5); limit('login:' + no, 8, 6e5);
    const u = list('users').find(x => x.no === no), h = await scrypt(String(b.pw || '').slice(0, 100), u?.salt || 'x'); need(u && h === u.hash, '학번이나 비밀번호가 맞지 않아요', 401); need(!u.ban, '이용이 정지된 계정이에요. 매점에 문의해 주세요', 403); hits.delete('login:' + no); return login(u);
  }
};

/* ---------- 웹 서버 ---------- */
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', woff2: 'font/woff2', png: 'image/png', json: 'application/manifest+json' };
const STATIC = Object.fromEntries([['/', 'index.html'], ['/app.js', 'app.js'], ['/font.woff2', 'font.woff2'], ['/icon.png', 'icon.png'], ['/manifest.json', 'manifest.json']].map(([u, f]) => { const d = fs.readFileSync(path.join(__dirname, f)); return [u, { d, t: TYPES[f.split('.').pop()], e: `"${sha(d).slice(0, 16)}"` }]; }));
const HEAD = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Strict-Transport-Security': 'max-age=31536000', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
const body = r => new Promise((ok, no) => { let n = 0; const a = []; r.on('data', c => { n += c.length; if (n > 6e5) { no(new Bad('보내는 내용이 너무 커요', 413)); r.pause(); } else a.push(c); }); r.on('end', () => { try { const j = JSON.parse(Buffer.concat(a).toString() || '{}'); ok(j && typeof j === 'object' ? j : {}); } catch { no(new Bad('잘못된 요청이에요')); } }); r.on('error', no); });
const own = (o, k) => typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : null;
const app = http.createServer(async (q, r) => {
  const send = (s, o) => { r.writeHead(s, { ...HEAD, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(s === 413 ? { Connection: 'close' } : {}) }); r.end(JSON.stringify(o)); };
  try {
    const url = new URL(q.url, 'http://x'), f = own(STATIC, url.pathname);
    if (f && q.method === 'GET') { const h = { ...HEAD, 'Content-Type': f.t, ETag: f.e, 'Cache-Control': url.pathname === '/font.woff2' ? 'public, max-age=2592000' : 'no-cache' }; if (q.headers['if-none-match'] === f.e) { r.writeHead(304, h); return r.end(); } r.writeHead(200, h); return r.end(f.d); }
    if (url.pathname === '/health') return send(200, { ok: true });
    if (url.pathname.startsWith('/photo/')) { const p = db.photos.get(url.pathname.slice(7)); if (!p) return send(404, { error: '사진이 없어요' }); const m = /^data:([^;]+);base64,(.+)$/.exec(p.d); r.writeHead(200, { ...HEAD, 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable' }); return r.end(Buffer.from(m[2], 'base64')); }
    if (q.method !== 'POST' || !['/api/do', '/api/sync', '/api/guest'].includes(url.pathname)) return send(404, { error: '없는 주소예요' });
    const b = await body(q), ip = String(q.headers['x-forwarded-for'] || q.socket.remoteAddress).split(',')[0].trim();
    if (url.pathname === '/api/guest') { const fn = need(own(guest, b.a), '없는 기능이에요', 404), x = await fn(b, ip); await flush(); return send(200, x); }
    const sid = sha(String(q.headers.authorization || '').replace(/^Bearer /, '')), s = db.sessions.get(sid), u = s && Date.now() - s.at < 90 * 864e5 && db.users.get(s.u);
    if (!u || u.ban) return send(401, { error: '다시 로그인해 주세요' });
    if (url.pathname === '/api/sync') return send(200, b.rev === rev ? { same: 1 } : view(u));
    const fn = need(own(common, b.a) || own(u.role === 'owner' ? owner : student, b.a), '없는 기능이에요', 404);
    const x = await fn(u, b, sid) || {}; await flush(); send(200, { ...x, view: db.sessions.has(sid) ? view(u) : null });
  } catch (e) { if (dirty.size) await flush(); if (e instanceof Bad) send(e.s, { error: e.message }); else { console.error(e); if (!r.headersSent) send(500, { error: '서버에 문제가 생겼어요. 잠시 뒤에 다시 해 주세요' }); } }
});
// 30분 동안 송금하지 않은 주문은 자동 취소하고 재고를 되돌림. 오래된 기록 정리.
const sweep = () => { const t = Date.now(); list('orders').filter(o => o.st === 'pay' && t - o.at > 18e5).forEach(o => { o.st = 'cancel'; restock(o); put('orders', o); }); list('sessions').filter(s => t - s.at > 90 * 864e5).forEach(s => del('sessions', s.id)); for (const [k, a] of hits) if (t - a.at(-1) > 36e5) hits.delete(k); flush(); };
load().then(() => { app.listen(PORT, () => console.log('매점콕 서버 시작', PORT)); setInterval(sweep, 6e4); }).catch(e => { console.error('시작 실패', e.message); process.exit(1); });
