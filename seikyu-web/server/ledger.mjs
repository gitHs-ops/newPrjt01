import { check, isoMonth, period, today, addMonths, fromNum, toNum, METHODS } from './domain.mjs';
import { rows, one, audit, JOURNAL_CLOSE, AUTO_CLOSE, cycleMonth, cycleRange } from './db.mjs';
import { listShipments, listInvoices, listReceipts } from './sales.mjs';
import { listPayments, listExpenses, listPurchases, listInventory } from './payables.mjs';
import { MASTERS, list as listMaster, exportRows } from './masters.mjs';
import { companyPeriod } from './period.mjs';

export const PATTERNS = { A01: '売掛金計上（請求）', B01: '入金消込', C01: '在庫計上', D01: '定時請求（買掛金）', E01: '小口現金', F01: '支払', G03: '小口現金補充' };
const monthEnd = m => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);

export async function listJournals(c, q = {}) {
  const w = [], args = [];
  if (q.month) { isoMonth(q.month); const r = cycleRange(q.month); w.push('e.journal_date BETWEEN ? AND ?'); args.push(r.from, r.to); }   // 会計月（前月21日〜当月20日。2026-11-27）
  if (q.pattern) { w.push('e.pattern_code=?'); args.push(q.pattern); }
  const es = await rows(c, `SELECT e.* FROM journal_entry e ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY e.journal_date DESC, e.journal_id DESC LIMIT 2000`, args);
  const ls = es.length ? await rows(c, `SELECT l.*, a.account_name, s.sub_name, cu.customers_name, v.vendor_name FROM journal_line l LEFT JOIN account_subject a ON a.account_code=l.account_code
    LEFT JOIN account_subsubject s ON s.account_code=l.account_code AND s.sub_code=l.sub_code LEFT JOIN client_m cu ON cu.customers_cd=l.customers_cd LEFT JOIN vendor v ON v.vendor_id=l.vendor_id
    WHERE l.journal_id IN (${es.map(() => '?').join(',')}) ORDER BY l.journal_id, l.line_no`, es.map(e => e.journal_id)) : [];
  return es.map(e => {
    const lines = ls.filter(l => l.journal_id === e.journal_id).map(l => ({ no: l.line_no, side: l.side, account: l.account_code, accountName: l.account_name, sub: l.sub_code || '', subName: l.sub_name || '', dept: l.department_code || '', tax: l.source_tax_code || '', amount: Number(l.amount), partner: l.customers_name || l.vendor_name || '' }));
    return { id: e.journal_id, date: e.journal_date, pattern: e.pattern_code, patternName: PATTERNS[e.pattern_code] || '', source: e.source_type, sourceId: e.source_id, revision: e.posting_revision, reversalOf: e.reversal_of, status: e.status,
      total: lines.filter(l => l.side === 'D').reduce((n, l) => n + l.amount, 0), lines };
  });
}
export async function trialBalance(c, month) {
  isoMonth(month);
  const rs = await rows(c, `SELECT l.account_code, a.account_name, SUM(CASE WHEN l.side='D' THEN l.amount ELSE 0 END) dr, SUM(CASE WHEN l.side='C' THEN l.amount ELSE 0 END) cr
    FROM journal_line l JOIN journal_entry e ON e.journal_id=l.journal_id LEFT JOIN account_subject a ON a.account_code=l.account_code WHERE e.journal_date BETWEEN ? AND ? GROUP BY l.account_code, a.account_name ORDER BY l.account_code`, [cycleRange(month).from, cycleRange(month).to]);   // 会計月（2026-11-27）
  return rs.map(r => ({ account: r.account_code, name: r.account_name, debit: Number(r.dr), credit: Number(r.cr) }));
}

