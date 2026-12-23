// Checks for suitescript/bsg_inventory_count_sl.js that run outside NetSuite.
//
//   node suitescript/tests/inventory_count.test.js
//
// The Suitelet is one file: server code in a define() and the browser script
// in a String.raw template. Neither can be imported, so each check lifts the
// functions it needs out of the source by name and runs them against stubs.
// Every case here is a bug that was found by review and fixed; the comment on
// each says what went wrong.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, '..', 'bsg_inventory_count_sl.js'), 'utf8');
const m = /var CLIENT_JS = String\.raw`([\s\S]*?)`;\r?\n/.exec(src);
assert(m, 'client script found');
const client = m[1];

function fn(source, name) {
    const start = source.search(new RegExp('^    function ' + name + '[(]', 'm'));
    assert(start >= 0, 'function ' + name + ' not found');
    return source.slice(start, source.indexOf('\n    }', start) + 6);
}
const round4 = n => Math.round(Number(n) * 10000) / 10000;
const posInt = v => { const n = parseInt(v, 10); return isFinite(n) && n > 0 ? n : null; };
const tick = () => new Promise(r => setImmediate(r));
let passed = 0;
function ok(name) { passed++; console.log('ok  ' + name); }

(async () => {
    // node --check does not look inside the template literal.
    assert(!/\$\{/.test(client), 'no ${ } in the client script');
    new vm.Script(client, { filename: 'client.js' });
    ok('client script parses');

    // Ticked orders past the 30th were dropped on save.
    {
        const ctx = { round4, out: null };
        vm.runInNewContext('var ORDERS_MAX = ' + /var ORDERS_MAX = (\d+);/.exec(src)[1] + ';\n' + fn(src, 'cleanRef') + '\n' + fn(src, 'cleanOrders') + '\nout = cleanOrders;', ctx);
        const many = Array.from({ length: 45 }, (_, i) => ({ ref: 'SO' + i, qty: 2 }));
        assert.strictEqual(ctx.out(many).length, 45);
        ok('a line keeps every ticked order');
    }

    // Count tab: the Qty box is the shelf. Showing the total there added the
    // ticked units again on every Enter / Update.
    {
        const ctx = { round4, Number, state: { sheet: {}, order: [] }, Date, out: null,
            ensureLine: it => (ctx.state.sheet[it.id] = ctx.state.sheet[it.id] || { id: it.id, count: 0, orders: [] }),
            stamp() {}, saveSheet() {}, updateBadge() {} };
        vm.runInNewContext(['ordersTotal', 'shelfOf', 'setCount'].map(n => fn(client, n)).join('\n') + '\nout = { shelfOf: shelfOf, setCount: setCount };', ctx);
        const item = { id: '7' };
        ctx.out.setCount(item, 10);
        ctx.state.sheet['7'].orders.push({ ref: 'SO1', qty: 5 });
        ctx.state.sheet['7'].count = 15;
        const shown = ctx.out.shelfOf(ctx.state.sheet['7']);        // what the box must hold
        assert.strictEqual(shown, 10);
        ctx.out.setCount(item, shown); ctx.out.setCount(item, ctx.out.shelfOf(ctx.state.sheet['7']));
        assert.strictEqual(ctx.state.sheet['7'].count, 15, 're-committing an unchanged row changes nothing');
        assert(/value: line \? fmt\(shelfOf\(line\)\) : ''/.test(fn(client, 'resultRow')), 'the Qty box is filled with the shelf');
        ok('re-committing a row with ticked orders does not inflate it');
    }

    // Sheet tab: a total below the ticked units was sent as a negative shelf.
    assert(/if \(c === null \|\| tooLow\(c\)\) \{ return; \}/.test(fn(client, 'sheetRow')), 'sheet total floor');
    ok('a sheet total cannot go below the ticked units');

    // reconcile() against a snapshot older than the last save or delete.
    {
        const world = () => {
            let answer;
            const ctx = { SHARED: true, BOOT: { multiLoc: false, user: 'T' }, round4, Date, JSON, Object, Number,
                state: { loc: '', device: 'dev12345', view: 'search', order: [], sheet: {} },
                sync: { dirty: {}, removed: {}, pulling: false, savedAt: {}, goneAt: {}, lastOk: 1, status: 'idle', error: '' },
                apiGet: () => new Promise(r => { answer = r; }),
                shelfOf: l => round4((l.count || 0) - (l.orders || []).reduce((a, o) => a + o.qty, 0)),
                ordersTotal: l => (l.orders || []).reduce((a, o) => a + o.qty, 0),
                removeLocal(id) { delete ctx.state.sheet[id]; ctx.state.order = ctx.state.order.filter(x => x !== id); },
                ensureLine(it) { const l = ctx.state.sheet[it.id] = { id: it.id, count: 0, orders: [] }; ctx.state.order.push(it.id); return l; },
                saveSheet() {}, updateBadge() {}, scheduleSync() {}, paintSync() {}, render() {}, beat() {}, finished: () => ({ done: false }), setFinished() {},
                pendingCount: () => Object.keys(ctx.sync.dirty).length + Object.keys(ctx.sync.removed).length };
            vm.runInNewContext(fn(client, 'reconcile'), ctx);
            return { ctx, answer: async v => { answer(v); await tick(); } };
        };
        let w = world();
        w.ctx.state.sheet['7'] = { id: '7', count: 5, orders: [], synced: true }; w.ctx.state.order = ['7'];
        w.ctx.reconcile(); w.ctx.sync.savedAt['7'] = Date.now() + 5;
        await w.answer({ ok: true, lines: [] });
        assert(w.ctx.state.sheet['7'], 'a line saved after the snapshot stays');
        w = world();
        w.ctx.state.sheet['8'] = { id: '8', count: 5, orders: [], synced: true }; w.ctx.state.order = ['8'];
        w.ctx.sync.savedAt['8'] = Date.now() - 60000;
        w.ctx.reconcile(); await w.answer({ ok: true, lines: [] });
        assert(!w.ctx.state.sheet['8'], 'a posted line still leaves');
        w = world();
        w.ctx.reconcile(); w.ctx.sync.goneAt['9'] = Date.now() + 5;
        await w.answer({ ok: true, lines: [{ item: '9', name: 'X', shelf: 3, orders: [] }] });
        assert(!w.ctx.state.sheet['9'], 'a line just removed does not come back');
        ok('reconcile does not act on a stale snapshot');
    }

    // A rejected fetch froze the caller for good.
    {
        const ctx = { API: '/x', encodeURIComponent, JSON, Object, parseJson: t => JSON.parse(t), fetch: () => Promise.reject(new TypeError('Failed to fetch')), out: null };
        vm.runInNewContext('var reqSeq = 0;\n' + ['apiGet', 'unreachable', 'apiPost'].map(n => fn(client, n)).join('\n') + '\nout = { g: apiGet, p: apiPost };', ctx);
        const g = await ctx.out.g('mine', {}), p = await ctx.out.p('sync', {});
        assert(g.ok === false && g.offline && p.ok === false);
        ok('a lost connection comes back as an answer');
    }

    // Full count: reset lines.
    {
        const ctx = { round4, posInt, Array, String, isFinite, parseFloat, cleanOrders: r => (r || []), cleanName: v => String(v || ''), idList: r => (r || []).map(String), out: null };
        vm.runInNewContext(fn(src, 'normalizeLines') + '\n' + fn(src, 'lineMemo') + '\nout = { n: normalizeLines, memo: lineMemo };', ctx);
        let L = ctx.out.n([{ item: 5, count: 99, reset: true }]);
        assert(L[0].reset === true && L[0].count === 0, 'a reset is always 0');
        L = ctx.out.n([{ item: 5, reset: true }, { item: 5, count: 7, ids: ['11'] }]);
        assert(L.length === 1 && L[0].count === 7 && !L[0].reset, 'a real count beats a reset');
        assert(!ctx.out.n([{ item: 5, count: 3, reset: 'true' }])[0].reset, 'only a literal true resets');
        assert.strictEqual(ctx.out.memo({ reset: true, onhand: 12 }), 'Not counted in full count; on hand 12; reset to 0');
        const body = fn(src, 'submitCount');
        assert(/var shared = resets\.length > 0 \|\|/.test(body) && /l\.reset && justPosted\.items\[l\.item\]/.test(body), 'resets are re-checked on the server');
        ok('full count reset lines');
    }

    // Full count: who is on the reset list, and what is named but left alone.
    {
        const stock = [{ id: '1', name: 'A', onhand: 5 }, { id: '2', name: 'B', onhand: 9 }, { id: '3', name: 'C', onhand: 4 },
            { id: '4', name: 'D', onhand: -3 }, { id: '5', name: 'E', onhand: 2, blocked: 'serialized' }];
        const ctx = { CONFIG: { SHARED_FIELDS: { posted: 'p', item: 'i' }, FULL_COUNT_RECENT_DAYS: 2, EXPORT_MAX_ROWS: 20000, ITEM_TYPES: ['InvtPart'] },
            requireShared() {}, canSubmit: () => true, multiLocation: () => true, posInt, sharedLocFilter: f => f, String, parseFloat,
            sharedRows: f => (f[0][2] === 'F' ? [{ item: '2' }] : [{ item: '3' }]),
            qtyField: () => 'locationquantityonhand', isDead: () => false, baseFilters: () => [], itemSpec: f => ({ filters: f }),
            search: { Type: { ITEM: 'item' } }, log: { audit() {} }, userErr: e => String(e),
            withSearch: (t, build, run) => {
                const spec = build(), inactive = JSON.stringify(spec.filters).indexOf('"isinactive","is","T"') >= 0;
                return run({ runPaged: () => ({ pageRanges: [0], fetch: () => ({ data: stock }) }),
                    run: () => ({ each: cb => { if (inactive) { cb({ id: '77', getValue: k => (k === 'itemid' ? 'OLD-ITEM' : '6') }); } } }) });
            },
            rowToItem: r => r, naturalItemOrder: a => a, Date, format: { format: () => '12/16/2026', Type: { DATE: 'date' } }, out: null };
        vm.runInNewContext(fn(src, 'recentlyPosted') + '\n' + fn(src, 'uncountedItems') + '\nout = uncountedItems;', ctx);
        const r = ctx.out({ loc: 2 });
        assert.strictEqual(r.items.map(i => i.id).join(), '1,4', 'only never-counted items are reset');
        assert.strictEqual(r.blocked.map(i => i.id).join(), '5');
        assert(r.kept === 1 && r.keptNames.join() === 'C', 'recently posted items are kept, and named');
        assert(r.inactive.length === 1 && r.inactive[0].name === 'OLD-ITEM' && r.inactive[0].onhand === 6, 'inactive items holding stock are named');
        ok('full count reset list');
    }

    // The shared submit: one refused line, a slow adjustment, a lost session.
    {
        const run = (n, server) => {
            const posted = new Map(), requests = [];
            const items = Array.from({ length: n }, (_, i) => ({ id: String(i + 1), name: 'Item ' + (i + 1), subs: [] }));
            const ctx = { state: { session: { loc: '2', items, byItem: Object.fromEntries(items.map(x => [x.id, x])), overrides: {}, overrideSig: {}, excluded: {} }, countMode: 'spot', loc: '2', account: '', memo: '' },
                BOOT: { sharedBatch: 100 }, Math, String, Object, fullReady: () => true, locName: () => 'BSG', render() {}, lsDel() {}, sessionPrefsKey: () => 'k', reconcile() {}, loadSession() {},
                mergedFor: x => ({ usable: true, total: 5, orders: [], names: ['A'], ids: ['L' + x.id], seen: [] }),
                apiPost(action, body) {
                    if (action !== 'submit') { return Promise.resolve({ ok: true, unmarked: [] }); }
                    requests.push(body.adjustment);
                    const res = server(body, requests.length);
                    if (res.ok) { body.lines.forEach(l => posted.set(l.item, (posted.get(l.item) || 0) + 1)); }
                    return Promise.resolve(res);
                } };
            vm.runInNewContext(fn(client, 'submitShared') + '\nsubmitShared();', ctx);
            return { posted, requests, settle: async () => { for (let i = 0; i < 4000 && ctx.state.view !== 'done' && !ctx.state.submitError; i++) { await tick(); } return ctx.state; } };
        };
        const good = (b, adj) => ({ ok: true, adjustment: { id: adj }, applied: b.lines.map(l => ({ item: l.item })), skipped: [], blocked: [] });
        let r = run(250, b => b.lines.some(l => l.item === '137') ? { ok: false, error: 'Please enter value(s) for: Est. Unit Cost' } : good(b, b.adjustment || 'ADJ1'));
        let st = await r.settle();
        assert(st.view === 'done' && st.done.applied === 249 && st.done.blocked[0].name === 'Item 137' && st.done.adjustments.length === 1, 'the bad line is set aside, the rest posts once');
        assert(![...r.posted.values()].some(v => v > 1));
        r = run(350, (b, n) => (b.adjustment === 'ADJ1' && n > 2) ? { ok: false, error: 'Server returned a non-JSON response for "submit".' } : good(b, b.adjustment || ('ADJ' + n)));
        st = await r.settle();
        assert(st.view === 'done' && st.done.applied === 350 && st.done.adjustments.length === 2, 'a slow adjustment rolls over into a new one');
        r = run(250, (b, n) => n === 1 ? good(b, 'ADJ1') : { ok: false, error: 'Server returned a non-JSON response for "submit". Login' });
        st = await r.settle();
        assert(st.view !== 'done' && r.requests.length === 3, 'a lost session stops after one fallback');
        r = run(250, () => ({ ok: false, stale: [{ item: '3' }], error: 'New counts arrived' }));
        st = await r.settle();
        assert(r.requests.length === 1, 'stale counts are never retried');
        ok('a refused batch does not strand the count');
    }

    // Switching location with unsaved counts dropped them from the queue.
    {
        const h = fn(client, 'renderHeader');
        assert(/ev\.target\.value !== state\.loc && \(pendingCount\(\) \|\| sync\.inflight\)/.test(h), 'location switch waits for saves');
        assert(/others\.map = \{\}; others\.lines = \{\}/.test(h), 'other devices\' ticks are per location');
        ok('location switch does not drop unsaved counts');
    }

    // Open orders were cut off at 5,000 raw lines, and the fulfillment search read every shipment ever made.
    assert(/ORDERS_MAX_ROWS: 20000/.test(src) && /\['createdfrom', 'anyof', fromChunk\]/.test(src));
    ok('open orders are read whole, and only their own fulfillments');

    // A fulfillment's header row is also its first item line. Asking for
    // mainline = F skipped the first item of every pulled fulfillment, so an
    // order line with nothing committed never showed on Open orders.
    {
        const so = [{ id: '10', tranid: 'SE-SO102', item: '500', line: '1', quantity: '1', quantityshiprecv: '0', quantitycommitted: '', statusref: 'Pending Fulfillment' },
            { id: '11', tranid: 'JG-SO607', item: '600', line: '1', quantity: '15', quantityshiprecv: '0', quantitycommitted: '', statusref: 'Pending Fulfillment' },
            { id: '11', tranid: 'JG-SO607', item: '601', line: '2', quantity: '42', quantityshiprecv: '0', quantitycommitted: '', statusref: 'Pending Fulfillment' },
            { id: '12', tranid: 'XX-SO1', item: '700', line: '1', quantity: '3', quantityshiprecv: '0', quantitycommitted: '', statusref: 'Pending Fulfillment' }];
        // what NetSuite holds: the first item on the header row, cost rows flagged cogs
        const fulfil = [{ id: '90', main: true, item: '500', quantity: '-1', createdfrom: 'Sales Order #SE-SO102', statusref: 'Layaway' },
            { id: '90', cogs: true, item: '500', quantity: '1', createdfrom: 'Sales Order #SE-SO102', statusref: 'Layaway' },
            { id: '90', cogs: true, item: '500', quantity: '-1', createdfrom: 'Sales Order #SE-SO102', statusref: 'Layaway' },
            { id: '91', main: true, item: '600', quantity: '-15', createdfrom: 'Sales Order #JG-SO607', statusref: 'Pulled' },
            { id: '91', item: '601', quantity: '-42', createdfrom: 'Sales Order #JG-SO607', statusref: 'Pulled' }];
        const ctx = { CONFIG: { ORDERS_MAX_ROWS: 20000, ITEM_TYPES: ['InvtPart'] }, OPEN_SO_STATUSES: ['SalesOrd:B'], UNSHIPPED_IF_STATUSES: ['ItemShip:A'],
            multiLocation: () => true, isDead: () => false, round4, Math, String, parseFloat, log: { audit() {} }, userErr: e => String(e),
            search: { Type: { TRANSACTION: 't' }, Sort: { ASC: 'a' }, createColumn: c => c.name },
            tval: (r, k) => (r[k] == null ? '' : r[k]), ttxt: (r, k) => (r[k] == null ? '' : r[k]),
            cleanName: v => String(v || ''), recUrl: () => '', orderRef: t => String(t), pulledWord: s => s,
            withSearch: (t, build, run) => {
                const f = JSON.stringify(build().filters), isIf = f.indexOf('ItemShip') >= 0;
                let rows = isIf ? fulfil : so;
                if (isIf && f.indexOf('"mainline","is","F"') >= 0) { rows = rows.filter(r => !r.main); }
                if (isIf && f.indexOf('"cogs","is","F"') >= 0) { rows = rows.filter(r => !r.cogs); }
                return run({ runPaged: () => ({ pageRanges: [0], fetch: () => ({ data: rows }) }) });
            }, out: null };
        vm.runInNewContext(fn(src, 'openOrders') + '\nout = openOrders;', ctx);
        const got = ctx.out(null, 2).orders.map(o => o.ref + ':' + o.item + ':' + o.committed).join();
        assert.strictEqual(got, 'SE-SO102:500:1,JG-SO607:600:15,JG-SO607:601:42', 'the first item of a pulled fulfillment is listed, once, and an order with no fulfillment is not');
        ok('first item of a pulled fulfillment is listed');
    }

    // Items with stock that nobody counted had no row on the Sheet, so Needs
    // review never showed them -- though a full count resets every one to 0.
    {
        let calls = 0, renders = 0, answer = { ok: true, items: [{ id: '1', name: 'A', onhand: 5 }, { id: '2', name: 'B', onhand: 3 }], blocked: [{ id: '3', name: 'C', onhand: 1, blocked: 'serialized' }] };
        const s = { byItem: {}, filter: 'review' };
        const ctx = { BOOT: { canSubmit: true }, Date, state: { session: s, view: 'sheet', loc: '2' }, render() { renders++; },
            apiPost: () => { calls++; return Promise.resolve(answer); }, out: null };
        vm.runInNewContext(fn(client, 'loadNotCounted') + '\n' + fn(client, 'notCountedList') + '\nout = { load: loadNotCounted, list: notCountedList };', ctx);
        assert.strictEqual(ctx.out.list(s), null, 'nothing is claimed before the list is read');
        ctx.out.load(s); ctx.out.load(s); await tick();
        assert(calls === 1 && renders === 1, 'read once, then drawn');
        assert.strictEqual(ctx.out.list(s).map(i => i.id).join(), '1,2,3');
        s.byItem['2'] = { id: '2' };
        assert.strictEqual(ctx.out.list(s).map(i => i.id).join(), '1,3', 'an item counted since drops off without another read');
        ctx.out.load(s); await tick();
        assert.strictEqual(calls, 1, 'not read again within three minutes');
        answer = { ok: false, error: 'down' };
        ctx.out.load(s, true); await tick();
        assert(calls === 2 && s.notCounted.error === 'down' && ctx.out.list(s).length === 2, 'a failed re-read keeps the last list and says so');
        ctx.BOOT.canSubmit = false; const c = {}; ctx.out.load(c);
        assert(calls === 2 && c.notCounted === undefined, 'counters never ask');
        const v = fn(client, 'renderSharedSheetView');
        assert(/'Needs review \(' \+ \(t\.review \+ \(nc \? nc\.length : 0\)\) \+ '\)'/.test(v) && /list\.appendChild\(notCountedRow\(it, full\)\)/.test(v), 'uncounted items are in the Needs review count and list');
        // ...and its export carries them, each as counted 0 against the books.
        const ex = { state: { session: { filter: 'review', byItem: {}, items: [{ id: '9', name: 'Z' }], notCounted: { items: [{ id: '1', name: 'P : P-Red-Small', parent: 'P', onhand: 5, cost: 2, vendor: 'V' }, { id: '4', name: 'Y', onhand: -20 }] } } },
            mergedFor: () => ({ review: true, fresh: {}, onhand: 3, total: 4, orders: [], names: ['A'], latest: 0 }), fmtAt: () => '', out: null };
        vm.runInNewContext(fn(client, 'notCountedList') + '\n' + fn(client, 'sharedExportLines') + '\nout = sharedExportLines;', ex);
        let lines = ex.out();
        assert(lines.length === 3 && lines[1].by === 'NOT COUNTED' && lines[1].count === 0 && lines[1].onhand === 5 && lines[1].parent === 'P' && lines[2].onhand === -20, 'uncounted items are in the Needs review export');
        ex.state.session.filter = 'all';
        assert.strictEqual(ex.out().length, 1, 'the All export is the counted items only');
        const sheet = { CONFIG: { EXPORT_MAX_ROWS: 20000 }, round4, parseFloat, String, Math, isFinite, Array, cleanName: v => String(v || ''), cleanRef: v => String(v || ''), splitColorSize: () => ({ color: '', size: '' }), SHEET_COLS: [], out: null };
        vm.runInNewContext(fn(src, 'exportSheet') + '\nout = exportSheet;', sheet);
        const rows = sheet.out('BSG', { scope: 'review', lines: JSON.parse(JSON.stringify(lines)) }).rows;
        assert(rows[1].delta === -5 && rows[1].value === -10 && rows[2].delta === 20, 'the export shows the +/- for each uncounted item');
        assert(/off == null \? 'n\/a' : signed\(off\)/.test(fn(client, 'notCountedRow')), 'the row shows the +/- in either mode');
        ok('Needs review lists items nobody has counted');
    }

    console.log('\n' + passed + ' checks passed');
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