// ---------- 月次確定 ----------
// 更新区分（10/26 打合せ・現行の月次更新）：'2' 仮更新＝各月の伝票終了（後の月から順に解除して追加修正できる）、'1' 年次更新＝決算後の更新（決算月で実行し、その年度の 12 か月を年次更新済みにする。解除できない）
export const CLOSE_KINDS = { 1: '年次更新', 2: '仮更新' };
const fyMonths = (month, cm) => { const out = []; for (let i = 11; i >= 0; i--) out.push(addMonths(month, -i)); return out; };   // 決算月を最後とする 12 か月
export async function periods(c) {
  const closed = await rows(c, 'SELECT * FROM app_period_close ORDER BY period DESC');
  const cm = (await companyPeriod(c)).closingMonth;
  // 自動仕訳別確定の状態（月次確定履歴照会の 売掛金計上・在庫計上・定時請求・小口現金出納分 の列。2026-11-27 ユーザー指示）
  const jc = await rows(c, 'SELECT period, pattern, closed_at, closed_by FROM app_journal_close');
  const now = cycleMonth(today()), list = [];   // 会計月（2026-11-27）
  for (let i = -6; i <= 0; i++) { const m = addMonths(now, i); const r = closed.find(x => x.period === m); list.push({ month: m, ...cycleRange(m), closed: !!r, kind: r ? r.kind || '2' : '', kindName: r ? CLOSE_KINDS[r.kind || '2'] : '', closedAt: r?.closed_at || '', closedBy: r?.closed_by || '', fiscalEnd: Number(m.slice(5, 7)) === cm }); }
  for (const x of list) {
    x.journals = Object.fromEntries(Object.keys(JOURNAL_CLOSE).map(k => [k, jc.some(r => r.period === x.month && r.pattern === k)]));
    // 自動仕訳 4 種がすべて確定済みならその月は確定済（状態・確定日時は 4 種のうち最後に確定したもの。2026-11-27 ユーザー指示：月全体の月次確定は打合せに無い）
    const js = jc.filter(r => r.period === x.month && JOURNAL_CLOSE[r.pattern]).sort((a, b) => String(a.closed_at).localeCompare(String(b.closed_at)));
    x.allJournals = Object.values(x.journals).every(Boolean); if (x.allJournals) { x.journalsAt = js.at(-1)?.closed_at || ''; x.journalsBy = js.at(-1)?.closed_by || ''; }
  }
  return { months: list.reverse(), closed: closed.map(r => r.period), closingMonth: cm, journalNames: JOURNAL_CLOSE };
}
// 確定前チェック：得意先ごとの締日までの未請求出荷（掛売）と、未発行の請求書
export async function closeCheckDetail(c, month) {
  isoMonth(month); const { from: start, to: end } = cycleRange(month), unbilled = [];   // 会計月（前月21日〜当月20日。2026-11-27）
  const custs = await rows(c, "SELECT customers_cd, customers_name, deadline FROM client_m WHERE delete_f<>'1'");
  for (const cu of custs) {
    const { end: cl } = period(month, Number(cu.deadline) || 31), limit = cl < end ? cl : end;
    const r = await one(c, "SELECT COUNT(*) n FROM sales_trn WHERE customers_cd=? AND process_status='0' AND payment_method_cd=2 AND sales_date BETWEEN ? AND ?", [cu.customers_cd, toNum(start), toNum(limit)]);
    if (Number(r.n)) unbilled.push({ customer: cu.customers_cd, name: cu.customers_name, closing: limit, count: Number(r.n) });
  }
  // 未発行の請求書は件数だけでなく明細（締日・得意先・現場・金額）も返す（確定前チェックの［詳細］。2026-11-21 ユーザー指示）
  const draftList = (await rows(c, `SELECT h.invoice_id, h.closing_date, h.customers_cd, c.customers_name, h.field_cd, h.field_suffix, f.field_name1, h.money, h.consumption_tax
    FROM billing_head h LEFT JOIN client_m c ON c.customers_cd=h.customers_cd LEFT JOIN field_name_m f ON f.customers_cd=h.customers_cd AND f.field_cd=h.field_cd AND f.field_suffix=h.field_suffix
    WHERE h.closing_date BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM invoice_issue i WHERE i.invoice_id=h.invoice_id) ORDER BY h.closing_date, h.customers_cd, h.field_cd, h.field_suffix`, [toNum(start), toNum(end)]))
    .map(r => ({ id: Number(r.invoice_id), closing: fromNum(r.closing_date), customer: r.customers_cd, name: r.customers_name || '', field: r.field_cd + (r.field_suffix ? '-' + r.field_suffix : ''), fieldName: r.field_name1 || '', amount: Number(r.money || 0) + Number(r.consumption_tax || 0) }));
  return { month, unbilled, unbilledCount: unbilled.reduce((n, r) => n + r.count, 0), drafts: draftList.length, draftList };
}
export async function closeCheck(c, month) {
  const d = await closeCheckDetail(c, month);
  return [...d.unbilled.map(r => `${r.name}: ${r.closing}締の未請求出荷 ${r.count}件`), ...(d.drafts ? [`未発行の請求書 ${d.drafts}件`] : [])];
}
export async function closeMonth(c, ctx, { month, force, kind = '2' }) {
  isoMonth(month, '確定月'); check(month <= cycleMonth(today()), '未来の月は確定できません');
  kind = String(kind || '2'); check(CLOSE_KINDS[kind], '更新区分は 1（年次更新）か 2（仮更新）です');
  const cur = await one(c, 'SELECT * FROM app_period_close WHERE period=? FOR UPDATE', [month]);
  if (kind === '1') {
    const cm = (await companyPeriod(c)).closingMonth;
    check(Number(month.slice(5, 7)) === cm, `年次更新は決算月（${cm}月）で実行してください`);
    check(cur?.kind !== '1', 'すでに年次更新済みです');
    const ms = fyMonths(month, cm), done = new Set((await rows(c, `SELECT period FROM app_period_close WHERE period IN (${ms.map(() => '?').join(',')})`, ms)).map(r => r.period));
    const missing = ms.filter(m => m !== month && !done.has(m));
    check(!missing.length, `年次更新の前に、年度の各月を仮更新してください（未確定：${missing.join('・')}）`);
    if (!cur) await closeMonth(c, ctx, { month, force, kind: '2' });
    await c.query(`UPDATE app_period_close SET kind='1' WHERE period IN (${ms.map(() => '?').join(',')})`, ms);
    await audit(c, ctx, 'app_period_close', month, 'period.annual', { months: ms });
    return { month, kind: '1', months: ms };
  }
  check(!cur, 'すでに確定済みです');
  const prev = addMonths(month, -1), anyClosed = await one(c, 'SELECT COUNT(*) n FROM app_period_close');
  if (Number(anyClosed.n)) check(await one(c, 'SELECT 1 x FROM app_period_close WHERE period=?', [prev]), `前月 ${prev} を先に確定してください`);
  // 未請求・未発行が残っていても、管理者が明示した場合（force）は確定できる（テスト・移行データ用）。操作履歴に件数を残す
  const d = await closeCheckDetail(c, month), open = d.unbilled.length || d.drafts;
  check(!open || force === true, `確定できません：未請求の出荷がある得意先 ${d.unbilled.length}社（${d.unbilledCount}件）${d.drafts ? `・未発行の請求書 ${d.drafts}件` : ''}。請求を作成・発行するか、「未請求があっても確定する」を選んでください`);
  await c.query("INSERT INTO app_period_close (period, closed_at, closed_by, kind) VALUES (?, UTC_TIMESTAMP(6), ?, '2')", [month, ctx.user.login_id]);
  await audit(c, ctx, 'app_period_close', month, 'period.close', open ? { forced: true, unbilledCustomers: d.unbilled.length, unbilledSlips: d.unbilledCount, drafts: d.drafts } : {});
  return { month, kind: '2' };
}
export async function reopenMonth(c, ctx, { month }) {
  isoMonth(month);
  const cur = await one(c, 'SELECT kind FROM app_period_close WHERE period=? FOR UPDATE', [month]);
  check(cur, '確定されていない月です');
  check((cur.kind || '2') !== '1', '年次更新済みの月は解除できません（仮更新の月だけ解除して追加修正できます）');
  check(!(await one(c, 'SELECT 1 x FROM app_period_close WHERE period>? LIMIT 1', [month])), '後の確定月から順に解除してください');
  await c.query('DELETE FROM app_period_close WHERE period=?', [month]);
  await audit(c, ctx, 'app_period_close', month, 'period.reopen', {});
  return { month };
}

// ---------- 仕訳別確定（2026-11-26 ユーザー指示）----------
// 月次確定（月全体）とは別に、自動仕訳 4 種（入金・支払内訳は対象外）ごとに月を確定する。確定した仕訳を作る業務（例 D01＝定時請求の登録・修正・取消・定時請求計上）はその月の日付で止まる
export async function journalCloses(c, month) {
  isoMonth(month, '月');
  const mc = await one(c, 'SELECT closed_at, closed_by FROM app_period_close WHERE period=?', [month]);
  const rs = await rows(c, 'SELECT pattern, closed_at, closed_by FROM app_journal_close WHERE period=?', [month]);
  const lk = await one(c, 'SELECT linked_at, linked_by FROM app_acct_link WHERE month=?', [month]);   // 取込完了済みの月は 確定・解除 できない（2026-11-29 ユーザー指示）
  return { month, monthClosed: mc ? { at: mc.closed_at, by: mc.closed_by } : null, linked: lk ? { at: lk.linked_at, by: lk.linked_by } : null,
    items: Object.entries(JOURNAL_CLOSE).map(([pattern, name]) => { const r = rs.find(x => x.pattern === pattern); return { pattern, name: `${name}自動仕訳`, auto: AUTO_CLOSE[pattern] || '', closed: !!r, closedAt: r?.closed_at || '', closedBy: r?.closed_by || '' }; }) };
}
export async function closeJournal(c, ctx, { month, pattern }) {
  isoMonth(month, '月'); check(JOURNAL_CLOSE[pattern], '仕訳の種類が不正です'); check(month <= cycleMonth(today()), '未来の月は確定できません');
  check(!(await one(c, 'SELECT 1 x FROM app_acct_link WHERE month=?', [month])), `${month} は取込完了済み（会計連携済み）です`);
  check(!AUTO_CLOSE[pattern], `${JOURNAL_CLOSE[pattern]}自動仕訳は${AUTO_CLOSE[pattern]}の［実行］で自動的に確定します（手で確定はできません）`);
  check(!(await one(c, 'SELECT 1 x FROM app_period_close WHERE period=?', [month])), `${month} は月次確定済みです（すべての仕訳が確定しています）`);
  check(!(await one(c, 'SELECT 1 x FROM app_journal_close WHERE period=? AND pattern=? FOR UPDATE', [month, pattern])), 'すでに確定済みです');
  await c.query('INSERT INTO app_journal_close (period, pattern, closed_at, closed_by) VALUES (?, ?, UTC_TIMESTAMP(6), ?)', [month, pattern, ctx.user.login_id]);
  await audit(c, ctx, 'app_journal_close', `${month}:${pattern}`, 'journal.close', { month, pattern, name: JOURNAL_CLOSE[pattern] });
  return journalCloses(c, month);
}
export async function reopenJournal(c, ctx, { month, pattern }) {
  isoMonth(month, '月'); check(JOURNAL_CLOSE[pattern], '仕訳の種類が不正です');
  check(!(await one(c, 'SELECT 1 x FROM app_period_close WHERE period=?', [month])), `${month} は月次確定済みです。先に月次確定を解除してください`);
  check(await one(c, 'SELECT 1 x FROM app_journal_close WHERE period=? AND pattern=? FOR UPDATE', [month, pattern]), '確定されていません');
  check(!(await one(c, 'SELECT 1 x FROM app_acct_link WHERE month=?', [month])), `${month} は取込完了済み（会計連携済み）のため解除できません`);   // 2026-11-29 ユーザー指示
  await c.query('DELETE FROM app_journal_close WHERE period=? AND pattern=?', [month, pattern]);
  await audit(c, ctx, 'app_journal_close', `${month}:${pattern}`, 'journal.reopen', { month, pattern, name: JOURNAL_CLOSE[pattern] });
  return journalCloses(c, month);
}

// ---------- ダッシュボード・残高 ----------
const AR_PAID = "(SELECT COALESCE(SUM(a.amount),0) FROM receipt_allocation a JOIN receipt r ON r.receipt_id=a.receipt_id AND r.status='POSTED' WHERE a.customers_cd=c.customers_cd)";
export async function arReport(c) {
  const rs = await rows(c, `SELECT c.customers_cd, c.customers_name, c.deadline, c.delete_f,
    (SELECT COALESCE(SUM(amount),0) FROM opening_balance o WHERE o.customers_cd=c.customers_cd AND o.balance_kind='AR') opening,
    (SELECT COALESCE(SUM(money+consumption_tax),0) FROM billing_head h WHERE h.customers_cd=c.customers_cd) billed, ${AR_PAID} received,
    (SELECT COALESCE(SUM(money),0) FROM sales_trn s WHERE s.customers_cd=c.customers_cd AND s.process_status='0' AND s.payment_method_cd=2) unbilled
    FROM client_m c ORDER BY c.customers_cd`);
  const inv = await listInvoices(c, { status: 'open' });
  return rs.map(r => ({ customer: r.customers_cd, name: r.customers_name, closing: Number(r.deadline), active: r.delete_f !== '1', opening: Number(r.opening), billed: Number(r.billed), received: Number(r.received), unbilled: Number(r.unbilled),
    balance: Number(r.opening) + Number(r.billed) - Number(r.received), overdue: inv.filter(i => i.customer === r.customers_cd && i.overdue).reduce((n, i) => n + i.balance, 0) }))
    .filter(r => r.active || r.balance || r.billed);
}
export async function apReport(c) {
  const rs = await rows(c, `SELECT v.vendor_id, v.vendor_code, v.vendor_name, v.active,
    (SELECT COALESCE(SUM(gross_amount),0) FROM expense_document d WHERE d.vendor_id=v.vendor_id AND d.expense_kind='PAYABLE' AND d.status='POSTED') billed,
    (SELECT COALESCE(SUM(a.amount),0) FROM payment_allocation a JOIN payment p ON p.payment_id=a.payment_id AND p.status='POSTED' WHERE p.vendor_id=v.vendor_id) paid
    FROM vendor v ORDER BY v.vendor_code`);
  return rs.map(r => ({ vendor: r.vendor_code, name: r.vendor_name, active: !!r.active, billed: Number(r.billed), paid: Number(r.paid), balance: Number(r.billed) - Number(r.paid) })).filter(r => r.active || r.balance);
}
export async function dashboard(c) {
  const now = today(), month = cycleMonth(now), months = Array.from({ length: 6 }, (_, i) => addMonths(month, i - 5));   // 会計月（2026-11-27）
  const sum = async (sql, args) => Number(Object.values(await one(c, sql, args))[0] || 0);
  const salesMonth = await sum('SELECT COALESCE(SUM(money),0) FROM sales_trn WHERE sales_date BETWEEN ? AND ?', [toNum(cycleRange(month).from), toNum(cycleRange(month).to)]);
  const unbilled = await one(c, "SELECT COUNT(*) n, COALESCE(SUM(money),0) v FROM sales_trn WHERE process_status='0' AND payment_method_cd=2");
  const receivedMonth = await sum("SELECT COALESCE(SUM(received_amount),0) FROM receipt WHERE status='POSTED' AND receipt_date BETWEEN ? AND ?", [cycleRange(month).from, cycleRange(month).to]);
  const ar = await arReport(c), ap = await apReport(c), inv = await listInvoices(c, {});
  const trend = [];
  for (const m of months) trend.push({ month: m,
    sales: await sum('SELECT COALESCE(SUM(money+consumption_tax),0) FROM sales_trn WHERE sales_date BETWEEN ? AND ?', [toNum(cycleRange(m).from), toNum(cycleRange(m).to)]),
    received: await sum("SELECT COALESCE(SUM(settlement_amount),0) FROM receipt WHERE status='POSTED' AND receipt_date BETWEEN ? AND ?", [cycleRange(m).from, cycleRange(m).to]) });
  const dueSoon = (await listExpenses(c, { kind: 'PAYABLE', open: true })).filter(e => e.due && e.due <= addDays(now, 14)).sort((a, b) => a.due.localeCompare(b.due));
  const recent = await rows(c, 'SELECT occurred_at, actor_id, action, entity_type, entity_id FROM audit_event ORDER BY audit_id DESC LIMIT 8');
  return {
    month, kpi: { salesMonth, unbilledCount: Number(unbilled.n), unbilledAmount: Number(unbilled.v), arBalance: ar.reduce((n, r) => n + r.balance, 0), receivedMonth, apBalance: ap.reduce((n, r) => n + r.balance, 0) },
    trend, draftInvoices: inv.filter(i => i.status === 'draft').length, overdue: inv.filter(i => i.overdue).slice(0, 8), dueSoon: dueSoon.slice(0, 8), recent,
  };
}
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// ---------- 操作履歴・移行状況 ----------
// 対象の ID は小文字の別名 ref（PostgreSQL では entityId が entityid になり画面で undefined と出ていた、2026-11-07）
export async function auditLog(c, q = {}) {
  const w = [], args = [];
  if (q.entity) { w.push('entity_type=?'); args.push(q.entity); }
  if (q.actor) { w.push('actor_id=?'); args.push(q.actor); }
  return (await rows(c, `SELECT audit_id id, occurred_at at, actor_id actor, entity_type entity, entity_id ref, action, change_summary summary FROM audit_event ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY audit_id DESC LIMIT 300`, args));
}
export const TABLES = {
  billing_closing_inf: ['請求締状況', '使用'], billing_detail: ['請求明細', '使用'], billing_head: ['請求ヘッダ', '使用'], card_sales: ['カード売上', '未使用（Q16）'], card_sales_dtl: ['カード売上明細', '未使用（Q16）'],
  client_m: ['得意先', '使用'], code_m: ['コード（銀行・納入区分・単位・税率・天候・設定）', '使用'], company_info_m: ['自社情報', '使用'], delivery_m: ['納入先', '未使用'], field_name_m: ['現場', '使用'], genka_m: ['原価', '使用（NO25 暫定・原価照会）'],
  item_bunrui_m: ['商品分類', '未使用'], item_m: ['商品', '使用'], menu_role_ts: ['メニュー権限', '使用'], menus: ['メニュー', '使用'], numbering_m: ['採番', '使用'], operator_m: ['担当者', '使用'], roles: ['ロール', '使用'],
  sales_trn: ['売上', '使用'], shipment_edit: ['出荷編集', '未使用'], shipment_plan: ['出荷予定', '使用（推定実装）'], shipment_slip: ['出荷伝票', '使用'], upload_work: ['取込作業', '未使用'], uriage_tanka_m: ['売上単価', '使用'],
  user_role_ts: ['利用者ロール', '使用'], users: ['利用者', '使用'],
  bank_account: ['振込口座', '使用'], vendor: ['業者', '使用'], account_subject: ['勘定科目', '使用'], account_subsubject: ['内訳科目', '使用'], invoice_issue: ['請求書発行履歴', '使用'], receipt: ['入金', '使用'],
  receipt_component: ['入金内訳', '使用'], receipt_allocation: ['入金消込', '使用'], purchase: ['仕入', '使用'], inventory_count: ['在庫計上', '使用'], expense_document: ['経費伝票', '使用'], expense_line: ['経費明細', '使用'],
  payment: ['支払', '使用'], payment_allocation: ['支払配分', '使用'], journal_entry: ['仕訳', '使用'], journal_line: ['仕訳明細', '使用'], opening_balance: ['開始残高', '使用'], audit_event: ['監査ログ', '使用'],
};
export async function coverage(c) {
  const out = [];
  for (const [t, [label, use]] of Object.entries(TABLES)) out.push({ table: t, label, use, origin: Object.keys(TABLES).indexOf(t) < 26 ? '既存定義' : '新規提案', rows: Number((await one(c, `SELECT COUNT(*) n FROM \`${t}\``)).n) });
  return out;
}

// ---------- CSV 出力 ----------
const yn = b => (b ? '1' : '0');
export async function exportCsv(c, kind, q = {}) {
  const month = q.month ? isoMonth(q.month) : undefined;
  switch (kind) {
    case 'shipments': { const l = await listShipments(c, { month: month || today().slice(0, 7) }); return [['売上No', '区分', '訂正元', '出荷日', '得意先CD', '得意先', '現場', '商品CD', '商品', '数量', '単位', '単価', '金額', '処税率', '消費税', '決済', '請求済', '車番', '備考'],
      ...l.map(r => [r.orderNo, r.shipKb === 5 ? '訂正' : '売上', r.originalNo, r.date, r.customer, r.customerName, r.siteName, r.item, r.itemName, r.quantity, r.unit, r.price, r.net, r.taxRate, r.tax, r.methodName, yn(r.billed), r.vehicle, r.remarks])]; }
    case 'invoices': { const l = await listInvoices(c, { month }); return [['請求ID', '請求年月', '締日', '支払期日', '得意先CD', '得意先', '現場', '税抜金額', '消費税', '請求額', '入金済', '残高', '発行回数', '状態'],
      ...l.map(r => [r.id, r.month, r.closing, r.due, r.customer, r.customerName, r.siteName, r.net, r.tax, r.total, r.paid, r.balance, r.issues, r.status])]; }
    case 'receipts': { const l = await listReceipts(c, { month }); return [['入金No', '入金日', '得意先CD', '得意先', '振込', '銀行内訳', '現金', '手形', '手数料', '協力会費等', '預り金充当', '値引', '受領額', '消込額', '状態', '消込請求ID'],
      ...l.map(r => [r.no, r.date, r.customer, r.customerName, r.bank, r.bankCode, r.cash, r.notes, r.fee, r.coop, r.deposit, r.discount, r.received, r.settlement, r.status, r.allocations.map(a => a.invoiceId).join(' ')])]; }
    case 'journals': { const l = (await listJournals(c, { month, pattern: q.pattern })).filter(j => !q.valid || (j.status !== 'REVERSED' && !j.reversalOf)); /* valid＝取消された仕訳と逆仕訳を除く（user01 の CSV。2026-11-21 ユーザー指示） */ return [['仕訳ID', '仕訳日', 'パターン', '元伝票種別', '元伝票ID', '版', '取消元仕訳', '状態', '行', '貸借', '科目', '科目名', '内訳', '部門', '税区分', '金額', '取引先'],
      ...l.flatMap(j => j.lines.map(x => [j.id, j.date, j.pattern, j.source, j.sourceId, j.revision, j.reversalOf || '', j.status, x.no, x.side === 'D' ? '借方' : '貸方', x.account, x.accountName, x.sub, x.dept, x.tax, x.amount, x.partner]))]; }
    case 'trial-balance': { const l = await trialBalance(c, month || cycleMonth(today())); return [['科目', '科目名', '借方', '貸方', '差額(借-貸)'], ...l.map(r => [r.account, r.name, r.debit, r.credit, r.debit - r.credit]),
      ['合計', '', l.reduce((n, r) => n + r.debit, 0), l.reduce((n, r) => n + r.credit, 0), '']]; }
    case 'payments': { const l = await listPayments(c, { month }); return [['支払No', '支払日', '業者CD', '業者', '支払額', '支払元銀行内訳', '振込先銀行', '支店', '種別', '口座番号', '受取人', '状態'],
      ...l.map(r => [r.no, r.date, r.vendor, r.vendorName, r.amount, r.fromBank, r.payee?.bank, r.payee?.branch, r.payee?.type, r.payee?.account, r.payee?.holder, r.status])]; }
    case 'expenses': { const l = await listExpenses(c, { month }); return [['伝票No', '区分', '計上日', '支払予定日', '業者CD', '業者', '科目', '内訳', '部門', '税区分', '金額', '支払済', '残高', '摘要', '状態'],
      ...l.map(r => [r.no, r.kind === 'PAYABLE' ? '定時請求' : '小口現金', r.date, r.due, r.vendor, r.vendorName, r.account, r.sub, r.dept, r.taxCode, r.amount, r.paid, r.balance, r.memo, r.status])]; }
    // 商品仕入は摘要を持たない（現行の入力画面にない。2026-10-29）
    case 'purchases': { const l = await listPurchases(c, { month }); return [['伝票No', '仕入日', '業者CD', '業者', '商品CD', '商品', '数量', '単価', '金額', '税区分'], ...l.map(r => [r.no, r.date, r.vendor, r.vendorName, r.item, r.itemName, r.quantity, r.price, r.net, r.taxCode])]; }
    case 'inventory': { const l = await listInventory(c, { month }); return [['計上月', '商品CD', '商品', '数量', '評価単価', '評価額', '状態'], ...l.map(r => [r.month, r.item, r.itemName, r.quantity, r.price, r.value, r.status])]; }
    case 'ar': { const l = await arReport(c); return [['得意先CD', '得意先', '締日', '開始残高', '請求累計', '入金累計', '売掛残高', '期日超過', '未請求(税抜)'], ...l.map(r => [r.customer, r.name, r.closing, r.opening, r.billed, r.received, r.balance, r.overdue, r.unbilled])]; }
    case 'ap': { const l = await apReport(c); return [['業者CD', '業者', '計上累計', '支払累計', '未払残高'], ...l.map(r => [r.vendor, r.name, r.billed, r.paid, r.balance])]; }
    default: {
      const m = kind.startsWith('master-') && MASTERS[kind.slice(7)]; check(m, '出力対象が不正です');
      return exportRows(m, await listMaster(c, kind.slice(7)));
    }
  }
}
export { METHODS, fromNum };
