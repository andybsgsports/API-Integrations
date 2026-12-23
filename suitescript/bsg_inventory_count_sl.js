/**
 * BSG Inventory Count - phone / tablet / desktop physical-count Suitelet.
 *
 * One page, login required. It opens on the full list of items in stock at
 * the chosen location (NetSuite's current inventory snapshot, the same rows
 * as the Physical Inventory Worksheet), pageable and narrowable by search
 * (style #, name, description, UPC, vendor code -- any words, in any order).
 * Staff key the counted quantity next to each item and build a "count sheet"
 * that lives in the browser until they press Submit. Submit posts the sheet back to this same Suitelet, which
 * re-reads the CURRENT on-hand for every item at the chosen location and
 * creates one Inventory Adjustment whose lines bring each item's on-hand to
 * the counted quantity (Adjust Qty. By = counted - on hand). Items whose count
 * already matches on-hand are left off the adjustment; if nothing differs, no
 * adjustment is created at all.
 *
 * Serialized / lot-numbered / bin-tracked items need Inventory Detail, which
 * this tool does not collect -- they are flagged in search results and refused
 * at submit so the rest of the sheet still posts.
 *
 * Deploy: docs/INVENTORY_COUNT.md. The deployment runs as the logged-in user,
 * so their role needs Inventory Adjustment (Create) plus Items / Locations /
 * Accounts (View). The adjustment is stamped with that user as creator, which
 * is the audit trail you want on a physical count.
 *
 * Only the roles in CONFIG.SUBMIT_ROLE_IDS (Administrator by default) can post
 * the adjustment: everyone else counts, ticks orders and exports, and the
 * Refresh / Clear sheet / Submit buttons are not shown to them. The submit
 * endpoint enforces this too -- a hidden button is not a permission.
 *
 * URL actions (the page calls these itself):
 *   GET  ?action=search&q=<words>&loc=<id>&page=<n>&instock=T|F
 *                        -> one page of the item list (all items at the
 *                           location when q is blank) with on-hand
 *   GET  ?action=orders&loc=<id>[&item=<id>]  -> unshipped sales-order lines (and
 *                           picked/packed fulfillments) at the location, for one
 *                           item or all
 *   POST ?action=onhand   { ids:[], loc }                -> fresh on-hand per item
 *   POST ?action=submit   { loc, account, memo,
 *                           lines:[{ item, count, by, orders:[{ ref, qty }] }] }
 *   POST ?action=export   form fields what=items|orders|sheet, format=csv|xlsx|pdf,
 *                         loc, instock, q, payload (JSON)  -> file download
 *                                                       -> creates the adjustment
 *
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 */
define(['N/search', 'N/record', 'N/runtime', 'N/url', 'N/cache', 'N/file', 'N/render', 'N/log', 'N/format'], function (search, record, runtime, url, cache, file, render, log, format) {

    var CONFIG = {
        TITLE: 'BSG Inventory Count',
        // Shown in the page footer so a device running an old copy is obvious.
        VERSION: '2026-12-23.2',
        // Internal id of the account the Inventory Adjustment posts against (its
        // header "Account" field). BSG posts counts to 5005 INVENTORY ADJUSTMENT
        // (Cost of Goods Sold), internal id 222 -- confirmed by Andy 2026-09-11.
        // Set to null and the page instead offers a dropdown of active Expense /
        // COGS / Other Expense accounts, pre-selecting one whose name mentions
        // "adjust", and remembers the pick per browser.
        ADJUSTMENT_ACCOUNT_ID: 222,
        // OneWorld: force the adjustment's subsidiary. Leave null to use the
        // chosen location's subsidiary, falling back to the logged-in user's.
        SUBSIDIARY_ID: null,
        // Internal ids of the roles allowed to post the count as an Inventory
        // Adjustment. 3 is NetSuite's Administrator. Every other role still
        // counts, ticks open orders and exports, but sees no Refresh / Clear
        // sheet / Submit buttons and is refused by the submit endpoint. Add an
        // id here (Setup > Users/Roles > Manage Roles, the id= in its URL) to
        // let another role submit; set to null to let any role submit.
        SUBMIT_ROLE_IDS: [3],
        // Item types that can be counted. Matrix PARENTS are always excluded
        // (they hold no stock); their color/size children are what get counted.
        ITEM_TYPES: ['InvtPart', 'Assembly'],
        // Rows per page of the item list (Load more pages on).
        SEARCH_PAGE_SIZE: 100,
        SEARCH_MAX_WORDS: 6,
        // The page opens on the full list of items at the chosen location -- the
        // "current inventory snapshot". false = every item, zeros included, like
        // BSG's "Custom Current Inventory Snapshot 2" report (Show Zeros on);
        // true = only items whose on-hand is not zero. The page has an
        // In stock / All items toggle either way, remembered per browser.
        IN_STOCK_DEFAULT: false,
        // Lines per Inventory Adjustment. Bigger sheets are submitted by the page
        // as several adjustments, one after another.
        MAX_LINES_PER_ADJUSTMENT: 200,
        // Shared count. Every device's lines are kept in this custom record so
        // one administrator can review and post everyone's count at once
        // (docs/INVENTORY_COUNT.md, "Shared count" -- a one-time record type to
        // create). Set SHARED_RECORD to null for device-only sheets.
        SHARED_RECORD: 'customrecord_bsg_count_line',
        SHARED_FIELDS: {
            item: 'custrecord_bcl_item',            // List/Record: Item
            location: 'custrecord_bcl_location',    // List/Record: Location
            shelf: 'custrecord_bcl_shelf',          // Decimal: units physically counted
            orders: 'custrecord_bcl_orders',        // Long Text: ticked open orders, JSON
            onhand: 'custrecord_bcl_onhand',        // Decimal: on hand shown when counted
            counter: 'custrecord_bcl_counter',      // List/Record: Employee
            device: 'custrecord_bcl_device',        // Free-Form Text: the browser's id
            label: 'custrecord_bcl_device_label',   // Free-Form Text: "Warehouse tablet 1"
            posted: 'custrecord_bcl_posted',        // Check Box
            adjustment: 'custrecord_bcl_adjustment' // List/Record: Transaction
        },
        // Optional field on the same record -- Free-Form Text. When the count
        // itself last changed (the shelf number or the ticked orders), stamped
        // by the server. Without it "Keep the latest" can only go by the
        // record's last save, and a save is not a count: renaming a device
        // re-saves every one of its lines. The page works without the field
        // and says so where it matters; null never looks for it.
        SHARED_COUNTED_AT: 'custrecord_bcl_counted_at',
        // Items per request when posting the shared count (every batch goes
        // into the same adjustment): each line is also marked posted in the
        // same request, so this stays well inside the request's governance.
        SHARED_BATCH: 100,
        // Full year-end count: an item counts as "counted" if it has an open
        // count line, or one that was posted within this many days. The second
        // half is what makes a full count safe to submit twice -- after a
        // failed batch, or when part of the count was posted earlier in the
        // week, the items already posted have no open line any more and must
        // not be taken for "never counted" and reset to 0.
        FULL_COUNT_RECENT_DAYS: 2,
        // Open orders: sales-order lines read before filtering down to what is
        // countable. This was a fixed 5,000; BSG had 5,139 open lines in
        // November 2026, so the newest orders were being cut off the tab and
        // their staged units could not be ticked.
        ORDERS_MAX_ROWS: 20000,
        // Lines a device may push in one sync request.
        SYNC_MAX_LINES: 50,
        MEMO_PREFIX: 'Physical count',
        // Export caps. CSV / Excel page through the whole list; the PDF renderer
        // is slow on big tables, so it stops at PDF_MAX_ROWS and says so.
        EXPORT_MAX_ROWS: 20000,
        PDF_MAX_ROWS: 2000
    };

    // ---------------------------------------------------------------- entry --

    // Extract a loggable string from ANY thrown value. Some NetSuite errors are
    // raw Java adapter objects where merely reading .message or .stack re-throws.
    function safeErr(e) {
        var out = 'Unexpected error';
        try { if (e && e.stack) { return String(e.stack); } } catch (ignore) { /* java adapter */ }
        try { if (e && e.message) { return String(e.message); } } catch (ignore2) { /* java adapter */ }
        try { out = String(e); } catch (ignore3) { /* even toString can throw */ }
        return out;
    }

    // The message NetSuite would show a user ("Please enter value(s) for: Account")
    // without the stack. This is an internal, logged-in tool: the real reason is
    // the useful one, so it goes back to the page as-is.
    function userErr(e) {
        var msg = '';
        try { if (e && e.message) { msg = String(e.message); } } catch (ignore) { /* java adapter */ }
        if (!msg) { try { msg = String(e); } catch (ignore2) { msg = 'Unexpected error'; } }
        return msg.slice(0, 500);
    }

    function onRequest(context) {
        var request = context.request;
        var response = context.response;

        var action = null;
        try {
            action = getAction(request);
        } catch (eAct) {
            action = (request.parameters && request.parameters.action) || null;
        }

        if (action === 'export') {
            try {
                handleExport(request, response);
            } catch (eExp) {
                log.error({ title: 'invcount export error', details: safeErr(eExp) });
                try { response.addHeader({ name: 'Content-Type', value: 'text/html; charset=utf-8' }); } catch (eh2) { /* headers may be sent */ }
                response.write('<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px"><h2>Export failed</h2><p>' + escapeHtml(userErr(eExp)) + '</p><p><a href="javascript:history.back()">Back</a></p></body></html>');
            }
            return;
        }
        if (action) {
            // Whatever happens, an API call returns JSON -- never a NetSuite HTML
            // error page the client can't parse.
            try {
                handleApi(action, request, response);
            } catch (e) {
                log.error({ title: 'invcount onRequest fatal: ' + action, details: safeErr(e) });
                try { response.addHeader({ name: 'Content-Type', value: 'application/json' }); } catch (eh) { /* headers may be sent */ }
                response.write(JSON.stringify({ ok: false, error: userErr(e) }));
            }
            return;
        }
        renderPage(response);
    }

    function getAction(request) {
        return (request.parameters && request.parameters.action) || null;
    }

    function parseBody(request) {
        try {
            return request.body ? JSON.parse(request.body) : {};
        } catch (e) {
            return {};
        }
    }

    function handleApi(action, request, response) {
        response.addHeader({ name: 'Content-Type', value: 'application/json' });
        response.addHeader({ name: 'Cache-Control', value: 'no-store, no-cache, must-revalidate, max-age=0' });
        var out;
        try {
            loadDead();
            var isPost = request.method === 'POST';
            var body = isPost ? parseBody(request) : {};
            if (action === 'search') {
                out = searchItems(request.parameters.q, posInt(request.parameters.loc),
                    parseInt(request.parameters.page, 10) || 0, request.parameters.instock !== 'F');
            } else if (action === 'onhand') {
                out = isPost ? refreshOnHand(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'orders') {
                out = openOrders(posInt(request.parameters.item) || null, posInt(request.parameters.loc));
            } else if (action === 'submit') {
                out = isPost ? submitCount(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'sync') {
                out = isPost ? syncLines(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'mine') {
                out = mineLines(request.parameters);
            } else if (action === 'session') {
                out = sessionLines(request.parameters);
            } else if (action === 'ticks') {
                out = sharedTicks(request.parameters);
            } else if (action === 'mark') {
                out = isPost ? markPosted(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'discard') {
                out = isPost ? discardShared(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'presence') {
                out = isPost ? recordPresence(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'uncounted') {
                out = isPost ? uncountedItems(body) : { ok: false, error: 'POST required.' };
            } else if (action === 'precheck') {
                out = isPost ? precheckAdjusted(body) : { ok: false, error: 'POST required.' };
            } else {
                out = { ok: false, error: 'Unknown action.' };
            }
        } catch (e) {
            log.error({ title: 'invcount API error: ' + action, details: safeErr(e) });
            out = { ok: false, error: userErr(e) };
        }
        var text;
        try {
            text = JSON.stringify(out);
        } catch (e2) {
            text = JSON.stringify({ ok: false, error: 'Response could not be serialized.' });
        }
        response.write(text);
    }

    // -------------------------------------------------------------- helpers --

    function posInt(v) {
        var n = parseInt(v, 10);
        return isFinite(n) && n > 0 ? n : null;
    }

    function isTrue(v) {
        return v === true || v === 'T' || v === 'true';
    }

    function round4(n) {
        return Math.round(n * 10000) / 10000;
    }

    function feature(id) {
        try { return !!runtime.isFeatureInEffect({ feature: id }); } catch (e) { return false; }
    }

    // May this user post the adjustment? Matched on the role's internal id, with
    // the script id ('administrator') accepted too so the stock Administrator
    // role passes even in an account where its id differs.
    function canSubmit() {
        var allowed = CONFIG.SUBMIT_ROLE_IDS;
        if (!allowed) { return true; }   // null = any role
        var user;
        try { user = runtime.getCurrentUser(); } catch (e) { return false; }
        var roleId = null, roleScriptId = '';
        try { roleId = posInt(user.role); } catch (e1) { /* ignore */ }
        try { roleScriptId = String(user.roleId || '').toLowerCase(); } catch (e2) { /* ignore */ }
        if (roleScriptId === 'administrator') { return true; }
        for (var i = 0; i < allowed.length; i++) {
            if (roleId && posInt(allowed[i]) === roleId) { return true; }
            if (roleScriptId && String(allowed[i]).toLowerCase() === roleScriptId) { return true; }
        }
        return false;
    }

    // Multi-Location Inventory decides whether on-hand is per location (and the
    // adjustment line needs a location) or account-wide.
    var multiLocCache = null;
    function multiLocation() {
        if (multiLocCache === null) { multiLocCache = feature('MULTILOCINVT'); }
        return multiLocCache;
    }

    function trySet(rec, fieldId, value) {
        try {
            rec.setValue({ fieldId: fieldId, value: value });
            return true;
        } catch (e) {
            log.debug({ title: 'invcount: could not set ' + fieldId, details: userErr(e) });
            return false;
        }
    }

    function trySetLine(rec, fieldId, value) {
        try {
            rec.setCurrentSublistValue({ sublistId: 'inventory', fieldId: fieldId, value: value });
            return true;
        } catch (e) {
            log.debug({ title: 'invcount: could not set line ' + fieldId, details: userErr(e) });
            return false;
        }
    }

    // ---------------------------------------------------------------- search --

    function tokenize(q) {
        return String(q || '').split(/\s+/)
            .map(function (w) { return w.trim(); })
            .filter(function (w) { return w.length > 0; })
            .slice(0, CONFIG.SEARCH_MAX_WORDS)
            .map(function (w) { return w.slice(0, 60); });
    }

    // Every word must hit somewhere, and each word may hit a different field, so
    // "royale 5" finds "Royale NFHS V25 Soccer Ball - Size 5" (name + description)
    // and "0125666912 white" narrows a style to its white children.
    // Not in the list: purchasedescription -- NetSuite rejects it as search
    // criteria ("An nlobjSearchFilter contains invalid search criteria").
    var WORD_FIELDS = ['itemid', 'displayname', 'salesdescription', 'vendorname', 'upccode'];
    // A word with a digit in it is a style number, UPC or vendor code (or the
    // start of one) or a size: it matches where a code or one of its parts
    // BEGINS -- the start of the name, or right after a dash, slash or the
    // "parent : child" colon -- never the middle. So 126 lists 126, 126300
    // and 126 : 126-Black but never 0126; "1379806-black" finds the Black
    // children; "royale 5" still finds the size-5 balls ("...-5"). It also
    // matches anywhere in the display name and description ("Size 5").
    // Plain words match anywhere in every field.
    function codeLike(w) { return /\d/.test(w); }
    function wordFilter(w) {
        var out = [], code = codeLike(w);
        WORD_FIELDS.forEach(function (f) {
            if (isDead('item', 'filter', f)) { return; }
            var clauses;
            if (f === 'upccode') { clauses = [[f, code ? 'startswith' : 'is', w]]; }
            else if (code && (f === 'itemid' || f === 'vendorname')) { clauses = [[f, 'startswith', w], [f, 'contains', '-' + w], [f, 'contains', '/' + w], [f, 'contains', ': ' + w]]; }
            else { clauses = [[f, 'contains', w]]; }
            clauses.forEach(function (c) { if (out.length) { out.push('or'); } out.push(c); });
        });
        return out;
    }

    // Item fields NetSuite only knows when a feature is on. Asking for one in an
    // account without the feature rejects the WHOLE search ("An nlobjSearchColumn
    // contains an invalid column, or is not in proper syntax: isserialitem"), so
    // each is included only when its feature is in effect.
    var FLAG_COLS = [
        { name: 'isserialitem', feature: 'SERIALIZEDINVENTORY', flag: 'serialized' },
        { name: 'islotitem', feature: 'LOTNUMBEREDINVENTORY', flag: 'lot-numbered' },
        { name: 'usebins', feature: 'BINMANAGEMENT', flag: 'bin-tracked' }
    ];
    function flagCols() {
        return FLAG_COLS.filter(function (c) { return !isDead('item', 'column', c.name) && feature(c.feature); });
    }

    // Fields this account rejected during this request, columns and filters kept
    // apart (the same name can be fine as one and not the other). Anything not in
    // REQUIRED is nice-to-have: withSearch drops it and retries.
    var dead = {};   // 'item:column' -> { fieldname: true }, 'transaction:filter' -> ...
    function deadSet(type, kind) {
        var k = type + ':' + kind;
        return dead[k] || (dead[k] = {});
    }
    function isDead(type, kind, name) { return !!deadSet(type, kind)[name]; }
    var REQUIRED = {
        'item:column': { itemid: 1, type: 1, quantityonhand: 1, locationquantityonhand: 1 },
        'item:filter': { internalid: 1, type: 1, isinactive: 1, matrix: 1, inventorylocation: 1 },
        'transaction:column': { tranid: 1, quantity: 1 },
        'transaction:filter': { type: 1, mainline: 1, item: 1, status: 1 }
    };
    var OPTIONAL_COLS = ['displayname', 'salesdescription', 'upccode', 'vendorname', 'vendor', 'parent'];

    function qtyField(locId, which) {
        return (locId ? 'locationquantity' : 'quantity') + which;
    }
    // Average cost, per location where the count is per location. Both are
    // optional: an account that rejects either simply reports no cost, and the
    // sheet leaves the money out rather than showing a wrong zero.
    function costField(locId) { return locId ? 'locationaveragecost' : 'averagecost'; }

    // "In stock" = quantity on hand, positive or negative: something is (or is
    // supposed to be) on a shelf. On order is not in stock -- nothing has been
    // received, so there is nothing to count. Available never exceeds on hand,
    // so its clause only matters where the account rejects the on-hand field.
    // Values are strings on purpose -- a bare numeric 0 is dropped as "no value"
    // by the filter parser, which silently turns the condition into "any".
    function stockFilter(locId) {
        var oh = qtyField(locId, 'onhand'), av = qtyField(locId, 'available');
        var parts = [];
        if (!isDead('item', 'filter', oh)) { parts.push([oh, 'greaterthan', '0']); parts.push([oh, 'lessthan', '0']); }
        if (!isDead('item', 'filter', av)) { parts.push([av, 'greaterthan', '0']); }
        var expr = [];
        parts.forEach(function (p, i) { if (i) { expr.push('or'); } expr.push(p); });
        return expr.length ? expr : null;
    }

    // Both wordings seen in production, the field name last, after the final colon:
    //   "An nlobjSearchColumn contains an invalid column, or is not in proper syntax: isserialitem."
    //   "An nlobjSearchFilter contains invalid search criteria: purchasedescription."
    function rejectedField(e) {
        var msg = userErr(e);
        var kind = /nlobjSearchColumn/i.test(msg) ? 'column' : (/nlobjSearchFilter/i.test(msg) ? 'filter' : null);
        var m = /:\s*([a-z0-9_.]*[a-z0-9_])\.?\s*$/i.exec(msg);
        return kind && m ? { kind: kind, name: m[1].toLowerCase() } : null;
    }

    // Rejected fields are remembered across requests (a day) so a page load does
    // not pay for a failing search before the one that works.
    var DEAD_CACHE_KEY = 'dead_fields_v2';
    function deadCache() {
        try { return cache.getCache({ name: 'bsg_invcount', scope: cache.Scope.PROTECTED }); } catch (e) { return null; }
    }
    function loadDead() {
        var c = deadCache();
        if (!c) { return; }
        try {
            var raw = c.get({ key: DEAD_CACHE_KEY });
            var parsed = raw ? JSON.parse(raw) : null;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { dead = parsed; }
        } catch (e) { /* miss or garbage: start clean */ }
    }
    function saveDead() {
        var c = deadCache();
        if (!c) { return; }
        try { c.put({ key: DEAD_CACHE_KEY, value: JSON.stringify(dead), ttl: 86400 }); } catch (e) { /* best effort */ }
    }

    // Runs a search built by buildSpec(); if NetSuite rejects an optional column
    // or filter field, marks it dead (per search type) and rebuilds -- so an
    // account that lacks a field degrades to a slightly thinner row instead of
    // a broken page. type is the dead-field namespace ('item', 'transaction').
    function withSearch(type, buildSpec, run) {
        for (var attempt = 0; attempt < 8; attempt++) {
            try {
                return run(search.create(buildSpec()));
            } catch (e) {
                var bad = rejectedField(e);
                if (!bad || isDead(type, bad.kind, bad.name) || (REQUIRED[type + ':' + bad.kind] || {})[bad.name]) { throw e; }
                deadSet(type, bad.kind)[bad.name] = true;
                saveDead();
                log.audit({ title: 'invcount: this account rejects ' + type + ' ' + bad.kind + ' ' + bad.name + '; retrying without it', details: userErr(e) });
            }
        }
        throw new Error('Search keeps failing after dropping unsupported fields.');
    }

    function baseFilters(locId) {
        var f = [
            ['type', 'anyof', CONFIG.ITEM_TYPES], 'and',
            ['isinactive', 'is', 'F'], 'and',
            ['matrix', 'is', 'F']
        ];
        if (locId) {
            f.push('and');
            f.push(['inventorylocation', 'anyof', [String(locId)]]);
        }
        return f;
    }

    function itemColumns(locId) {
        var cols = [search.createColumn({ name: 'itemid', sort: search.Sort.ASC }), 'type', qtyField(locId, 'onhand')];
        var costs = costField(locId) === 'averagecost' ? ['averagecost'] : [costField(locId), 'averagecost'];
        [qtyField(locId, 'available'), qtyField(locId, 'committed'), qtyField(locId, 'onorder')].concat(costs).concat(OPTIONAL_COLS).forEach(function (c) {
            if (!isDead('item', 'column', c)) { cols.push(c); }
        });
        flagCols().forEach(function (c) { cols.push(c.name); });
        return cols;
    }

    function itemSpec(filters, locId) {
        return { type: search.Type.ITEM, filters: filters, columns: itemColumns(locId) };
    }

    // Column value / text that tolerates a column this account does not have.
    function val(r, name) {
        if (isDead('item', 'column', name)) { return ''; }
        try { return r.getValue(name) || ''; } catch (e) { return ''; }
    }
    function txt(r, name) {
        if (isDead('item', 'column', name)) { return ''; }
        try { return r.getText(name) || ''; } catch (e) { return ''; }
    }
    function num(r, name) {
        var n = parseFloat(val(r, name));
        return isFinite(n) ? n : 0;
    }

    function rowToItem(r, locId) {
        var qty = parseFloat(r.getValue(qtyField(locId, 'onhand')));
        var flags = [];
        flagCols().forEach(function (c) { if (isTrue(r.getValue(c.name))) { flags.push(c.flag); } });
        return {
            id: String(r.id),
            name: r.getValue('itemid') || '',
            display: val(r, 'displayname'),
            desc: val(r, 'salesdescription'),
            upc: val(r, 'upccode'),
            vendor: txt(r, 'vendor') || val(r, 'vendorname'),
            parent: txt(r, 'parent'),
            onhand: isFinite(qty) ? qty : 0,
            available: num(r, qtyField(locId, 'available')),
            committed: num(r, qtyField(locId, 'committed')),
            onorder: num(r, qtyField(locId, 'onorder')),
            // This location's average cost, or the item's own where there is
            // none; 0 means "not known", and the money is left off rather
            // than reported as nothing.
            cost: num(r, costField(locId)) || num(r, 'averagecost'),
            blocked: flags.length ? flags.join(', ') : ''
        };
    }

    // One search serves both modes. With no words it is the full list of items at
    // the location (the current inventory snapshot, sorted like the Physical
    // Inventory Worksheet); with words it narrows that list. inStock keeps only
    // rows with quantity on hand (see stockFilter).
    // Matrix children in the order people say them. Alphabetically the sizes of
    // 1379806-Black run 2X-Large, 3X-Large, Large, Medium, Small, Small-Tall,
    // X-Large, X-Small; a counter walking a rack wants X-Small, Small,
    // Small-Tall, Medium, Large, X-Large, 2X-Large, 3X-Large. The list is
    // already alphabetical, so a parent's children sit together; only those
    // runs are reordered, by color and then size. Self-contained on purpose:
    // the same source is sent to the browser (see renderPage).
    function naturalItemOrder(items) {
        var SIZES = [
            ['youth x-small', 10], ['yxs', 10], ['youth small', 11], ['ys', 11], ['youth medium', 12], ['ym', 12], ['youth large', 13], ['yl', 13], ['youth x-large', 14], ['yxl', 14],
            ['xxs', 18], ['2xs', 18], ['2x-small', 18], ['xs', 20], ['x-small', 20], ['xs/s', 25], ['s', 30], ['small', 30], ['s/m', 35], ['sm', 35], ['small/medium', 35],
            ['m', 40], ['medium', 40], ['m/l', 45], ['medium/large', 45], ['l', 50], ['large', 50], ['l/xl', 55], ['lxl', 55], ['large/x-large', 55],
            ['xl', 60], ['x-large', 60], ['xl/2xl', 65], ['xxl', 70], ['2xl', 70], ['2x-large', 70], ['xxxl', 80], ['3xl', 80], ['3x-large', 80],
            ['4xl', 90], ['4x-large', 90], ['5xl', 100], ['5x-large', 100], ['6xl', 110], ['6x-large', 110],
            ['osfa', 200], ['osfm', 200], ['os', 200], ['o/s', 200], ['one size', 200], ['one size fits all', 200], ['one size fits most', 200]
        ];
        var MODS = { tall: 1, long: 1, 'x-tall': 2, short: -1, regular: 0, reg: 0 };
        function sizeRank(s) {
            var t = String(s || '').trim().toLowerCase(), mod = 0;
            if (!t) { return null; }
            var m = /^(.+?)[-\s\/]+(x-tall|tall|long|short|regular|reg)$/.exec(t);
            if (m) { mod = MODS[m[2]]; t = m[1]; }
            for (var i = 0; i < SIZES.length; i++) { if (SIZES[i][0] === t) { return SIZES[i][1] + mod; } }
            var n = /^(\d+(?:\.\d+)?)(?:\s*[xX\/]\s*(\d+(?:\.\d+)?))?$/.exec(t);   // shoes 9.5, waist 32x30, youth 7/8
            if (n) { return 1000 + parseFloat(n[1]) + (n[2] ? parseFloat(n[2]) / 1000 : 0) + mod; }
            return null;
        }
        // "1379806 : 1379806-Black-2X-Large" -> parent 1379806, color Black, rank 70
        function parts(name) {
            var full = String(name || ''), i = full.indexOf(' : ');
            if (i < 0) { return { parent: '', color: '', rank: null }; }
            var parent = full.slice(0, i), child = full.slice(i + 3), variant = child;
            if (child.toLowerCase().indexOf(parent.toLowerCase() + '-') === 0) { variant = child.slice(parent.length + 1); }
            var segs = variant.split('-'), best = null;
            // the longest tail that reads as a size is the size; what is left is the color
            for (var k = 1; k <= Math.min(3, segs.length); k++) {
                var r = sizeRank(segs.slice(segs.length - k).join('-'));
                if (r != null) { best = { rank: r, color: segs.slice(0, segs.length - k).join('-') }; }
            }
            return best ? { parent: parent, color: best.color, rank: best.rank } : { parent: parent, color: variant, rank: null };
        }
        var out = items.slice(), i = 0;
        while (i < out.length) {
            var p = parts(out[i].name), j = i + 1;
            if (!p.parent) { i++; continue; }
            while (j < out.length && parts(out[j].name).parent === p.parent) { j++; }
            if (j - i > 1) {
                var run = out.slice(i, j).map(function (it) { return { it: it, p: parts(it.name) }; });
                run.sort(function (a, b) {
                    var ca = a.p.color.toLowerCase(), cb = b.p.color.toLowerCase();
                    if (ca !== cb) { return ca < cb ? -1 : 1; }
                    var ra = a.p.rank == null ? 500 : a.p.rank, rb = b.p.rank == null ? 500 : b.p.rank;
                    if (ra !== rb) { return ra - rb; }
                    var na = String(a.it.name).toLowerCase(), nb = String(b.it.name).toLowerCase();
                    return na < nb ? -1 : na > nb ? 1 : 0;
                });
                for (var k2 = 0; k2 < run.length; k2++) { out[i + k2] = run[k2].it; }
            }
            i = j;
        }
        return out;
    }

    function searchItems(q, locId, page, inStock) {
        var words = tokenize(q);
        if (!multiLocation()) { locId = null; }
        var stockApplied = false;
        function buildSpec() {
            var filters = baseFilters(locId);
            stockApplied = false;
            if (inStock) {
                var sf = stockFilter(locId);
                if (sf) { filters.push('and'); filters.push(sf); stockApplied = true; }
            }
            words.forEach(function (w) {
                var wf = wordFilter(w);
                if (wf.length) { filters.push('and'); filters.push(wf); }
            });
            return itemSpec(filters, locId);
        }
        var paged = withSearch('item', buildSpec, function (srch) { return srch.runPaged({ pageSize: CONFIG.SEARCH_PAGE_SIZE }); });
        var pageCount = paged.pageRanges.length;
        var idx = Math.max(0, page || 0);
        var items = [];
        if (idx < pageCount) {
            paged.fetch({ index: idx }).data.forEach(function (r) { items.push(rowToItem(r, locId)); });
        }
        return { ok: true, items: items, total: paged.count, page: idx, more: idx + 1 < pageCount, stockApplied: !inStock || stockApplied };
    }

    // Fresh on-hand for a set of items at a location, keyed by item id. Carries
    // the blocked flag too, so submit refuses serial/lot/bin items server side
    // no matter what the page sent.
    function lookupOnHand(ids, locId) {
        var map = {};
        if (!ids.length) { return map; }
        if (!multiLocation()) { locId = null; }
        function buildSpec() {
            var filters = baseFilters(locId);
            filters.push('and');
            filters.push(['internalid', 'anyof', ids]);
            return itemSpec(filters, locId);
        }
        withSearch('item', buildSpec, function (srch) {
            srch.run().each(function (r) {
                var it = rowToItem(r, locId);
                map[it.id] = it;
                return true;
            });
        });
        return map;
    }

    // Sales orders that still owe the customer some of this item: the stock
    // counters may find pulled and staged, out at the decorator, or waiting for
    // pickup rather than on the shelf. Pending Fulfillment, Partially Fulfilled,
    // and Pending Billing/Partially Fulfilled are the statuses with unshipped
    // lines; anything shipped is off the books already and must not be counted.
    var OPEN_SO_STATUSES = ['SalesOrd:B', 'SalesOrd:D', 'SalesOrd:E'];
    // Item fulfillments that exist but have not shipped (Pick, Pack, Ship):
    // the units are pulled and boxed, still on hand in NetSuite, and no
    // longer "unshipped" on the sales order line -- so they need listing too.
    // Pick, Pack, Ship has three stages -- BSG labels them Pulled, Layaway
    // and Shipped -- and all three can still be sitting in the building:
    // the SO's own quantityshiprecv, not this fulfillment's label, is what
    // says units actually left (checked separately, below). BSG's "Shipped"
    // label on this record is a warehouse stage, not proof of departure.
    var UNSHIPPED_IF_STATUSES = ['ItemShip:A', 'ItemShip:B', 'ItemShip:C'];

    // The fulfillment record's own status label, softened where it could be
    // misread as proof the units are gone: they are still being counted here
    // precisely because the sales order itself has not shipped them.
    function pulledWord(status) {
        var s = String(status || '').trim();
        return /^shipped$/i.test(s) ? 'packed, not yet shipped' : (s || 'pulled');
    }
    // BSG's order numbers already read "JH-SO625"; a bare number gets "SO ".
    function orderRef(tranid, id) {
        var n = String(tranid || id || '').trim();
        return /^\d+$/.test(n) ? 'SO ' + n : n;
    }

    function tval(r, name) {
        if (isDead('transaction', 'column', name)) { return ''; }
        try { return r.getValue(name) || ''; } catch (e) { return ''; }
    }
    function ttxt(r, name) {
        if (isDead('transaction', 'column', name)) { return ''; }
        try { return r.getText(name) || ''; } catch (e) { return ''; }
    }
    function recUrl(type, id) {
        try { return url.resolveRecord({ recordType: type, recordId: id, isEditMode: false }); } catch (e) { return ''; }
    }

    // Sales-order lines whose units have been RECEIVED (committed from stock)
    // and not shipped. Those units are what the counters may find pulled and
    // staged, out at the decorator, or waiting for pickup rather than on the
    // shelf. Committed quantity is the one reliable signal: picking or packing
    // does not clear it (an order shows Committed 10 next to Pulled 10),
    // shipping does, and a line that was zeroed or returned to the vendor has
    // none even when a pick record survives. So a line is listed only when it
    // still has committed units on an order that is itself open (Pending
    // Fulfillment / Partially Fulfilled / Pending Billing-Partially Fulfilled;
    // never Billed, Closed or Cancelled). Picked / packed fulfillments only
    // annotate their order line -- "10 to count (10 layaway)" -- and a
    // fulfillment with no committed line behind it is a leftover pick record
    // with nothing to count. itemId null = every item at the location.
    function openOrders(itemId, locId) {
        if (!multiLocation()) { locId = null; }
        var out = [];
        var MAX = CONFIG.ORDERS_MAX_ROWS || 20000;
        var truncated = false;
        function fetchAll(srch) {
            var paged = srch.runPaged({ pageSize: 1000 }), rows = [];
            for (var i = 0; i < paged.pageRanges.length; i++) {
                if (rows.length >= MAX) { truncated = true; break; }
                rows = rows.concat(paged.fetch({ index: i }).data);
            }
            return rows;
        }

        // Decoration, setup and other service / charge lines (PP3C, STTEMBLOGO)
        // are never counted: only the item types the count list itself shows.
        function itemTypeFilter(filters) {
            if (!isDead('transaction', 'filter', 'item.type')) {
                filters.push('and');
                filters.push(['item.type', 'anyof', CONFIG.ITEM_TYPES]);
            }
        }
        function soSpec() {
            var filters = [
                ['type', 'anyof', ['SalesOrd']], 'and',
                ['mainline', 'is', 'F'], 'and',
                ['status', 'anyof', OPEN_SO_STATUSES]
            ];
            itemTypeFilter(filters);
            if (itemId) { filters.push('and'); filters.push(['item', 'anyof', [String(itemId)]]); }
            if (locId && !isDead('transaction', 'filter', 'location')) { filters.push('and'); filters.push(['location', 'anyof', [String(locId)]]); }
            var cols = [search.createColumn({ name: 'trandate', sort: search.Sort.ASC }), 'tranid', 'quantity', 'item', 'line'];
            ['entity', 'statusref', 'quantityshiprecv', 'quantitycommitted', 'salesrep', 'otherrefnum', 'memomain'].forEach(function (c) {
                if (!isDead('transaction', 'column', c)) { cols.push(c); }
            });
            return { type: search.Type.TRANSACTION, filters: filters, columns: cols };
        }
        withSearch('transaction', soSpec, function (srch) {
            fetchAll(srch).forEach(function (r) {
                var qty = Math.abs(parseFloat(tval(r, 'quantity')) || 0);
                var shipped = Math.abs(parseFloat(tval(r, 'quantityshiprecv')) || 0);
                var remaining = round4(Math.max(0, qty - shipped));
                if (remaining <= 0) { return; } // this line is fully shipped even if the order is still open
                var committed = Math.min(remaining, Math.abs(parseFloat(tval(r, 'quantitycommitted')) || 0));
                var ref = orderRef(tval(r, 'tranid'), r.id);
                var lineSeq = tval(r, 'line');
                // committed 0 is usually "nothing received yet", but a line
                // marked Do Not Commit never gets a committed quantity even
                // when its units have been pulled and are standing in the
                // building. So the line is kept here and dropped further down
                // only if no pulled fulfillment turns up for it.
                out.push({
                    kind: 'order',
                    id: String(r.id),
                    ref: ref,
                    lineSeq: lineSeq,
                    customer: ttxt(r, 'entity') || '',
                    rep: ttxt(r, 'salesrep') || '',
                    po: cleanName(tval(r, 'otherrefnum'), 40),
                    memo: cleanName(tval(r, 'memomain'), 200),   // the order's own memo; 'memo' on a line row is that line's (the item description)
                    date: String(tval(r, 'trandate')),
                    item: String(tval(r, 'item')),
                    itemName: ttxt(r, 'item') || '',
                    qty: qty,
                    shipped: round4(shipped),
                    remaining: remaining,
                    committed: round4(committed),
                    backordered: round4(Math.max(0, remaining - committed)),
                    status: ttxt(r, 'statusref') || '',
                    url: recUrl('salesorder', r.id)
                });
            });
        });

        // Picked / packed fulfillments (BSG's labels: Pulled / Layaway) annotate
        // the order lines above; they never add rows of their own. Best effort:
        // an account without Pick, Pack, Ship simply has none (or rejects the
        // status values -> logged). A fulfillment line comes back twice from a
        // transaction search -- the item line and its cost-of-goods posting line
        // -- so the COGS rows are filtered out and, in case that filter is ever
        // rejected, the rows are de-duplicated by record + item.
        var pulled = [];
        if (!out.length) { return { ok: true, orders: out, truncated: truncated }; }
        // (out may hold Do Not Commit lines with committed 0 at this point --
        // the fulfillment search below is what says whether they are countable)
        try {
            // Only the fulfillments of the open orders found above. Without
            // this the search is every fulfillment BSG has ever made (the
            // third stage, Shipped, never leaves that status), oldest first:
            // under the old 5,000-row cap it returned years-old shipments
            // and never reached the ones on today's orders, and uncapped it
            // took half a minute.
            var soIds = [], soSeen = {};
            out.forEach(function (o) { if (!soSeen[o.id]) { soSeen[o.id] = true; soIds.push(o.id); } });
            var fromChunk = null;
            function ifSpec() {
                // No mainline filter: a fulfillment's header row is also its
                // first item line, and until the fulfillment ships that row is
                // the only one the first item has that is not a cost-of-goods
                // posting. Asking for mainline = F skipped the first item of
                // every pulled fulfillment, so a line with nothing committed
                // (a one-item order, say) never reached the list.
                var filters = [
                    ['type', 'anyof', ['ItemShip']], 'and',
                    ['status', 'anyof', UNSHIPPED_IF_STATUSES]
                ];
                if (fromChunk && !isDead('transaction', 'filter', 'createdfrom')) { filters.push('and'); filters.push(['createdfrom', 'anyof', fromChunk]); }
                if (!isDead('transaction', 'filter', 'cogs')) { filters.push('and'); filters.push(['cogs', 'is', 'F']); }
                itemTypeFilter(filters);
                if (itemId) { filters.push('and'); filters.push(['item', 'anyof', [String(itemId)]]); }
                if (locId && !isDead('transaction', 'filter', 'location')) { filters.push('and'); filters.push(['location', 'anyof', [String(locId)]]); }
                var cols = [search.createColumn({ name: 'trandate', sort: search.Sort.ASC }), 'tranid', 'quantity', 'item'];
                ['entity', 'statusref', 'createdfrom'].forEach(function (c) {
                    if (!isDead('transaction', 'column', c)) { cols.push(c); }
                });
                return { type: search.Type.TRANSACTION, filters: filters, columns: cols };
            }
            var seen = {};
            for (var c = 0; c < soIds.length; c += 900) {
              fromChunk = soIds.slice(c, c + 900);
              withSearch('transaction', ifSpec, function (srch) {
                fetchAll(srch).forEach(function (r) {
                    var qty = Math.abs(parseFloat(tval(r, 'quantity')) || 0);
                    if (qty <= 0) { return; }
                    var key = String(r.id) + ':' + String(tval(r, 'item'));
                    if (seen[key]) { return; }
                    seen[key] = true;
                    var from = ttxt(r, 'createdfrom');           // "Sales Order #JH-SO625"
                    var m = /#\s*(\S+)/.exec(from);
                    var ref = m ? orderRef(m[1], '') : ('IF ' + String(tval(r, 'tranid') || r.id));
                    pulled.push({ ref: ref, item: String(tval(r, 'item')), qty: qty, pulledStatus: pulledWord(ttxt(r, 'statusref')) });
                });
              });
              if (isDead('transaction', 'filter', 'createdfrom')) { break; }   // unfiltered: one pass already read everything
            }
        } catch (e) {
            log.audit({ title: 'invcount: picked/packed fulfillment search skipped', details: userErr(e) });
        }
        // If the item-type join filter was rejected, do the same check through
        // the item search the count list uses (one query per 1,000 items).
        if (isDead('transaction', 'filter', 'item.type')) {
            var ids = {}, list = [];
            out.forEach(function (e) { if (e.item && !ids[e.item]) { ids[e.item] = true; list.push(e.item); } });
            var countable = {};
            for (var i = 0; i < list.length; i += 1000) {
                var chunk = list.slice(i, i + 1000);
                withSearch('item', function () {
                    return { type: search.Type.ITEM, filters: [['type', 'anyof', CONFIG.ITEM_TYPES], 'and', ['internalid', 'anyof', chunk]], columns: ['internalid'] };
                }, function (srch) {
                    srch.run().each(function (r) { countable[String(r.id)] = true; return true; });
                });
            }
            out = out.filter(function (e) { return countable[e.item]; });
        }

        // A pulled / packed fulfillment's units are normally already inside
        // its order line's committed quantity, so it only annotates that line.
        // When the same item has two lines on one order, the fulfillment
        // search can't tell which line it came from either; an unclaimed line
        // is preferred so two picks split across two lines rather than both
        // landing on the first.
        pulled.forEach(function (f) {
            var target = null;
            for (var i = 0; i < out.length; i++) {
                if (out[i].ref === f.ref && out[i].item === f.item && out[i].pulled == null) { target = out[i]; break; }
            }
            if (!target) {
                for (var j = 0; j < out.length; j++) { if (out[j].ref === f.ref && out[j].item === f.item) { target = out[j]; break; } }
            }
            if (target) { target.pulled = round4((target.pulled || 0) + f.qty); if (!target.pulledStatus || !/not yet shipped/.test(f.pulledStatus)) { target.pulledStatus = f.pulledStatus; } }
        });
        // Now that every fulfillment of the order is read, the ones that have
        // really shipped are in here too -- and they are already in the
        // order line's own shipped quantity. What is still standing in the
        // building is the difference.
        out.forEach(function (o) {
            if (o.pulled == null) { return; }
            o.pulled = round4(Math.max(0, o.pulled - (o.shipped || 0)));
            if (!(o.pulled > 0)) { delete o.pulled; delete o.pulledStatus; }
        });
        // Do Not Commit: NetSuite commits nothing to the line, so the pulled
        // quantity is the only signal that those units are in the building.
        // It becomes what there is to count, capped at what the order still
        // has open. Everything left with nothing committed and nothing pulled
        // has not been received and is not listed.
        out.forEach(function (o) {
            if (!(o.committed > 0) && o.pulled > 0) {
                o.committed = round4(Math.min(o.remaining, o.pulled));
                o.backordered = round4(Math.max(0, o.remaining - o.committed));
                o.uncommitted = true;
            }
        });
        out = out.filter(function (o) { return o.committed > 0; });
        // Two lines of the same item on the same order -- two decoration jobs
        // on one blank, say -- are ticked and tracked separately by folding
        // in the line's own sequence number, but ONLY when there really are
        // two of them left standing here: an item with just one countable
        // line for the order keeps the plain order ref as its key, exactly
        // as before this line-aware keying existed (a backordered sibling
        // line dropped by the filter just above must not count towards
        // "two" -- it was never listed or tickable). Otherwise a tick made
        // before this shipped -- stored under the old bare-ref key -- would
        // never match the one true current line's new ref#lineSeq key, so
        // it would show as untouched and get ticked a second time, adding
        // the same units twice.
        var byRefItem = {};
        out.forEach(function (o) { var k = o.ref + '' + o.item; (byRefItem[k] = byRefItem[k] || []).push(o); });
        out.forEach(function (o) {
            var siblings = byRefItem[o.ref + '' + o.item];
            o.key = (siblings.length > 1 && o.lineSeq !== '' && o.lineSeq != null) ? o.ref + '#' + o.lineSeq : o.ref;
            delete o.lineSeq;
        });
        return { ok: true, orders: out, truncated: truncated };
    }

    function idList(raw, max) {
        var seen = {}, out = [];
        (Array.isArray(raw) ? raw : []).forEach(function (v) {
            var id = posInt(v);
            if (id && !seen[id]) { seen[id] = true; out.push(String(id)); }
        });
        return out.slice(0, max);
    }

    function refreshOnHand(body) {
        var ids = idList(body.ids, 500);
        var locId = multiLocation() ? posInt(body.loc) : null;
        return { ok: true, items: lookupOnHand(ids, locId) };
    }

    // ---------------------------------------------------------------- submit --

    function cleanRef(v) {
        return String(v == null ? '' : v).replace(/[^A-Za-z0-9#_\-. ]/g, '').trim().slice(0, 30);
    }
    // A person's name (or a display time) as the page reports it: control
    // characters out, whitespace collapsed, capped so a memo cannot be flooded.
    function cleanName(v, max) {
        return String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max || 60);
    }

    // A line is { item, count } plus, optionally, who keyed it (by) and the open
    // orders the counter ticked to account for units that are pulled, packed, at
    // the decorator or waiting for pickup: orders:[{ ref, qty }]. Both go on the
    // line memo, so a doubtful count can be traced back to a person.
    function normalizeLines(raw) {
        var seen = {}, out = [];
        (Array.isArray(raw) ? raw : []).forEach(function (l) {
            if (!l) { return; }
            var id = posInt(l.item);
            // reset: a full year-end count's "nobody counted this, so it is
            // not here" line. It is a count of 0 with nothing behind it.
            var reset = l.reset === true;
            var count = reset ? 0 : parseFloat(l.count);
            if (!id || !isFinite(count) || count < 0) { return; }
            if (reset) {
                if (!seen[id]) { seen[id] = { item: String(id), count: 0, orders: [], by: '', ids: [], seen: [], reset: true }; out.push(seen[id]); }
                return;      // an item that also carries a real count keeps the real count
            }
            var orders = cleanOrders(l.orders);
            // seen: the shared count lines behind this total as the administrator
            // saw them (id, shelf, ticked orders); they are marked posted afterwards,
            // and a line that has changed since makes the submit stale.
            var seenLines = (Array.isArray(l.seen) ? l.seen : []).slice(0, 50).map(function (x) {
                return { id: posInt(x && x.id), shelf: round4(parseFloat(x && x.shelf) || 0), orders: cleanOrders(x && x.orders) };
            }).filter(function (x) { return !!x.id; });
            var ids = seenLines.length ? seenLines.map(function (x) { return String(x.id); }) : idList(l.ids, 50);
            var line = { item: String(id), count: round4(count), orders: orders, by: cleanName(l.by, 160), ids: ids, seen: seenLines };
            if (seen[id]) { seen[id].count = line.count; seen[id].orders = orders; seen[id].by = line.by; seen[id].ids = ids; seen[id].seen = seenLines; seen[id].reset = false; return; } // same item twice: last wins
            seen[id] = line;
            out.push(line);
        });
        return out;
    }

    function lineMemo(l) {
        if (l.reset) { return 'Not counted in full count; on hand ' + l.onhand + '; reset to 0'; }
        var memo = 'Counted ' + l.count;
        if (l.orders && l.orders.length) {
            var total = 0;
            l.orders.forEach(function (o) { total += o.qty; });
            memo += ' (incl. ' + round4(total) + ' on open orders: ' + l.orders.map(function (o) { return o.ref; }).join(', ') + ')';
        }
        return memo + '; on hand ' + l.onhand + (l.by ? '; counted by ' + l.by : '');
    }

    function defaultMemo() {
        var d = new Date();
        var who = '';
        try { who = runtime.getCurrentUser().name || ''; } catch (e) { /* ignore */ }
        return CONFIG.MEMO_PREFIX + ' ' + d.toISOString().slice(0, 10) + (who ? ' - ' + who : '');
    }

    function locationSubsidiary(locId) {
        if (!locId) { return null; }
        try {
            var f = search.lookupFields({ type: search.Type.LOCATION, id: locId, columns: ['subsidiary'] });
            var v = f && f.subsidiary;
            if (Array.isArray(v)) { v = v.length ? v[0].value : null; }
            return posInt(v);
        } catch (e) {
            return null; // not OneWorld, or no permission on the location record
        }
    }

    function currentUserSubsidiary() {
        try { return posInt(runtime.getCurrentUser().subsidiary); } catch (e) { return null; }
    }

    function submitCount(body) {
        if (!canSubmit()) {
            return { ok: false, error: 'Your role cannot post inventory adjustments. Export the sheet and hand it to an administrator.' };
        }
        var lines = normalizeLines(body.lines);
        if (!lines.length) { return { ok: false, error: 'Nothing to submit -- enter at least one count.' }; }
        if (lines.length > CONFIG.MAX_LINES_PER_ADJUSTMENT) {
            return { ok: false, error: 'Too many lines in one request (max ' + CONFIG.MAX_LINES_PER_ADJUSTMENT + ').' };
        }
        var locId = multiLocation() ? posInt(body.loc) : null;
        if (multiLocation() && !locId) { return { ok: false, error: 'Pick a location first.' }; }
        var accountId = posInt(CONFIG.ADJUSTMENT_ACCOUNT_ID) || posInt(body.account);
        if (!accountId) { return { ok: false, error: 'Pick an adjustment account first.' }; }
        var memo = String(body.memo || '').trim().slice(0, 999) || defaultMemo();

        // Shared count: every open line for these items must be in this submit,
        // holding the value the administrator saw. A line that is missing, or
        // has changed since (a counter re-keyed it), makes the total stale --
        // reload rather than post it.
        // A full count's reset lines ride the same check: a reset says "nobody
        // counted this", so an open count line for that item -- keyed after
        // the administrator reviewed the list -- makes it stale too.
        var resets = lines.filter(function (l) { return l.reset; });
        var shared = resets.length > 0 || lines.some(function (l) { return l.ids.length > 0; });
        if (shared) {
            requireShared();
            var carried = {};
            lines.forEach(function (l) {
                l.ids.forEach(function (id) { carried[id] = true; });
                l.seen.forEach(function (x) { carried[String(x.id)] = x; });
            });
            var SF = CONFIG.SHARED_FIELDS, stale = {};
            sharedRows(sharedLocFilter([[SF.posted, 'is', 'F'], 'and', [SF.item, 'anyof', lines.map(function (l) { return l.item; })]], locId))
                .forEach(function (r) {
                    var sv = carried[r.id];
                    var changed = sv && typeof sv === 'object' && (round4(r.shelf) !== sv.shelf || JSON.stringify(r.orders) !== JSON.stringify(sv.orders));
                    if (!sv || changed) { stale[r.item] = r.name || ('item ' + r.item); }
                });
            var staleItems = Object.keys(stale);
            if (staleItems.length) {
                return { ok: false, stale: staleItems.map(function (i) { return { item: i, name: stale[i] }; }),
                    error: 'New counts arrived for ' + staleItems.length + ' item' + (staleItems.length === 1 ? '' : 's') + ' after the sheet was loaded ('
                        + staleItems.slice(0, 3).map(function (i) { return stale[i]; }).join(', ') + (staleItems.length > 3 ? ', …' : '') + '). The sheet has been reloaded -- check them and submit again.' };
            }
        }

        // Fresh on-hand, right now, server side -- the page's numbers may be hours old.
        var current = lookupOnHand(lines.map(function (l) { return l.item; }), locId);
        var candidates = [], skipped = [], blocked = [];
        // An item whose count was posted in the last few days WAS counted,
        // whatever the page thought when it built its reset list.
        var justPosted = resets.length ? recentlyPosted(locId, resets.map(function (l) { return l.item; })) : { items: {} };
        if (justPosted.truncated) { return { ok: false, error: 'Too many recently posted count lines to check the full count safely. Nothing was posted.' }; }
        lines.forEach(function (l) {
            var it = current[l.item];
            if (l.reset && justPosted.items[l.item]) {
                blocked.push({ item: l.item, name: it && it.name, count: 0, reset: true, reason: 'Counted and posted in the last ' + CONFIG.FULL_COUNT_RECENT_DAYS + ' days -- left as it is, not reset.' });
                return;
            }
            if (!it) {
                blocked.push({ item: l.item, count: l.count, reason: 'Not found: inactive, not an inventory item, or not stocked at this location.' });
                return;
            }
            if (it.blocked) {
                blocked.push({ item: l.item, name: it.name, count: l.count, reason: 'Needs inventory detail (' + it.blocked + ') -- adjust this one manually.' });
                return;
            }
            candidates.push({ item: l.item, name: it.name, count: l.count, onhand: it.onhand, orders: l.orders, by: l.by, ids: l.ids, reset: !!l.reset });
        });
        // Shared lines behind the counts that went through (posted or already
        // matching) are marked posted so they leave everyone's open sheet;
        // blocked ones stay open, with the reason on the page.
        function finish(out) {
            if (shared) {
                var toMark = [];
                out.applied.concat(out.skipped).forEach(function (l) { toMark = toMark.concat(l.ids || []); });
                var m = markLines(toMark, out.adjustment ? posInt(out.adjustment.id) : null);
                out.marked = m.marked.length;
                out.unmarked = m.unmarked;
            }
            return out;
        }
        // A count of a few thousand items is sent in batches, but it is one
        // count and belongs in ONE adjustment: after the first batch makes the
        // record, every later batch adds its lines to that same one.
        var addTo = posInt(body.adjustment);
        if (!candidates.length) {
            return finish({ ok: true, adjustment: addTo ? adjustmentRef(addTo) : null, applied: [], skipped: skipped, blocked: blocked, message: 'Nothing on this sheet could be adjusted.' });
        }

        var rec;
        if (addTo) {
            rec = record.load({ type: record.Type.INVENTORY_ADJUSTMENT, id: addTo, isDynamic: true });
        } else {
            rec = record.create({ type: record.Type.INVENTORY_ADJUSTMENT, isDynamic: true });
            var subId = posInt(CONFIG.SUBSIDIARY_ID) || locationSubsidiary(locId) || currentUserSubsidiary();
            if (subId) { trySet(rec, 'subsidiary', subId); }
            rec.setValue({ fieldId: 'account', value: accountId });
            if (locId) { trySet(rec, 'adjlocation', locId); }
            rec.setValue({ fieldId: 'trandate', value: new Date() });
            rec.setValue({ fieldId: 'memo', value: memo });
        }

        var applied = [];
        candidates.forEach(function (l) {
            rec.selectNewLine({ sublistId: 'inventory' });
            rec.setCurrentSublistValue({ sublistId: 'inventory', fieldId: 'item', value: l.item });
            if (locId) { rec.setCurrentSublistValue({ sublistId: 'inventory', fieldId: 'location', value: locId }); }
            // Prefer the on-hand NetSuite itself just sourced onto the line over the
            // search value: it is the number the adjustment is applied against.
            var sourced = parseFloat(rec.getCurrentSublistValue({ sublistId: 'inventory', fieldId: 'quantityonhand' }));
            if (isFinite(sourced)) { l.onhand = sourced; }
            l.delta = round4(l.count - l.onhand);
            if (l.delta === 0) {
                rec.cancelLine({ sublistId: 'inventory' });
                skipped.push(l);
                return;
            }
            rec.setCurrentSublistValue({ sublistId: 'inventory', fieldId: 'adjustqtyby', value: l.delta });
            trySetLine(rec, 'memo', lineMemo(l).slice(0, 999));
            rec.commitLine({ sublistId: 'inventory' });
            applied.push(l);
        });

        if (!applied.length) {
            return finish({ ok: true, adjustment: addTo ? adjustmentRef(addTo) : null, applied: [], skipped: skipped, blocked: blocked,
                message: addTo ? '' : 'Every count already matches on-hand -- no adjustment needed.' });
        }

        var id = rec.save({ enableSourcing: true, ignoreMandatoryFields: false });
        log.audit({
            title: 'invcount: adjustment ' + id + (addTo ? ' (added to)' : ' (created)'),
            details: applied.length + ' lines (' + applied.filter(function (l) { return l.reset; }).length + ' reset to 0 as not counted), ' + skipped.length + ' unchanged, ' + blocked.length + ' blocked; location ' + (locId || 'n/a') + '; account ' + accountId
        });
        return finish({
            ok: true,
            adjustment: adjustmentRef(id),
            applied: applied, skipped: skipped, blocked: blocked
        });
    }
    // The adjustment's number and link, for the done page. Both are cosmetic:
    // an account that will not hand them over still gets the id.
    function adjustmentRef(id) {
        var tranid = '';
        try { tranid = search.lookupFields({ type: search.Type.INVENTORY_ADJUSTMENT, id: id, columns: ['tranid'] }).tranid || ''; }
        catch (e) { /* cosmetic */ }
        var recUrl = '';
        try { recUrl = url.resolveRecord({ recordType: 'inventoryadjustment', recordId: id, isEditMode: false }); }
        catch (e2) { /* cosmetic */ }
        return { id: String(id), tranid: String(tranid), url: recUrl };
    }

    // ---------------------------------------------------------------- shared --
    // The shared count. Every device's lines are kept in a custom record so
    // one administrator can review and post everyone's count at once. A line
    // is one (item, counter, device) at a location and stays open until it is
    // posted; two counters on the same item are two lines, which the
    // administrator's sheet adds up. Without the record type the page runs as
    // it always did: one sheet per device, submitted from that device.

    function sharedOn() { return !!CONFIG.SHARED_RECORD; }

    // Can the record be searched with every field we need? Anything missing
    // comes back by name so the setup notice can say exactly what to add.
    function sharedStatus() {
        if (!sharedOn()) { return { ready: false, off: true }; }
        var F = CONFIG.SHARED_FIELDS;
        var cols = Object.keys(F).map(function (k) { return F[k]; });
        try {
            search.create({ type: CONFIG.SHARED_RECORD, filters: [[F.posted, 'is', 'F']], columns: cols }).run().getRange({ start: 0, end: 1 });
            return { ready: true };
        } catch (e) {
            var rf = rejectedField(e);
            return { ready: false, missing: rf ? rf.name : '', error: userErr(e) };
        }
    }
    // The optional counted-at field's id, or null when the record does not
    // have it (yet). Asked of NetSuite once and remembered: an hour when it
    // is there, five minutes when it is not, so adding the field takes
    // effect without touching the script.
    var countedAtMemo;
    function countedAtField() {
        var f = CONFIG.SHARED_COUNTED_AT;
        if (!f || !sharedOn()) { return null; }
        if (countedAtMemo !== undefined) { return countedAtMemo; }
        var c = deadCache(), key = 'counted_at_v1:' + f, hit = null;
        if (c) { try { hit = c.get({ key: key }); } catch (e) { hit = null; } }
        if (hit === 'y' || hit === 'n') { countedAtMemo = hit === 'y' ? f : null; return countedAtMemo; }
        var ok = true;
        try { search.create({ type: CONFIG.SHARED_RECORD, filters: [[CONFIG.SHARED_FIELDS.posted, 'is', 'F']], columns: [f] }).run().getRange({ start: 0, end: 1 }); }
        catch (e2) { ok = false; }
        countedAtMemo = ok ? f : null;
        if (c) { try { c.put({ key: key, value: ok ? 'y' : 'n', ttl: ok ? 3600 : 300 }); } catch (e3) { /* best effort */ } }
        return countedAtMemo;
    }
    function requireShared() {
        var st = sharedStatus();
        if (!st.ready) { throw new Error(st.off ? 'The shared count is switched off.' : 'The shared count is not set up: ' + (st.error || 'record type missing')); }
    }

    // The employee this request's lines belong to: the signed-in user's id
    // whenever it is an employee record. That includes negative ids -- BSG's
    // original administrator (Jeff) IS employee -5; NetSuite numbered the
    // account's first employee that way and an internal id cannot be changed
    // -- so anything but 0 and -4 (an anonymous request) is checked against
    // the employee list. A login that is no employee at all is matched to one
    // by e-mail, then by name. The answer is remembered for a day.
    var counterResolved = { key: '', id: null, tried: '' };
    function anyInt(v) {
        var n = parseInt(v, 10);
        return isFinite(n) && n !== 0 ? n : null;
    }
    function sharedUser() {
        var u;
        try { u = runtime.getCurrentUser(); } catch (e) { return null; }
        var raw = anyInt(u.id);
        if (raw && raw > 0) { return raw; }
        var email = '', name = '';
        try { email = cleanName(u.email, 120).toLowerCase(); } catch (e1) { /* ignore */ }
        try { name = cleanName(u.name, 120); } catch (e2) { /* ignore */ }
        var key = 'counter_v1:' + String(u.id) + ':' + email + ':' + name;
        if (counterResolved.key === key && counterResolved.id) { return counterResolved.id; }   // a miss is retried: the record may just have been fixed
        var checkId = raw && raw !== -4;
        counterResolved = { key: key, id: null, tried: [checkId ? 'internal id ' + raw : '', email ? 'e-mail ' + email : '', name ? 'name "' + name + '"' : ''].filter(Boolean).join(', ') };
        var c = deadCache();
        if (c) { try { var hit = anyInt(c.get({ key: key })); if (hit) { counterResolved.id = hit; return hit; } } catch (e3) { /* miss */ } }
        var id = checkId && employeeExists(raw) ? raw : findEmployee(email, name);
        if (id && c) { try { c.put({ key: key, value: String(id), ttl: 86400 }); } catch (e4) { /* best effort */ } }
        counterResolved.id = id;
        return id;
    }
    function employeeExists(id) {
        var n = 0;
        try {
            search.create({ type: 'employee', filters: [['internalid', 'anyof', [String(id)]], 'and', ['isinactive', 'is', 'F']], columns: ['internalid'] })
                .run().each(function () { n++; return false; });
        } catch (e) {
            log.error({ title: 'invcount: could not check employee ' + id, details: safeErr(e) });
        }
        if (n) { log.audit({ title: 'invcount: signed-in user is employee ' + id, details: 'a non-positive id that is a real employee record' }); }
        return n > 0;
    }
    function findEmployee(email, name) {
        if (!email && !name) { return null; }
        var any = [];
        if (email) { any.push(['email', 'is', email]); }
        if (name) {
            if (any.length) { any.push('or'); }
            any.push(['entityid', 'is', name]);
            var parts = name.split(' ');
            if (parts.length > 1) { any.push('or'); any.push([['firstname', 'is', parts[0]], 'and', ['lastname', 'is', parts[parts.length - 1]]]); }
        }
        var rows = [];
        try {
            search.create({ type: 'employee', filters: [['isinactive', 'is', 'F'], 'and', any], columns: ['internalid', 'email', 'entityid'] })
                .run().each(function (r) { rows.push({ id: anyInt(r.id), email: String(r.getValue('email') || '').toLowerCase(), name: String(r.getValue('entityid') || '') }); return rows.length < 20; });
        } catch (e) {
            log.error({ title: 'invcount: employee lookup for the signed-in login failed', details: safeErr(e) });
            return null;
        }
        rows = rows.filter(function (r) { return !!r.id; });
        var best = rows.filter(function (r) { return email && r.email === email; })[0]
            || rows.filter(function (r) { return name && r.name === name; })[0]
            || rows[0];
        if (best) { log.audit({ title: 'invcount: login matched to employee ' + best.id, details: 'login without an employee id resolved by ' + (email && best.email === email ? 'e-mail' : 'name') + ': ' + best.name }); }
        return best ? best.id : null;
    }
    // Why sharedUser() came back empty, with what NetSuite actually reported,
    // so the page (and the execution log) can say more than "no user". -4 is
    // NetSuite's id for an anonymous request; 0 or blank is no session at all;
    // another negative id is a login without an employee record of its own.
    function noUserReason() {
        var id = '', name = '', role = '', roleId = '';
        try { var u = runtime.getCurrentUser(); id = String(u.id); name = String(u.name || ''); role = String(u.role || ''); roleId = String(u.roleId || ''); }
        catch (e) { id = 'error: ' + userErr(e); }
        var why = 'No signed-in user: NetSuite reports user id "' + id + '"' + (name ? ', name "' + name + '"' : '') + (role || roleId ? ', role ' + role + (roleId ? ' (' + roleId + ')' : '') : '') + '.';
        if (counterResolved.tried) { why += ' No active employee record matched this login by ' + counterResolved.tried + ' -- give the employee record the login\'s e-mail address (or the same name), then reload.'; }
        log.audit({ title: 'invcount: request without a usable user id', details: why });
        return why;
    }
    // A browser's id for its own lines: letters and digits, long enough not to
    // collide with another tablet's.
    function cleanDevice(v) {
        var s = String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
        return s.length >= 8 ? s : '';
    }
    // Ticked order lines one count line may carry. A popular blank can sit on
    // far more than a few dozen open orders, and "Select all" ticks every one
    // of them: the old cap of 30 kept the first 30 and dropped the rest
    // without a word, so the saved line came up short by those units while
    // the counter's own screen still showed them. Anything over this is
    // refused out loud (see syncLines), never trimmed.
    var ORDERS_MAX = 500;
    function cleanOrders(raw) {
        var out = [];
        (Array.isArray(raw) ? raw : []).slice(0, ORDERS_MAX).forEach(function (o) {
            var ref = cleanRef(o && o.ref), qty = parseFloat(o && o.qty);
            // key tells apart two lines of one item on one order (two
            // decoration jobs on the same blank, say); older saved data and
            // an account where 'line' was rejected have none, so it falls
            // back to the ref, same as before this existed.
            var key = cleanRef(o && o.key) || ref;
            if (ref && isFinite(qty) && qty > 0) { out.push({ ref: ref, key: key, qty: round4(qty) }); }
        });
        return out;
    }
    function parseOrdersJson(s) {
        try { return cleanOrders(JSON.parse(String(s || '[]'))); } catch (e) { return []; }
    }
    function sharedLocFilter(filters, locId) {
        if (locId) { filters.push('and'); filters.push([CONFIG.SHARED_FIELDS.location, 'anyof', [String(locId)]]); }
        return filters;
    }
    function remainingUsage() {
        try { return runtime.getCurrentScript().getRemainingUsage(); } catch (e) { return 1000; }
    }
    // Who this device is and where it is counting, or why the request cannot go on.
    function deviceGuard(body) {
        var uid = sharedUser();
        if (!uid) { return { error: noUserReason() }; }
        var device = cleanDevice(body.device);
        if (!device) { return { error: 'This device has no id yet; reload the page.' }; }
        var locId = multiLocation() ? posInt(body.loc) : null;
        if (multiLocation() && !locId) { return { error: 'Pick a location first.' }; }
        return { uid: uid, device: device, locId: locId };
    }

    // Count lines matching the filters, as plain objects. Paged in 1,000s up to
    // 5,000 -- more than a full physical count of BSG's catalog.
    function sharedRows(filters) {
        var F = CONFIG.SHARED_FIELDS;
        var cols = [F.item, F.shelf, F.orders, F.onhand, F.counter, F.device, F.label, F.posted, F.adjustment, search.createColumn({ name: 'lastmodified', sort: search.Sort.DESC })];
        var CA = countedAtField();
        if (CA) { cols.push(CA); }
        var rs = search.create({ type: CONFIG.SHARED_RECORD, filters: filters, columns: cols }).run();
        var rows = [], start = 0, MAX = 5000;
        function num(v) { return v === '' || v == null ? null : parseFloat(v); }
        while (start < MAX) {
            var chunk = rs.getRange({ start: start, end: Math.min(start + 1000, MAX) });
            chunk.forEach(function (r) {
                var posted = r.getValue(F.posted);
                rows.push({
                    id: String(r.id),
                    item: String(r.getValue(F.item) || ''),
                    name: String(r.getText(F.item) || ''),
                    shelf: num(r.getValue(F.shelf)) || 0,
                    orders: parseOrdersJson(r.getValue(F.orders)),
                    onhand: num(r.getValue(F.onhand)),
                    counter: String(r.getValue(F.counter) || ''),
                    counterName: String(r.getText(F.counter) || ''),
                    device: String(r.getValue(F.device) || ''),
                    label: String(r.getValue(F.label) || ''),
                    posted: posted === true || posted === 'T',
                    adjustment: String(r.getValue(F.adjustment) || ''),
                    countedAt: CA ? String(r.getValue(CA) || '') : '',
                    at: String((CA && r.getValue(CA)) || r.getValue('lastmodified') || ''),
                    seq: rows.length     // 0 = saved most recently; 'at' is display text and does not sort
                });
            });
            if (chunk.length < 1000) { break; }
            start += 1000;
        }
        return rankByCount(rows);
    }

    // seq says which line is the latest: 0 first. It starts as the order the
    // lines were last SAVED in; where lines carry a counted-at stamp it
    // becomes the order they were last COUNTED in (an ISO time, so it sorts
    // as text). A line with no stamp predates the field and ranks behind
    // every stamped one, in save order among its own kind. The rows
    // themselves stay in the order the search returned them.
    function rankByCount(rows) {
        if (!rows.some(function (r) { return !!r.countedAt; })) { return rows; }
        rows.slice().sort(function (a, b) {
            if (a.countedAt === b.countedAt) { return a.seq - b.seq; }
            return a.countedAt > b.countedAt ? -1 : 1;
        }).forEach(function (r, i) { r.seq = i; });
        return rows;
    }

    // A device pushes the lines it changed and the items it removed. One
    // search finds what it already has open, then each line is updated or
    // created; the device's label rides along so the administrator can tell
    // "Warehouse tablet 1" from "Retail iPad".
    function syncLines(body) {
        requireShared();
        var g = deviceGuard(body);
        if (g.error) { return { ok: false, error: g.error }; }
        var F = CONFIG.SHARED_FIELDS, label = cleanName(body.label, 40);
        var ups = (Array.isArray(body.upserts) ? body.upserts : []).slice(0, CONFIG.SYNC_MAX_LINES);
        var dels = idList(body.deletes, CONFIG.SYNC_MAX_LINES);
        var items = {};
        ups.forEach(function (u) { var id = posInt(u && u.item); if (id) { items[id] = true; } });
        dels.forEach(function (d) { items[d] = true; });
        var itemIds = Object.keys(items);
        if (!itemIds.length) { return { ok: true, synced: 0, deleted: 0, errors: [] }; }
        var existing = {}, prior = {};
        sharedRows(sharedLocFilter([[F.counter, 'anyof', [String(g.uid)]], 'and', [F.device, 'is', g.device], 'and', [F.posted, 'is', 'F'], 'and', [F.item, 'anyof', itemIds]], g.locId))
            .forEach(function (r) { existing[r.item] = r.id; prior[r.item] = r; });
        var CA = countedAtField(), now = new Date().toISOString();
        var synced = 0, deleted = 0, errors = [];
        ups.forEach(function (u) {
            var id = posInt(u && u.item);
            if (!id) { return; }
            var shelf = parseFloat(u.shelf);
            if (!isFinite(shelf) || shelf < 0) { errors.push({ item: String(id), error: 'Bad count.' }); return; }
            if (Array.isArray(u.orders) && u.orders.length > ORDERS_MAX) {
                errors.push({ item: String(id), error: 'More than ' + ORDERS_MAX + ' open orders are ticked into this one item; untick some and count them on a second device.' });
                return;
            }
            var vals = {};
            vals[F.shelf] = round4(shelf);
            vals[F.orders] = JSON.stringify(cleanOrders(u.orders));
            vals[F.label] = label;
            // Counted now only if the count is new or different. A re-save of
            // the same numbers (a renamed device, on-hand filled in) leaves
            // the stamp alone, which is the whole point of having it.
            var was = prior[id];
            if (CA && (!was || round4(was.shelf) !== vals[F.shelf] || JSON.stringify(was.orders) !== vals[F.orders])) { vals[CA] = now; }
            var oh = parseFloat(u.onhand);
            if (isFinite(oh)) { vals[F.onhand] = oh; }
            try {
                if (existing[id]) {
                    record.submitFields({ type: CONFIG.SHARED_RECORD, id: existing[id], values: vals });
                } else {
                    var rec = record.create({ type: CONFIG.SHARED_RECORD });
                    // If the record type kept its Name field, give it one rather
                    // than fail the save; without a Name field this is a no-op.
                    trySet(rec, 'name', 'Item ' + id + ' · ' + g.device.slice(0, 8));
                    rec.setValue({ fieldId: F.item, value: id });
                    if (g.locId) { rec.setValue({ fieldId: F.location, value: g.locId }); }
                    rec.setValue({ fieldId: F.counter, value: g.uid });
                    rec.setValue({ fieldId: F.device, value: g.device });
                    rec.setValue({ fieldId: F.posted, value: false });
                    Object.keys(vals).forEach(function (k) { rec.setValue({ fieldId: k, value: vals[k] }); });
                    existing[id] = String(rec.save());
                }
                synced++;
            } catch (e) { errors.push({ item: String(id), error: userErr(e) }); }
        });
        dels.forEach(function (d) {
            if (!existing[d]) { return; }
            try { record.delete({ type: CONFIG.SHARED_RECORD, id: existing[d] }); deleted++; }
            catch (e) { errors.push({ item: String(d), error: userErr(e) }); }
        });
        return { ok: true, synced: synced, deleted: deleted, errors: errors };
    }

    // This device's own open lines, so a reloaded or wiped browser gets them back.
    function mineLines(params) {
        requireShared();
        var g = deviceGuard(params);
        if (g.error) { return { ok: false, error: g.error }; }
        var F = CONFIG.SHARED_FIELDS;
        var rows = sharedRows(sharedLocFilter([[F.counter, 'anyof', [String(g.uid)]], 'and', [F.device, 'is', g.device], 'and', [F.posted, 'is', 'F']], g.locId));
        return { ok: true, lines: rows.map(function (r) { return { id: r.id, item: r.item, name: r.name, shelf: r.shelf, orders: r.orders, onhand: r.onhand, at: r.at }; }) };
    }

    // What every device but the asking one has done at the location: each
    // ticked open order (so a counter walking the floor sees what has already
    // been found) and each counted item (so the count list shows it counted,
    // by whom, and nobody counts a shelf twice without meaning to).
    function sharedTicks(params) {
        requireShared();
        var g = deviceGuard(params);
        if (g.error) { return { ok: false, error: g.error }; }
        var F = CONFIG.SHARED_FIELDS, out = [], lines = [];
        sharedRows(sharedLocFilter([[F.posted, 'is', 'F']], g.locId)).forEach(function (r) {
            if (r.device === g.device) { return; }
            var on = 0;
            r.orders.forEach(function (o) { on += Number(o.qty) || 0; out.push({ item: r.item, ref: o.ref, key: o.key || o.ref, qty: o.qty, name: r.counterName, label: r.label }); });
            lines.push({ item: r.item, shelf: r.shelf, on: round4(on), name: r.counterName, label: r.label, at: r.at });
        });
        return { ok: true, ticks: out, lines: lines };
    }

    // ---------------------------------------------------------------- presence --
    // Who is counting right now, as each device reports it about once a
    // minute: how many lines it holds, how many of those have NOT reached
    // NetSuite, why not, and whether its counter has said they are finished.
    // The count lines themselves cannot answer any of that -- a device whose
    // saves are failing has, by definition, saved nothing to look at. That
    // was the September test run: a counter's screen said "retrying", the
    // administrator's sheet showed nothing wrong, and nobody knew to ask.
    // Kept in N/cache, one entry per device plus a list of devices per
    // location: it is a status board, not a record, and is allowed to be
    // forgotten after a day.
    var PRESENCE_TTL = 86400;
    function presenceKey(locId, device) { return 'presence_v1:' + (locId || 'all') + ':' + device; }
    function presenceIndexKey(locId) { return 'presence_idx_v1:' + (locId || 'all'); }
    function recordPresence(body) {
        if (!sharedOn()) { return { ok: true, stored: false }; }
        var g = deviceGuard(body);
        if (g.error) { return { ok: false, error: g.error }; }
        var c = deadCache();
        if (!c) { return { ok: true, stored: false }; }
        var name = '';
        try { name = runtime.getCurrentUser().name || ''; } catch (e) { name = ''; }
        var done = body.done === true;
        var rec = {
            device: g.device, uid: String(g.uid), name: cleanName(name, 60), label: cleanName(body.label, 40),
            lines: Math.max(0, parseInt(body.lines, 10) || 0), pending: Math.max(0, parseInt(body.pending, 10) || 0),
            note: cleanName(body.note, 160), done: done, doneAt: done ? (parseInt(body.doneAt, 10) || Date.now()) : 0,
            version: cleanName(body.version, 20), seen: Date.now()
        };
        try {
            c.put({ key: presenceKey(g.locId, g.device), value: JSON.stringify(rec), ttl: PRESENCE_TTL });
            var idx = [];
            try { idx = JSON.parse(c.get({ key: presenceIndexKey(g.locId) }) || '[]'); } catch (e2) { idx = []; }
            if (!Array.isArray(idx)) { idx = []; }
            if (idx.indexOf(g.device) === -1) {
                idx.push(g.device);
                c.put({ key: presenceIndexKey(g.locId), value: JSON.stringify(idx.slice(-200)), ttl: PRESENCE_TTL });
            }
        } catch (e3) {
            return { ok: true, stored: false };
        }
        return { ok: true, stored: true };
    }
    // Every device heard from in the last day at the location. 'age' is
    // worked out here, on the server's clock, so a tablet with the wrong
    // time does not look asleep (or awake) when it is not.
    function presenceList(locId) {
        var c = deadCache(), out = [];
        if (!c) { return out; }
        var idx = [];
        try { idx = JSON.parse(c.get({ key: presenceIndexKey(locId) }) || '[]'); } catch (e) { idx = []; }
        if (!Array.isArray(idx)) { return out; }
        var now = Date.now();
        idx.forEach(function (device) {
            var rec = null;
            try { rec = JSON.parse(c.get({ key: presenceKey(locId, device) }) || 'null'); } catch (e2) { rec = null; }
            if (!rec || !rec.seen) { return; }
            rec.age = Math.max(0, now - rec.seen);
            delete rec.uid;
            out.push(rec);
        });
        out.sort(function (a, b) { return (a.name + a.label) < (b.name + b.label) ? -1 : 1; });
        return out;
    }

    // Every open line at the location, for the administrator's merged sheet.
    function sessionLines(params) {
        requireShared();
        if (!canSubmit()) { return { ok: false, error: 'Your role cannot review the shared count.' }; }
        var locId = multiLocation() ? posInt(params.loc) : null;
        if (multiLocation() && !locId) { return { ok: false, error: 'Pick a location first.' }; }
        var F = CONFIG.SHARED_FIELDS;
        var rows = sharedRows(sharedLocFilter([[F.posted, 'is', 'F']], locId));
        var devices = [];
        try { devices = presenceList(locId); } catch (e) { devices = []; }
        return { ok: true, lines: rows, truncated: rows.length >= 5000, devices: devices };
    }

    // Marks lines posted, with the adjustment that took them. Stops short of the
    // governance limit and hands back what is left for the page to retry.
    function markLines(ids, adjustmentId) {
        var F = CONFIG.SHARED_FIELDS, marked = [], unmarked = [];
        var vals = {};
        vals[F.posted] = true;
        if (adjustmentId) { vals[F.adjustment] = adjustmentId; }
        ids.forEach(function (id) {
            if (unmarked.length || remainingUsage() < 40) { unmarked.push(id); return; }
            try { record.submitFields({ type: CONFIG.SHARED_RECORD, id: id, values: vals }); marked.push(id); }
            catch (e) { unmarked.push(id); log.error({ title: 'invcount: could not mark count line ' + id + ' posted', details: safeErr(e) }); }
        });
        return { marked: marked, unmarked: unmarked };
    }
    function markPosted(body) {
        requireShared();
        if (!canSubmit()) { return { ok: false, error: 'Your role cannot post the shared count.' }; }
        var r = markLines(idList(body.ids, 200), posInt(body.adjustment) || null);
        return { ok: true, marked: r.marked.length, unmarked: r.unmarked };
    }

    // Removes open lines: this user's own (scope "mine", every device of theirs)
    // or, for an administrator, everyone's at the location. 100 per call; the
    // page keeps calling while "remaining" is above zero.
    function discardShared(body) {
        requireShared();
        var F = CONFIG.SHARED_FIELDS;
        var locId = multiLocation() ? posInt(body.loc) : null;
        if (multiLocation() && !locId) { return { ok: false, error: 'Pick a location first.' }; }
        var all = body.scope === 'all';
        if (all && !canSubmit()) { return { ok: false, error: 'Your role cannot discard other people\'s counts.' }; }
        var filters = [[F.posted, 'is', 'F']];
        if (!all) {
            var uid = sharedUser();
            if (!uid) { return { ok: false, error: noUserReason() }; }
            filters.push('and');
            filters.push([F.counter, 'anyof', [String(uid)]]);
        }
        var rows = sharedRows(sharedLocFilter(filters, locId));
        var deleted = 0;
        rows.slice(0, 100).forEach(function (r) {
            if (remainingUsage() < 40) { return; }
            try { record.delete({ type: CONFIG.SHARED_RECORD, id: r.id }); deleted++; } catch (e) { /* stays in remaining */ }
        });
        return { ok: true, deleted: deleted, remaining: Math.max(0, rows.length - deleted) };
    }

    // ------------------------------------------------------------ full count --
    // A spot count changes only what was counted. A full year-end count also
    // says something about everything else: an item with stock on the books
    // that nobody counted or ticked is not in the building, and goes to 0.
    // "Not counted" and "not there" look the same from here, so nothing is
    // reset on the server's own say-so: this lists the items, the
    // administrator reviews the list, and the page sends each one back as an
    // explicit reset line that submitCount checks again.

    // Items with a count line posted in the last FULL_COUNT_RECENT_DAYS days
    // at the location (optionally only among itemIds).
    function recentlyPosted(locId, itemIds) {
        var F = CONFIG.SHARED_FIELDS, since = new Date();
        since.setDate(since.getDate() - CONFIG.FULL_COUNT_RECENT_DAYS);
        var filters = [[F.posted, 'is', 'T'], 'and', ['lastmodified', 'onorafter', format.format({ value: since, type: format.Type.DATE })]];
        var out = { items: {}, truncated: false };
        var ids = itemIds || [null];
        // 'anyof' takes at most 1,000 values; a full count can reset more.
        for (var i = 0; i < ids.length; i += 900) {
            var f = filters.slice();
            if (itemIds) { f.push('and'); f.push([F.item, 'anyof', itemIds.slice(i, i + 900)]); }
            var rows = sharedRows(sharedLocFilter(f, locId));
            if (rows.length >= 5000) { out.truncated = true; }
            rows.forEach(function (r) { out.items[r.item] = true; });
        }
        return out;
    }

    function uncountedItems(body) {
        requireShared();
        if (!canSubmit()) { return { ok: false, error: 'Your role cannot post a full count.' }; }
        var locId = multiLocation() ? posInt(body.loc) : null;
        if (multiLocation() && !locId) { return { ok: false, error: 'Pick a location first.' }; }
        var F = CONFIG.SHARED_FIELDS, open = {};
        var openRows = sharedRows(sharedLocFilter([[F.posted, 'is', 'F']], locId));
        openRows.forEach(function (r) { open[r.item] = true; });
        var recent = recentlyPosted(locId, null);
        var oh = qtyField(locId, 'onhand');
        if (isDead('item', 'filter', oh)) { return { ok: false, error: 'This account cannot list items by quantity on hand, so a full count cannot be worked out here.' }; }
        var all = [], capped = false;
        withSearch('item', function () {
            var filters = baseFilters(locId);
            filters.push('and');
            filters.push([[oh, 'greaterthan', '0'], 'or', [oh, 'lessthan', '0']]);
            return itemSpec(filters, locId);
        }, function (srch) {
            all = []; capped = false;
            var paged = srch.runPaged({ pageSize: 1000 });
            for (var i = 0; i < paged.pageRanges.length; i++) {
                if (all.length >= CONFIG.EXPORT_MAX_ROWS) { capped = true; break; }
                paged.fetch({ index: i }).data.forEach(function (r) { all.push(rowToItem(r, locId)); });
            }
        });
        var items = [], blocked = [], kept = 0, keptNames = [];
        naturalItemOrder(all).forEach(function (it) {
            if (!it.onhand || open[it.id]) { return; }
            if (recent.items[it.id]) { kept++; if (keptNames.length < 40) { keptNames.push(it.name); } return; }
            var row = { id: it.id, name: it.name, display: it.display || it.desc || '', vendor: it.vendor || '', parent: it.parent || '', onhand: it.onhand, committed: it.committed || 0, cost: it.cost || 0 };
            if (it.blocked) { row.blocked = it.blocked; blocked.push(row); } else { items.push(row); }
        });
        // Inactive items never appear in the count list, so nobody can count
        // them and a full count does not reset them -- but they can still
        // hold stock, and its value, into the new year. Named so someone
        // decides. Best effort: the count does not depend on it.
        var inactive = [];
        try {
            withSearch('item', function () {
                var f = [['type', 'anyof', CONFIG.ITEM_TYPES], 'and', ['isinactive', 'is', 'T'], 'and', ['matrix', 'is', 'F']];
                if (locId) { f.push('and'); f.push(['inventorylocation', 'anyof', [String(locId)]]); }
                f.push('and');
                f.push([[oh, 'greaterthan', '0'], 'or', [oh, 'lessthan', '0']]);
                return { type: search.Type.ITEM, filters: f, columns: ['itemid', oh] };
            }, function (srch) {
                inactive = [];
                srch.run().each(function (r) {
                    inactive.push({ id: String(r.id), name: String(r.getValue('itemid') || ''), onhand: parseFloat(r.getValue(oh)) || 0 });
                    return inactive.length < 200;
                });
            });
        } catch (e) {
            log.audit({ title: 'invcount: inactive-with-stock check skipped', details: userErr(e) });
        }
        return { ok: true, items: items, blocked: blocked, kept: kept, keptNames: keptNames, keptDays: CONFIG.FULL_COUNT_RECENT_DAYS, inStock: all.length,
            inactive: inactive, truncated: capped || recent.truncated || openRows.length >= 5000 };
    }

    // Items a count already adjusted today, so a second submit is a decision
    // rather than an accident. Best effort: if the search is refused the page
    // just does not get the warning.
    function precheckAdjusted(body) {
        var ids = idList(body.items, 500);
        var locId = multiLocation() ? posInt(body.loc) : null;
        if (!ids.length) { return { ok: true, adjusted: [] }; }
        var out = [];
        try {
            var filters = [['type', 'anyof', ['InvAdjst']], 'and', ['mainline', 'is', 'F'], 'and', ['trandate', 'on', 'today'], 'and', ['item', 'anyof', ids], 'and', ['memo', 'startswith', 'Counted']];
            if (locId) { filters.push('and'); filters.push(['location', 'anyof', [String(locId)]]); }
            search.create({ type: search.Type.TRANSACTION, filters: filters, columns: ['tranid', 'item', 'quantity', 'memo', 'internalid'] }).run().each(function (r) {
                var tid = r.getValue('internalid'), link = '';
                try { link = tid ? url.resolveRecord({ recordType: 'inventoryadjustment', recordId: tid, isEditMode: false }) : ''; } catch (e) { /* cosmetic */ }
                out.push({ item: String(r.getValue('item')), tranid: String(r.getValue('tranid') || ''), qty: parseFloat(r.getValue('quantity')) || 0, memo: String(r.getValue('memo') || ''), url: link });
                return out.length < 500;
            });
        } catch (e) {
            log.audit({ title: 'invcount: already-adjusted check skipped', details: userErr(e) });
            return { ok: true, adjusted: [], skipped: userErr(e) };
        }
        return { ok: true, adjusted: out };
    }


    // ---------------------------------------------------------------- export --
    // One dataset shape { title, subtitle, columns:[{ key, label, num }], rows:[{}] }
    // rendered three ways. Items and orders are fetched here so the export covers
    // the whole list, not the page on screen; the sheet lives in the browser, so
    // the page posts its lines.

    function handleExport(request, response) {
        loadDead();
        var P = request.parameters || {};
        var what = String(P.what || 'items');
        var format = String(P.format || 'csv').toLowerCase();
        var locId = multiLocation() ? posInt(P.loc) : null;
        var payload = {};
        try { payload = P.payload ? JSON.parse(P.payload) : {}; } catch (e) { payload = {}; }
        var where = locName(locId);
        var stamp = new Date().toISOString().slice(0, 10);
        var ds;
        if (what === 'orders') { ds = exportOrders(locId, where, payload); }
        else if (what === 'sheet') { ds = exportSheet(where, payload); }
        else { ds = exportItems(String(P.q || ''), locId, P.instock !== 'F', where); }
        var base = 'BSG-count-' + what + (where ? '-' + where.replace(/[^A-Za-z0-9]+/g, '_') : '') + '-' + stamp;
        if (format === 'pdf') {
            if (ds.rows.length > CONFIG.PDF_MAX_ROWS) {
                throw new Error('The PDF export stops at ' + CONFIG.PDF_MAX_ROWS + ' rows and this is ' + ds.rows.length + '. Narrow the list (In stock, or a search) or use CSV / Excel.');
            }
            var pdf = render.xmlToPdf({ xmlString: pdfXml(ds) });
            pdf.name = base + '.pdf';
            response.writeFile({ file: pdf, isInline: false });
        } else if (format === 'xlsx') {
            response.writeFile({ file: xlsxFile(ds, base + '.xlsx'), isInline: false });
        } else {
            var csv = file.create({ name: base + '.csv', fileType: file.Type.CSV, contents: '\ufeff' + csvText(ds) });
            response.writeFile({ file: csv, isInline: false });
        }
    }

    function locName(locId) {
        if (!locId) { return ''; }
        try { return String(search.lookupFields({ type: search.Type.LOCATION, id: locId, columns: ['name'] }).name || ''); } catch (e) { return ''; }
    }

    var ITEM_COLS = [
        { key: 'name', label: 'Item' }, { key: 'display', label: 'Description' }, { key: 'vendor', label: 'Pref. vendor' },
        { key: 'upc', label: 'UPC' }, { key: 'onhand', label: 'On hand', num: true, total: true }, { key: 'available', label: 'Available', num: true, total: true },
        { key: 'committed', label: 'Committed', num: true, total: true }, { key: 'onorder', label: 'On order', num: true, total: true }, { key: 'count', label: 'Count' }
    ];

    function exportItems(q, locId, inStock, where) {
        var words = tokenize(q);
        var stockApplied = false;
        function buildSpec() {
            var filters = baseFilters(locId);
            stockApplied = false;
            if (inStock) {
                var sf = stockFilter(locId);
                if (sf) { filters.push('and'); filters.push(sf); stockApplied = true; }
            }
            words.forEach(function (w) {
                var wf = wordFilter(w);
                if (wf.length) { filters.push('and'); filters.push(wf); }
            });
            return itemSpec(filters, locId);
        }
        var rows = [];
        withSearch('item', buildSpec, function (srch) {
            var paged = srch.runPaged({ pageSize: 1000 });
            for (var i = 0; i < paged.pageRanges.length && rows.length < CONFIG.EXPORT_MAX_ROWS; i++) {
                paged.fetch({ index: i }).data.forEach(function (r) {
                    var it = rowToItem(r, locId);
                    it.display = it.display || it.desc;
                    it.count = '';
                    rows.push(it);
                });
            }
        });
        rows = naturalItemOrder(rows);
        return {
            title: 'Inventory count list' + (where ? ' - ' + where : ''),
            subtitle: (inStock && stockApplied ? 'Items in stock (quantity on hand)' : 'All items') + (words.length ? ' matching "' + words.join(' ') + '"' : '') + ' · ' + rows.length + ' items · blank Count column to fill in',
            columns: ITEM_COLS, rows: rows
        };
    }

    var ORDER_COLS = [
        { key: 'rep', label: 'Sales rep' },
        { key: 'ref', label: 'Order' }, { key: 'customer', label: 'Customer' }, { key: 'po', label: 'PO #' }, { key: 'memo', label: 'Memo' },
        { key: 'date', label: 'Date' }, { key: 'status', label: 'Status' },
        { key: 'itemName', label: 'Item' }, { key: 'qty', label: 'Ordered', num: true, total: true }, { key: 'shipped', label: 'Shipped', num: true, total: true },
        { key: 'committed', label: 'To count', num: true, total: true }, { key: 'pulled', label: 'Pulled', num: true, total: true }, { key: 'ticked', label: 'Ticked' }
    ];

    function exportOrders(locId, where, payload) {
        var ticked = {};
        (Array.isArray(payload.ticked) ? payload.ticked : []).forEach(function (t) { ticked[String(t)] = true; });
        var rows = openOrders(null, locId).orders.map(function (o) {
            return {
                rep: o.rep || NO_REP, ref: o.ref, customer: o.customer, po: o.po || '', memo: o.memo || '', date: o.date, status: o.status,
                itemName: o.itemName, qty: o.qty, shipped: o.shipped, committed: o.committed, pulled: o.pulled || 0,
                ticked: ticked[o.ref + '|' + o.item] ? 'Yes' : ''
            };
        });
        // Same order as the page: sales rep, then oldest order first.
        rows.sort(function (x, y) {
            if (x.rep !== y.rep) { return repRank(x.rep) - repRank(y.rep) || (x.rep < y.rep ? -1 : 1); }
            return dateKey(x.date) - dateKey(y.date) || (x.ref < y.ref ? -1 : x.ref > y.ref ? 1 : 0);
        });
        return {
            title: 'Open orders to count' + (where ? ' - ' + where : ''),
            subtitle: 'Sales-order lines received but not shipped · ' + rows.length + ' lines',
            columns: ORDER_COLS, rows: rows
        };
    }

    var SHEET_COLS = [
        { key: 'name', label: 'Item' }, { key: 'display', label: 'Description' }, { key: 'color', label: 'Color' }, { key: 'size', label: 'Size' },
        { key: 'vendor', label: 'Pref. vendor' }, { key: 'onhand', label: 'On hand', num: true, total: true },
        { key: 'count', label: 'Count', num: true, total: true }, { key: 'delta', label: 'Adjust by', num: true, total: true },
        { key: 'cost', label: 'Avg cost', num: true }, { key: 'value', label: 'Adjust $', num: true, total: true, money: true },
        { key: 'orders', label: 'On open orders' },
        { key: 'by', label: 'Counted by' }, { key: 'when', label: 'When' }
    ];
    // Size words as people write them, longest match wins; a plain number is a
    // size too (shoes 9.5, waist 32x30, youth 7/8). Kept here rather than
    // shared with naturalItemOrder, which knows the same vocabulary for
    // sorting but is shipped to the browser verbatim and has to stay
    // self-contained.
    var SIZE_WORDS = ('xxs|2xs|2x-small|xs|x-small|xs/s|s|small|sm|s/m|small/medium|m|medium|m/l|medium/large|l|large|l/xl|lxl|large/x-large|' +
        'xl|x-large|xl/2xl|xxl|2xl|2x-large|xxxl|3xl|3x-large|4xl|4x-large|5xl|5x-large|6xl|6x-large|yxs|ys|ym|yl|yxl|' +
        'osfa|osfm|os|o/s|youth x-small|youth small|youth medium|youth large|youth x-large|one size|one size fits all|one size fits most|' +
        'adult|youth|junior|jr|senior|sr|intermediate|int|varsity|toddler|infant|peewee|pee wee|kids|child').split('|');
    function isSizeText(v) {
        var t = String(v || '').trim().toLowerCase();
        if (!t) { return false; }
        var m = /^(.+?)[-\s\/]+(x-tall|tall|long|short|regular|reg)$/.exec(t);
        if (m) { t = m[1]; }
        if (SIZE_WORDS.indexOf(t) !== -1) { return true; }
        return /^\d+(\.\d+)?(\s*[x\/]\s*\d+(\.\d+)?)?$/.test(t);
    }
    // "1379806 : 1379806-Black-2X-Large" -> Black / 2X-Large. Only a matrix
    // child has a colour and size to report, and its parent says where its own
    // part of the name starts; an item with no parent keeps both blank rather
    // than having a guess made out of whatever follows a dash in its code.
    function splitColorSize(name, parent) {
        var full = String(name || ''), p = String(parent || '').trim();
        if (!p) { return { color: '', size: '' }; }
        var child = full, i = full.indexOf(' : ');
        if (i >= 0) { child = full.slice(i + 3); }
        if (child.toLowerCase().indexOf(p.toLowerCase() + '-') === 0) { child = child.slice(p.length + 1); }
        else if (child.toLowerCase() === p.toLowerCase()) { return { color: '', size: '' }; }
        var segs = child ? child.split('-') : [];
        if (!segs.length) { return { color: '', size: '' }; }
        var tail = 0;
        for (var k = 1; k <= Math.min(3, segs.length); k++) {
            if (isSizeText(segs.slice(segs.length - k).join('-'))) { tail = k; }
        }
        return { color: segs.slice(0, segs.length - tail).join('-'), size: tail ? segs.slice(segs.length - tail).join('-') : '' };
    }

    function exportSheet(where, payload) {
        var rows = (Array.isArray(payload.lines) ? payload.lines : []).slice(0, CONFIG.EXPORT_MAX_ROWS).map(function (l) {
            var onhand = parseFloat(l.onhand) || 0, count = parseFloat(l.count) || 0;
            var delta = round4(count - onhand);
            var cost = parseFloat(l.cost);
            var cs = splitColorSize(l.name, l.parent);
            return {
                name: String(l.name || ''), display: String(l.display || l.desc || ''), color: cs.color, size: cs.size,
                vendor: String(l.vendor || ''), onhand: onhand, count: count,
                delta: delta,
                cost: isFinite(cost) && cost > 0 ? round4(cost) : '',
                value: isFinite(cost) && cost > 0 ? Math.round(delta * cost * 100) / 100 : '',
                orders: (Array.isArray(l.orders) ? l.orders : []).map(function (o) { return cleanRef(o && o.ref) + (o && o.qty ? ' (' + o.qty + ')' : ''); }).filter(Boolean).join(', '),
                by: cleanName(l.by), when: cleanName(l.when)
            };
        });
        var net = 0, valued = false;
        rows.forEach(function (r) { if (r.value !== '') { net += r.value; valued = true; } });
        return {
            title: 'Count sheet' + (where ? ' - ' + where : ''),
            subtitle: rows.length + ' lines' + (payload.scope === 'review' ? ' · needs review only' : '') + ' · not yet submitted'
                + (valued ? ' · net ' + (net < 0 ? '-' : '') + '$' + Math.abs(Math.round(net * 100) / 100).toFixed(2) + ' at average cost' : '')
                + (payload.memo ? ' · ' + String(payload.memo).slice(0, 200) : ''),
            columns: SHEET_COLS, rows: rows
        };
    }

    // "No sales rep" sorts last; everyone else alphabetically.
    var NO_REP = 'No sales rep';
    function repRank(name) { return name === NO_REP ? 1 : 0; }
    // NetSuite hands dates back as the user's display format (M/D/YYYY here).
    // Anything unparseable sorts first so it is never hidden at the bottom.
    function dateKey(v) {
        var m = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/.exec(String(v || '').trim());
        if (!m) { return 0; }
        var y = parseInt(m[3], 10);
        if (y < 100) { y += 2000; }
        return y * 10000 + parseInt(m[1], 10) * 100 + parseInt(m[2], 10);
    }

    function cell(v) { return v == null ? '' : String(v); }

    // A grand total under the list, for the columns where adding up means
    // something. An average cost is deliberately not one of them: a column of
    // averages added together is not the value of anything. Rows with nothing
    // in the column (an item with no average cost) simply do not contribute.
    function totalsRow(ds) {
        var cols = ds.columns.filter(function (c) { return c.total; });
        if (!cols.length || !ds.rows.length) { return null; }
        var row = {}, any = false;
        cols.forEach(function (c) {
            var sum = 0, seen = false;
            ds.rows.forEach(function (r) {
                var n = parseFloat(r[c.key]);
                if (isFinite(n)) { sum += n; seen = true; }
            });
            if (!seen) { row[c.key] = ''; return; }
            any = true;
            row[c.key] = c.money ? Math.round(sum * 100) / 100 : round4(sum);
        });
        if (!any) { return null; }
        row[ds.columns[0].key] = 'TOTAL (' + ds.rows.length + ' line' + (ds.rows.length === 1 ? '' : 's') + ')';
        return row;
    }

    function csvText(ds) {
        function q(v) {
            var t = cell(v);
            return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
        }
        var lines = [ds.columns.map(function (c) { return q(c.label); }).join(',')];
        ds.rows.forEach(function (r) { lines.push(ds.columns.map(function (c) { return q(r[c.key]); }).join(',')); });
        var tot = totalsRow(ds);
        if (tot) { lines.push(ds.columns.map(function (c) { return q(tot[c.key]); }).join(',')); }
        return lines.join('\r\n') + '\r\n';
    }

    function xmlEsc(v) {
        return cell(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
            .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
    }

    // A minimal .xlsx: the OOXML parts zipped with N/compress (loaded on demand so
    // an account without it still serves CSV and PDF). Inline strings, so no
    // shared-string table; numbers are real numbers.
    function xlsxFile(ds, name) {
        var compress;
        try { compress = require('N/compress'); } catch (e) { throw new Error('Excel export is not available in this account (N/compress). Use CSV, which opens in Excel.'); }
        function colRef(i) {
            var s2 = '';
            i += 1;
            while (i > 0) { var m = (i - 1) % 26; s2 = String.fromCharCode(65 + m) + s2; i = Math.floor((i - 1) / 26); }
            return s2;
        }
        // The header row stays put while the list scrolls, and carries the
        // filter buttons so the file opens ready to sort. The range stops at
        // the last real row so the grand total below is never sorted into the
        // middle of the list or hidden by a filter.
        var lastCol = colRef(ds.columns.length - 1);
        var xml = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
            '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetData>'];
        var head = ['<row r="1">'];
        ds.columns.forEach(function (c, i) { head.push('<c r="' + colRef(i) + '1" t="inlineStr"><is><t>' + xmlEsc(c.label) + '</t></is></c>'); });
        head.push('</row>');
        xml.push(head.join(''));
        var body = ds.rows.slice();
        var tot = totalsRow(ds);
        if (tot) { body.push(tot); }       // last row, numbers still numeric so Excel can use them
        body.forEach(function (r, ri) {
            var rn = ri + 2, row = ['<row r="' + rn + '">'];
            ds.columns.forEach(function (c, i) {
                var v = r[c.key];
                if (c.num && v !== '' && v != null && isFinite(parseFloat(v))) {
                    row.push('<c r="' + colRef(i) + rn + '"><v>' + parseFloat(v) + '</v></c>');
                } else if (v !== '' && v != null) {
                    row.push('<c r="' + colRef(i) + rn + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>');
                }
            });
            row.push('</row>');
            xml.push(row.join(''));
        });
        xml.push('</sheetData><autoFilter ref="A1:' + lastCol + (ds.rows.length + 1) + '"/></worksheet>');
        var parts = [
            { dir: '', name: '[Content_Types].xml', body: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
            { dir: '_rels', name: '.rels', body: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
            { dir: 'xl', name: 'workbook.xml', body: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Count" sheetId="1" r:id="rId1"/></sheets>'
                + '<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Count!$A$1:$' + lastCol + '$' + (ds.rows.length + 1) + '</definedName></definedNames></workbook>' },
            { dir: 'xl/_rels', name: 'workbook.xml.rels', body: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
            { dir: 'xl/worksheets', name: 'sheet1.xml', body: xml.join('') }
        ];
        var archiver = compress.createArchiver();
        parts.forEach(function (pt) {
            var f = file.create({ name: pt.name, fileType: file.Type.XMLDOC, contents: pt.body });
            var opts = { file: f };
            if (pt.dir) { opts.directory = pt.dir; }
            archiver.add(opts);
        });
        return archiver.archive({ name: name, type: compress.Type.ZIP });
    }

    // BFO template for N/render: landscape, header row repeated on every page.
    function pdfXml(ds) {
        var widths = ds.columns.map(function (c) { return c.num ? 7 : (c.key === 'display' || c.key === 'customer' || c.key === 'itemName' ? 22 : 12); });
        var total = widths.reduce(function (a, b) { return a + b; }, 0);
        var head = ds.columns.map(function (c, i) {
            return '<th width="' + Math.round(widths[i] / total * 100) + '%"' + (c.num ? ' align="right"' : '') + '>' + xmlEsc(c.label) + '</th>';
        }).join('');
        var body = ds.rows.map(function (r) {
            return '<tr>' + ds.columns.map(function (c) {
                return '<td' + (c.num ? ' align="right"' : '') + '>' + xmlEsc(r[c.key]) + '</td>';
            }).join('') + '</tr>';
        }).join('');
        var tot = totalsRow(ds);
        if (tot) {
            body += '<tr class="tot">' + ds.columns.map(function (c) {
                return '<td' + (c.num ? ' align="right"' : '') + '>' + xmlEsc(tot[c.key]) + '</td>';
            }).join('') + '</tr>';
        }
        return '<?xml version="1.0"?><!DOCTYPE pdf PUBLIC "-//big.faceless.org//report" "report-1.1.dtd">' +
            '<pdf><head><style type="text/css">body{font-family:Helvetica,sans-serif;font-size:8pt}h1{font-size:14pt;margin:0 0 2pt 0}p.sub{color:#555;margin:0 0 8pt 0}table{width:100%;border-collapse:collapse}th{background:#b3252a;color:#fff;font-weight:bold;padding:3pt 4pt;text-align:left;font-size:8pt}td{padding:2pt 4pt;border-bottom:0.5pt solid #ccc;vertical-align:top}tr.tot td{font-weight:bold;border-top:1pt solid #333;border-bottom:none}</style>' +
            '<macrolist><macro id="nlfooter"><p align="right" style="font-size:7pt;color:#777">' + xmlEsc(ds.title) + ' · page <pagenumber/> of <totalpages/></p></macro></macrolist></head>' +
            '<body size="Letter-Landscape" footer="nlfooter" footer-height="14pt" margin-top="24pt" margin-bottom="28pt" margin-left="24pt" margin-right="24pt">' +
            '<h1>' + xmlEsc(ds.title) + '</h1><p class="sub">' + xmlEsc(ds.subtitle) + ' · ' + xmlEsc(new Date().toISOString().slice(0, 10)) + '</p>' +
            '<table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></body></pdf>';
    }

    // ------------------------------------------------------------------ page --

    function listLocations() {
        var out = [];
        search.create({
            type: search.Type.LOCATION,
            filters: [['isinactive', 'is', 'F']],
            columns: [search.createColumn({ name: 'name', sort: search.Sort.ASC })]
        }).run().each(function (r) {
            out.push({ id: String(r.id), name: r.getValue('name') });
            return true;
        });
        return out;
    }

    function listAccounts() {
        var out = [];
        search.create({
            type: search.Type.ACCOUNT,
            filters: [['isinactive', 'is', 'F'], 'and', ['type', 'anyof', ['Expense', 'COGS', 'OthExpense']]],
            columns: [search.createColumn({ name: 'number', sort: search.Sort.ASC }), 'name']
        }).run().each(function (r) {
            var number = r.getValue('number') || '';
            var name = r.getValue('name') || '';
            out.push({
                id: String(r.id),
                label: (number ? number + ' ' : '') + name,
                suggested: /adjust|shrink|count/i.test(name)
            });
            return true;
        });
        return out;
    }

    function bootData() {
        var boot = {
            title: CONFIG.TITLE,
            multiLoc: multiLocation(),
            locations: [],
            accounts: [],
            accountLocked: !!posInt(CONFIG.ADJUSTMENT_ACCOUNT_ID),
            pageSize: CONFIG.SEARCH_PAGE_SIZE,
            inStockDefault: CONFIG.IN_STOCK_DEFAULT !== false,
            maxLines: CONFIG.MAX_LINES_PER_ADJUSTMENT,
            canSubmit: canSubmit(),
            user: '',
            warnings: []
        };
        try { boot.user = runtime.getCurrentUser().name || ''; boot.userId = String(runtime.getCurrentUser().id || ''); } catch (e) { /* ignore */ }
        // Shared count: ready, not set up (with what is missing), or switched off.
        try { boot.shared = sharedStatus(); } catch (e3) { boot.shared = { ready: false, error: userErr(e3) }; }
        boot.sharedBatch = CONFIG.SHARED_BATCH;
        boot.version = CONFIG.VERSION;
        // Excel needs N/compress, which not every account has; the page only
        // offers the button where it does (CSV opens in Excel regardless).
        try { require('N/compress'); boot.excel = true; } catch (e4) { boot.excel = false; }
        boot.sharedSetup = { record: CONFIG.SHARED_RECORD, fields: CONFIG.SHARED_FIELDS, countedAt: CONFIG.SHARED_COUNTED_AT || '' };
        boot.countedAt = false;
        try { boot.countedAt = !!(boot.shared && boot.shared.ready && countedAtField()); } catch (e5) { boot.countedAt = false; }
        if (boot.multiLoc) {
            try { boot.locations = listLocations(); } catch (e1) { boot.warnings.push('Could not list locations: ' + userErr(e1)); }
        }
        if (!boot.accountLocked) {
            try { boot.accounts = listAccounts(); } catch (e2) { boot.warnings.push('Could not list accounts: ' + userErr(e2)); }
        }
        return boot;
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // JSON that is safe inside a <script> block (a "</script>" in a location
    // name must not end the block early).
    function jsonForHtml(obj) {
        return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    }

    function renderPage(response) {
        var boot = bootData();
        response.addHeader({ name: 'Cache-Control', value: 'no-store, no-cache, must-revalidate, max-age=0' });
        response.write(
            '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
            '<meta name="apple-mobile-web-app-capable" content="yes">' +
            '<meta name="mobile-web-app-capable" content="yes">' +
            '<meta http-equiv="Cache-Control" content="no-store, no-cache, must-revalidate">' +
            '<title>' + escapeHtml(CONFIG.TITLE) + '</title>' +
            '<style>' + PAGE_CSS + '</style></head>' +
            '<body><div id="app"><div class="ic-loading">Loading&hellip;</div></div>' +
            '<script>window.INVCOUNT_BOOT=' + jsonForHtml(boot) + ';</script>' +
            '<script>var naturalItemOrder = ' + naturalItemOrder.toString() + ';</script>' +
            '<script>' + CLIENT_JS + '</script>' +
            '</body></html>'
        );
    }

    // ------------------------------------------------------------------- css --

    var PAGE_CSS = String.raw`
/* Modernist: Archivo throughout, BSG red as the one accent, flat surfaces,
   zero corner radius, 2px rules for structure and 1px between rows. Counts
   line up in real columns -- a count sheet is a table, so it reads as one. */
@import url('https://fonts.googleapis.com/css2?family=Archivo:wght@400;600;800&display=swap');
:root{
  --red:#ec3013;--red-600:#dd2b0f;--red-700:#ae1800;--red-tint:#ffe0d9;--red-100:#fff2ef;
  --ink:#201e1d;--ink-2:rgba(32,30,29,.75);--muted:rgba(32,30,29,.55);--faint:rgba(32,30,29,.4);
  --line:rgba(32,30,29,.4);--line-2:rgba(32,30,29,.17);--wash:rgba(32,30,29,.05);
  --bg:#f3f2f2;--surface:#eae9e9;
  --ok:#1a6b3f;--ok-bg:#e2eee8;--ok-line:#8ab8a0;
  --warn:#7c4a00;--warn-bg:#f6ecd8;--warn-line:#c9a35c;
  --bad:#ae1800;--bad-bg:#ffe0d9;
  --font:"Archivo","Helvetica Neue",Helvetica,Arial,system-ui,sans-serif;
  --wide:1320px;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font:15px/1.55 var(--font);-webkit-text-size-adjust:100%;-webkit-font-smoothing:antialiased}
button,input,select{font:inherit;color:inherit}
button{cursor:pointer}
b,strong{font-weight:600}
:focus{outline:none}
:focus-visible{outline:2px solid var(--red);outline-offset:2px}
input:focus-visible,select:focus-visible,textarea:focus-visible{outline-offset:0}
::selection{background:rgba(236,48,19,.28)}
.ic-loading{padding:64px 20px;text-align:center;color:var(--muted)}

/* ------------------------------------------------------------- masthead -- */
/* Flat, not a red bar: red is spent on the active tab and the one primary
   action, which is what makes it mean something. */
.ic-head{position:sticky;top:0;z-index:20;background:var(--bg);border-bottom:2px solid var(--line)}
.ic-head-row{display:flex;align-items:center;gap:16px;flex-wrap:wrap;max-width:var(--wide);margin:0 auto;padding-left:24px;padding-right:24px;padding-bottom:12px;padding-top:12px;padding-top:calc(12px + env(safe-area-inset-top,0px))}
.ic-title{font-weight:800;font-size:19px;letter-spacing:-.015em;flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ic-user{font-size:13px;color:var(--muted);white-space:nowrap}
.ic-loc{display:flex;align-items:center;gap:8px;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.ic-loc select{background-color:var(--surface);color:var(--ink);border:1px solid var(--line);border-radius:0;padding:6px 30px 6px 10px;max-width:60vw;min-height:36px;font-size:14px;letter-spacing:normal;text-transform:none;-webkit-appearance:none;appearance:none;background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8'%3E%3Cpath fill='%23201e1d' d='M1 1l5 5 5-5'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center}
.ic-loc select:hover{border-color:var(--ink)}

/* Tabs are one segmented control -- a single hard-edged block, no floating. */
.ic-tabs{max-width:var(--wide);margin:0 auto;padding:18px 24px 0}
.ic-tabseg{display:inline-flex;max-width:100%;border:1px solid var(--line)}
.ic-tab{display:inline-flex;align-items:center;gap:8px;background:none;border:0;border-radius:0;color:var(--ink);font-family:var(--font);font-weight:600;font-size:16px;padding:12px 24px;min-height:50px;white-space:nowrap}
.ic-tab+.ic-tab{border-left:1px solid var(--line)}
.ic-tab:hover{background:var(--wash)}
.ic-tab.is-on{background:var(--red);color:#fff}
.ic-tab.is-on:hover{background:var(--red-600)}
.ic-badge{display:inline-flex;align-items:center;justify-content:center;min-width:22px;padding:2px 8px;background:var(--surface);color:var(--ink);font-size:11px;font-weight:700;letter-spacing:.02em;font-variant-numeric:tabular-nums;line-height:1.5}
.ic-tab.is-on .ic-badge{background:#fff;color:var(--red-700)}

.ic-main{padding:24px;max-width:var(--wide);margin:0 auto}

/* --------------------------------------------------------------- notices -- */
.ic-warn{background:var(--warn-bg);border-left:4px solid var(--warn-line);color:var(--warn);padding:11px 14px;margin-bottom:14px;font-size:13.5px;line-height:1.5}
.ic-error{background:var(--bad-bg);border-left:4px solid var(--red);color:var(--bad);padding:11px 14px;margin:12px 0;font-size:13.5px;word-break:break-word}
.ic-session{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;background:var(--bad-bg);border:2px solid var(--red);color:var(--ink);padding:14px 16px;margin:0 0 18px;font-size:14px;line-height:1.5}
.ic-session[hidden]{display:none}
.ic-session p{margin:0;flex:1 1 320px}
.ic-session b{color:var(--bad)}
.ic-empty{padding:48px 16px;text-align:center;color:var(--muted);font-size:14px}
.ic-progress{padding:18px;text-align:center;color:var(--muted);font-size:14px}

/* ---------------------------------------------------------------- search -- */
.ic-search{position:relative;margin-bottom:4px}
.ic-search input{width:100%;padding:11px 46px 11px 12px;border:1px solid var(--line);border-radius:0;background:var(--surface);font-size:15px;min-height:46px;caret-color:var(--red)}
.ic-search input::placeholder{color:var(--muted)}
.ic-search input:focus{border-color:var(--red)}
.ic-search .ic-clear{position:absolute;right:4px;top:50%;transform:translateY(-50%);background:transparent;border:0;border-radius:0;font-size:20px;color:var(--muted);width:38px;height:38px;line-height:1}
.ic-search .ic-clear:hover{color:var(--red);background:var(--wash)}
.ic-hint{font-size:13px;color:var(--muted);margin:12px 0 16px;line-height:1.55;max-width:96ch}

.ic-listhead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 14px;flex-wrap:wrap}
.ic-count{font-size:13px;color:var(--muted);min-height:20px;font-variant-numeric:tabular-nums}
.ic-seg{display:inline-flex;border:1px solid var(--line)}
.ic-segbtn{border:0;border-radius:0;background:transparent;padding:7px 16px;min-height:38px;font-weight:600;font-size:13px;color:var(--ink)}
.ic-segbtn+.ic-segbtn{border-left:1px solid var(--line)}
.ic-segbtn:hover{background:var(--wash)}
.ic-segbtn.is-on{background:var(--red);color:#fff}
.ic-segbtn.is-on:hover{background:var(--red-600)}

/* ----------------------------------------------------------------- table -- */
/* The header strip and every row share one grid template, so the numbers sit
   in true columns without a <table> swallowing the expandable orders panel. */
.ic-table{margin:0}
.ic-thead,.ic-row{display:grid;align-items:center;column-gap:16px}
.ic-table.is-items .ic-thead,.ic-table.is-items .ic-row{grid-template-columns:minmax(200px,3fr) minmax(110px,1.2fr) 74px 74px 92px 84px 296px}
.ic-table.is-sheet .ic-thead,.ic-table.is-sheet .ic-row{grid-template-columns:minmax(200px,3fr) 74px 74px 92px 84px 156px 74px 44px}
.ic-thead{padding:0 8px 8px;border-bottom:2px solid var(--line);font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:400}
.ic-row{padding:11px 8px;border-bottom:1px solid var(--line);row-gap:6px}
.ic-row:hover{background:var(--wash)}
.ic-row.is-onsheet{background:var(--ok-bg);box-shadow:inset 3px 0 0 var(--ok)}
.ic-row.is-onsheet:hover{background:#d9e8e0}
.ic-row.is-blocked{opacity:.62}
.ic-row.has-error{background:var(--bad-bg);box-shadow:inset 3px 0 0 var(--red)}
.ic-num{text-align:right;font-variant-numeric:tabular-nums;font-size:14px;min-width:0}
.ic-th-num{text-align:right}
.ic-vendor{font-size:13px;color:var(--muted);min-width:0;word-break:break-word}
.ic-rowpanel{grid-column:1/-1;min-width:0}
.ic-rowpanel:empty{display:none}

.ic-info{min-width:0}
.ic-name{font-weight:600;font-size:14px;letter-spacing:-.005em;word-break:break-word}
.ic-name a{color:inherit;text-decoration:none;border-bottom:1px solid var(--line)}
.ic-name a:hover{color:var(--red);border-bottom-color:currentColor}
.ic-desc{font-size:13px;color:var(--muted);word-break:break-word;margin-top:2px}
.ic-meta{font-size:12.5px;color:var(--muted);margin-top:4px;word-break:break-word;font-variant-numeric:tabular-nums}
.ic-meta b{color:var(--ink);font-weight:600}
.ic-flag{display:inline-block;font-size:11px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--warn);background:var(--warn-bg);padding:2px 8px;margin-top:6px}
.ic-onsheet{display:inline-block;font-size:11px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--ok);background:var(--ok-bg);border:1px solid var(--ok-line);padding:2px 8px;margin-top:6px}
.ic-onsheet.is-others{text-transform:none;letter-spacing:0;font-size:12px;margin-right:6px}
.ic-ok.is-others{cursor:default;opacity:.85}
.ic-ok.is-others input{cursor:default}

/* --------------------------------------------------------------- controls -- */
.ic-ctl{display:flex;align-items:center;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.ic-ctl .ic-btn{min-width:88px}
.ic-ok{display:inline-flex;align-items:center;gap:7px;padding:0 11px;min-height:44px;border:1px solid var(--line);background:transparent;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);cursor:pointer;user-select:none;white-space:nowrap}
.ic-ok:hover{background:var(--wash);color:var(--ink)}
.ic-ok input{width:17px;height:17px;margin:0;accent-color:var(--ok);cursor:pointer}
.ic-ok.is-on,.ic-ok:has(input:checked){border-color:var(--ok);background:var(--ok-bg);color:var(--ok)}
.ic-ok.is-on:hover,.ic-ok:has(input:checked):hover{background:#d9e8e0}
.ic-qty{width:74px;min-height:44px;padding:8px;border:1px solid var(--line);border-radius:0;font-size:17px;font-weight:600;text-align:center;background:var(--surface);font-variant-numeric:tabular-nums;caret-color:var(--red)}
.ic-qty::placeholder{font-weight:400;font-size:14px;color:var(--muted)}
.ic-qty:focus{border-color:var(--red)}
.ic-qty.is-bad{border-color:var(--red);background:var(--bad-bg)}
.ic-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:0 18px;border-radius:0;border:1px solid transparent;background:var(--red);color:#fff;font-weight:800;font-size:14px;line-height:1.2;white-space:nowrap}
.ic-btn:hover{background:var(--red-600)}
.ic-btn:active{background:var(--red-700)}
.ic-btn:disabled{opacity:.45;cursor:default;background:var(--red)}
.ic-btn.is-ghost{background:transparent;color:var(--ink);border-color:var(--line)}
.ic-btn.is-ghost:hover{background:var(--wash)}
.ic-btn.is-ok{background:var(--ok);border-color:var(--ok)}
.ic-btn.is-ok:hover{background:#155634}
.ic-btn.is-sm{min-height:36px;padding:0 13px;font-size:12.5px}
.ic-step{width:34px;height:42px;border-radius:0;border:1px solid var(--line);background:transparent;font-size:18px;font-weight:500;line-height:1;color:var(--ink)}
.ic-step:hover{background:var(--wash)}
.ic-x{width:36px;height:36px;border-radius:0;border:0;background:transparent;color:var(--red);font-size:18px;line-height:1}
.ic-x:hover{background:var(--red-tint)}
.ic-more{margin:20px 0;text-align:center}
.ic-link{background:none;border:0;border-radius:0;color:var(--red-700);font-weight:600;padding:4px 0;font-size:12px;text-decoration:underline;text-underline-offset:3px}
.ic-link:hover{color:var(--red)}
.ic-commit-link{background:none;border:0;padding:0;font:inherit;font-weight:700;color:var(--red-700);text-decoration:underline;text-underline-offset:3px;font-variant-numeric:tabular-nums}
.ic-commit-link:hover{color:var(--red)}

/* ----------------------------------------------------------------- sheet -- */
.ic-sum{display:flex;gap:32px;flex-wrap:wrap;padding:0 4px 16px;border-bottom:2px solid var(--line);margin-bottom:20px;font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
.ic-sum div{flex:0 0 auto;min-width:76px}
.ic-sum div:last-child{margin-left:auto;text-align:right}
.ic-sum b{font-size:24px;display:block;color:var(--ink);font-weight:800;letter-spacing:-.02em;margin-bottom:1px;text-transform:none;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.ic-sum b#icTotNeg{color:var(--red-700)}
.ic-cost{margin-top:3px;font-size:12px;font-weight:700;color:var(--ink);text-transform:none;letter-spacing:0;font-variant-numeric:tabular-nums}
#icTotNegCost{color:var(--red-700)}
.ic-deltacell{text-align:right;min-width:0}
.ic-xcell{text-align:right;min-width:0}
.ic-delta{display:inline-block;font-weight:700;min-width:52px;text-align:center;padding:4px 8px;font-size:13px;font-variant-numeric:tabular-nums}
.ic-delta.is-pos{background:var(--ok-bg);color:var(--ok)}
.ic-delta.is-neg{background:var(--red-tint);color:var(--red-700)}
.ic-delta.is-zero{background:var(--surface);color:var(--muted)}
.ic-line-ctl{display:flex;align-items:center;gap:6px}
.ic-line-top{display:flex;align-items:center;gap:6px}
.ic-commit-warn{font-size:12.5px;color:var(--warn);background:var(--warn-bg);border-left:4px solid var(--warn-line);padding:8px 12px;margin-top:8px;line-height:1.45}
.ic-incl{font-size:12.5px;color:var(--ok);background:var(--ok-bg);border-left:4px solid var(--ok);padding:8px 12px;margin-top:8px}
.ic-form{background:var(--surface);border:1px solid var(--line);padding:18px;margin-top:22px;display:flex;flex-direction:column;gap:16px}
/* Sentence case, not uppercase: these labels carry a parenthetical
   ("Memo (goes on the Inventory Adjustment)") that shouts in all caps. */
.ic-form label{font-size:12px;color:var(--muted);display:block;margin-bottom:5px}
.ic-form input,.ic-form select{width:100%;min-height:42px;padding:9px 11px;border:1px solid var(--line);border-radius:0;background:var(--bg);font-size:14px}
.ic-form input:focus,.ic-form select:focus{border-color:var(--red)}
.ic-actions{display:flex;gap:12px;flex-wrap:wrap}
.ic-actions .ic-btn{flex:1 1 auto;min-height:48px;font-size:15px}
/* A toolbar of small buttons (Expand all / Collapse all / Reload) keeps its
   own size inside an .ic-actions row rather than stretching like a CTA. */
.ic-actions .ic-btn.is-sm{flex:0 0 auto;min-height:36px;font-size:12.5px}
.ic-confirm{background:var(--bg);border-left:4px solid var(--red);padding:16px}
.ic-confirm p{margin:0 0 10px;font-size:14px;line-height:1.55;color:var(--ink-2)}
.ic-confirm p b{color:var(--ink);font-weight:800}
.ic-done{background:var(--surface);border:1px solid var(--line);padding:22px;margin-bottom:16px}
.ic-done h2{margin:0 0 10px;font-size:22px;font-weight:800;letter-spacing:-.015em;color:var(--ink)}
.ic-done a{color:var(--red-700);font-weight:600;font-size:16px}
.ic-done ul{margin:10px 0 0 18px;padding:0;font-size:13.5px;color:var(--ink-2);line-height:1.7}
.ic-export{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--muted);margin:20px 0 0;text-transform:uppercase;letter-spacing:.06em;font-weight:600}
.ic-export .ic-btn{min-height:34px;padding:0 14px;font-size:12.5px;text-transform:none;letter-spacing:normal}

/* ----------------------------------------------------------- open orders -- */
.ic-list{display:block}
.ic-repgrp{border-bottom:2px solid var(--line)}
.ic-rephead{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap;cursor:pointer;user-select:none;padding:13px 6px}
.ic-rephead:hover{background:var(--wash)}
.ic-repname{font-weight:800;font-size:16px;letter-spacing:-.01em}
.ic-repsum{font-size:12px;color:var(--muted);margin-left:auto;white-space:nowrap;font-variant-numeric:tabular-nums}
.ic-repsum.is-ticked{color:var(--ok);font-weight:600}
.ic-repbody{padding-left:24px;border-top:2px solid var(--line)}
.ic-ordgrp{border-bottom:1px solid var(--line)}
.ic-ordgrp:last-child{border-bottom:0}
.ic-ordhead{display:flex;flex-wrap:wrap;gap:2px 10px;align-items:baseline;cursor:pointer;user-select:none;padding:11px 6px}
.ic-ordhead:hover{background:var(--wash)}
.ic-caret{display:inline-block;width:14px;color:var(--muted);font-size:10px}
.ic-ordhead a{color:var(--ink);font-weight:700;font-size:14.5px;text-decoration:underline;text-underline-offset:3px}
.ic-ordhead a:hover{color:var(--red)}
.ic-ordhead small{color:var(--muted);font-size:12px}
.ic-ordpo{font-weight:600}
.ic-ordmemo{font-style:italic}
.ic-ordsum{font-size:12px;color:var(--muted);margin-left:auto;white-space:nowrap;font-variant-numeric:tabular-nums}
.ic-ordsum.is-ticked{color:var(--ok);font-weight:600}
.ic-ordline{display:flex;align-items:flex-start;gap:12px;padding:9px 6px 9px 10px;border-top:1px solid var(--line-2);cursor:pointer;min-width:0}
.ic-ordline:hover{background:var(--wash)}
.ic-ordline input{width:18px;height:18px;margin:1px 0 0;flex:0 0 auto;accent-color:var(--red);cursor:pointer}
.ic-ordline .ic-name{font-size:13.5px}
.ic-ordline .ic-meta{margin-top:2px}
.ic-ordline.is-off{opacity:.45;cursor:default}
.ic-ordall-row{background:var(--surface);border-top:1px solid var(--line)}
.ic-ordall-row:hover{background:#e1e0e0}
.ic-ordall-row .ic-name{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
.ic-orders{margin-top:8px;border-top:2px solid var(--line);padding-top:6px;font-size:13px}
.ic-order{display:flex;align-items:flex-start;gap:11px;padding:7px 0;cursor:pointer;border-bottom:1px solid var(--line-2);min-width:0}
.ic-order:last-child{border-bottom:0}
.ic-order input{width:18px;height:18px;margin:1px 0 0;flex:0 0 auto;accent-color:var(--red);cursor:pointer}
.ic-order a{color:var(--red-700);font-weight:700;text-decoration:underline;text-underline-offset:3px}
.ic-order small{color:var(--muted);font-variant-numeric:tabular-nums}
.ic-order.is-off{opacity:.45;cursor:default}
.ic-tickedby{color:var(--ok);font-size:12px;font-weight:600}
.ic-ordline.is-others,.ic-order.is-others{cursor:default}
.ic-ordline.is-others input,.ic-order.is-others input{accent-color:var(--ok);cursor:default}

.ic-sync{font-size:12px;color:var(--muted);white-space:nowrap;max-width:100%}
.ic-sync.is-busy{color:var(--ink)}
.ic-sync.is-bad{color:var(--red-700);font-weight:600;white-space:normal;overflow-wrap:break-word}
.ic-devlabel{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;margin:0 0 18px}
.ic-devlabel label{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.ic-devlabel input{min-height:38px;padding:7px 10px;border:1px solid var(--line);border-radius:0;background:var(--surface);font-size:14px;width:240px;max-width:100%}
.ic-devlabel .ic-meta{margin:0;flex:1 1 260px}
.ic-subs{margin-top:6px;display:flex;flex-direction:column;gap:3px}
.ic-sub{display:flex;align-items:baseline;gap:8px;font-size:12.5px;color:var(--ink-2);cursor:pointer;font-variant-numeric:tabular-nums}
.ic-sub input{width:15px;height:15px;margin:0;flex:0 0 auto;accent-color:var(--red);position:relative;top:2px;cursor:pointer}
.ic-sub-dot{display:inline-block;width:15px;text-align:center;color:var(--faint);flex:0 0 auto}
.ic-sub.is-off{opacity:.45;text-decoration:line-through}
.ic-sub b{color:var(--ink)}
.ic-drift{color:var(--warn)}
.ic-flag.is-review{color:var(--red-700);background:var(--red-100)}
.ic-row.is-review{box-shadow:inset 3px 0 0 var(--red)}
.ic-qty.is-override{border-color:var(--red);background:var(--red-100)}
.ic-chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 18px}
.ic-dupes{display:flex;flex-wrap:wrap;align-items:center;gap:10px 18px;background:var(--warn-bg);border-left:4px solid var(--warn-line);padding:11px 14px;margin:0 0 18px;font-size:13.5px;line-height:1.5}
.ic-dupes-text{flex:1 1 360px}
.ic-chip{border:1px solid var(--line);padding:6px 10px;font-size:12.5px;color:var(--ink-2);display:inline-flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.ic-chip b{color:var(--ink)}
.ic-chip .ic-meta{margin:0}
.ic-setup{background:var(--warn-bg);border-left:4px solid var(--warn-line);padding:14px 16px;margin:0 0 18px;font-size:13.5px;line-height:1.55;color:var(--ink)}
.ic-setup p{margin:6px 0 8px;color:var(--warn)}
.ic-setup ul{margin:0 0 0 18px;padding:0}
.ic-setup li{margin:2px 0}
.ic-setup code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;background:rgba(32,30,29,.07);padding:1px 5px}
.ic-footer{text-align:center;color:var(--muted);font-size:12px;padding:32px 16px 20px;line-height:1.6;padding-bottom:calc(20px + env(safe-area-inset-bottom,0px))}

/* Under a tablet the columns fold: the item keeps a full row, the four
   quantities pair off two by two, and the controls span the width. */
@media (max-width:980px){
  .ic-table .ic-thead{display:none}
  .ic-table.is-items .ic-row,.ic-table.is-sheet .ic-row{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:10px;column-gap:14px;padding:14px 8px}
  .ic-info,.ic-vendor,.ic-ctl,.ic-rowpanel{grid-column:1/-1}
  .ic-ctl{justify-content:flex-start}
  .ic-ctl .ic-qty{flex:0 1 104px;width:104px}
  .ic-num,.ic-vendor,.ic-deltacell{display:flex;align-items:baseline;justify-content:space-between;gap:8px;text-align:left;border-bottom:1px solid var(--line-2);padding-bottom:3px}
  .ic-num{font-size:14px;font-weight:600}
  .ic-num::before,.ic-vendor::before,.ic-deltacell::before{color:var(--muted);font-size:10px;font-weight:400;letter-spacing:.08em;text-transform:uppercase;flex:0 0 auto}
  .ic-num::before{content:attr(data-label)}
  .ic-vendor::before{content:'Vendor'}
  .ic-vendor{font-size:13px;text-align:right}
  .ic-deltacell::before{content:'Adjust by'}
  .ic-xcell{text-align:right}
  .ic-line-ctl{grid-column:1/-1;justify-content:flex-start}
}
@media (max-width:640px){
  .ic-main{padding:16px}
  .ic-head-row{gap:10px;padding-left:16px;padding-right:16px;padding-bottom:10px;padding-top:10px;padding-top:calc(10px + env(safe-area-inset-top,0px))}
  .ic-tabs{padding:14px 16px 0}
  .ic-tabseg{width:100%}
  .ic-tab{flex:1 1 0;justify-content:center;font-size:14px;padding:12px 8px;min-height:48px}
  .ic-user{display:none}
  .ic-loc{flex:1 1 100%;font-size:10px}
  .ic-loc select{max-width:100%;flex:1 1 auto}
  .ic-sum{gap:20px}
  .ic-sum div{min-width:66px}
  .ic-sum b{font-size:20px}
  .ic-sum div:last-child{margin-left:0;text-align:left;flex:1 1 100%}
  .ic-repsum,.ic-ordsum{margin-left:0;flex:1 1 100%;white-space:normal}
  .ic-repbody{padding-left:10px}
}
`;

    // ---------------------------------------------------------------- client --
    // Plain browser JavaScript inlined into the page (ES5 so older tablets work).
    // It talks back to this same Suitelet URL for search / on-hand / submit and
    // keeps the in-progress count sheet in localStorage until it is submitted.
    // NOTE: no backticks or "${" inside -- this is a raw template literal.

    var CLIENT_JS = String.raw`
(function () {
    'use strict';

    var BOOT = window.INVCOUNT_BOOT || {};
    // Always call the SAME url the page was served from (script + deploy ids
    // included), so it works on whichever domain NetSuite served it on.
    var API = (function () {
        var base = location.origin + location.pathname + location.search;
        return base.indexOf('?') === -1 ? base + '?_=1' : base;
    })();
    var SHEET_KEY = 'bsg_invcount_sheet_v1:';
    var PREF_KEY = 'bsg_invcount_prefs_v1';

    var state = {
        view: 'search',            // search | orders | sheet | done
        allOrders: null,           // Open orders tab: { entries, loc } | { error }
        ordersFilter: '',
        ordersOpen: {},            // Open orders tab: order refs expanded by the user
        repsClosed: {},            // Open orders tab: sales reps collapsed by the user
        loc: '', account: '',
        q: '', results: [], more: false, page: 0, total: 0, loaded: false, searching: false, searchError: '', stockApplied: true,
        instock: true,             // list only items with quantity on hand
        sheet: {}, order: [],      // itemId -> line; ids in the order added
        memo: '',
        submitting: false, progress: '', submitError: '',
        confirm: false,
        done: null,
        device: '', deviceLabel: '', // this browser's id and the name shown to the administrator
        session: null,             // administrator, shared count: everyone's open lines
        countMode: 'spot'          // spot | full. Never remembered: a full count resets what was not counted, so it is chosen each time
    };
    var searchTimer = null, reqSeq = 0;

    // ------------------------------------------------------------ storage --

    function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
    function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
    // Per tab, and it survives a reload: two tabs keep their own place, and
    // closing the tab forgets it.
    function ssGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
    function ssSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* private mode */ } }

    // ------------------------------------------------------------- scroll --
    // Counting a location is hours of work down a list thousands of rows long,
    // and the page rebuilds itself under the reader: the shared count refreshes
    // every minute, a count saving re-renders, and a manual reload starts empty
    // and fills in from NetSuite a moment later. Each of those would otherwise
    // drop whoever was halfway down Needs review back at the top. The place is
    // kept by the ROW nearest the top of the screen, not the pixel offset, so
    // it holds even when rows above it arrive late, change height as on-hand
    // lands, or leave because someone else's count came in.
    var scroll = { timer: null, quietUntil: 0 };
    function scrollKey() { return 'bsg_invcount_scroll_v1:' + state.view + ':' + (state.loc || 'all'); }
    function scrollY() { return window.pageYOffset || (document.documentElement || {}).scrollTop || 0; }
    function scrollMax() {
        var d = document.documentElement || {};
        return Math.max(0, (d.scrollHeight || 0) - (window.innerHeight || 0));
    }
    function rowAt(id) {
        var rows = document.querySelectorAll('[data-row-for]');
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].getAttribute('data-row-for') === id) { return rows[i]; }
        }
        return null;
    }
    function savedScroll() {
        try { var p = JSON.parse(ssGet(scrollKey()) || 'null'); return (p && typeof p === 'object') ? p : null; }
        catch (e) { return null; }
    }
    function rememberScroll() {
        var y = scrollY();
        // A page too short to hold the place already saved is mid-rebuild --
        // most of the time it is sitting on "Loading everyone's counts..."
        // waiting for NetSuite, with the browser holding the scroll at the
        // bottom of what little there is to show. That is the rebuild, not the
        // reader, and the refresh stays there for a whole round trip, so only
        // the height can tell them apart; the clamp is not always to the top.
        var prev = savedScroll();
        if (prev && scrollMax() + 4 < (Number(prev.y) || 0)) { return; }
        // The rebuild's own jump to the top is not the reader moving either.
        if (y <= 4 && Date.now() < scroll.quietUntil) {
            clearTimeout(scroll.timer);
            scroll.timer = setTimeout(function () { scroll.timer = null; rememberScroll(); }, 300);
            return;
        }
        var anchor = null;
        var rows = document.querySelectorAll('[data-row-for]');
        for (var i = 0; i < rows.length; i++) {
            var top = rows[i].getBoundingClientRect().top + y;
            if (top > y + 4) { break; }                   // rows are in document order
            anchor = { id: rows[i].getAttribute('data-row-for'), off: y - top };
        }
        ssSet(scrollKey(), JSON.stringify({ y: y, id: anchor ? anchor.id : '', off: anchor ? anchor.off : 0 }));
    }
    function restoreScroll() {
        var p = savedScroll();
        if (!p) { return; }
        var target = -1;
        if (p.id) {
            var row = rowAt(String(p.id));
            // off is how far past that row's top the reader had scrolled.
            if (row) { target = row.getBoundingClientRect().top + scrollY() + (Number(p.off) || 0); }
        }
        if (target < 0) { target = Number(p.y) || 0; }
        if (target <= 4) { return; }
        // Already there -- including when the reader has moved since, because
        // only their own scrolling is ever saved. Emptying the page does not
        // reliably leave it at the top: the browser holds the scroll at the
        // bottom of the short "Loading everyone's counts..." page instead, so
        // "anywhere but the top" would have refused to put them back at all.
        if (Math.abs(scrollY() - target) <= 4) { return; }
        // Still loading: too short to hold the place yet, so leave it saved and
        // let the render that brings the rest of the rows in try again.
        if (scrollMax() < target - 4) { return; }
        scroll.quietUntil = Date.now() + 250;
        window.scrollTo(0, target);
    }
    function watchScroll() {
        if (window.history && 'scrollRestoration' in window.history) {
            try { window.history.scrollRestoration = 'manual'; } catch (e) { /* not ours to set */ }
        }
        window.addEventListener('scroll', function () {
            if (scroll.timer) { return; }
            scroll.timer = setTimeout(function () { scroll.timer = null; rememberScroll(); }, 150);
        }, { passive: true });
    }

    function loadPrefs() { try { return JSON.parse(lsGet(PREF_KEY) || '{}') || {}; } catch (e) { return {}; } }
    function savePrefs() { lsSet(PREF_KEY, JSON.stringify({ loc: state.loc, account: state.account, instock: state.instock, device: state.device, deviceLabel: state.deviceLabel, dupes: state.dupes })); }
    function newDeviceId() {
        var s = 'd', chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
        for (var i = 0; i < 20; i++) { s += chars.charAt(Math.floor(Math.random() * chars.length)); }
        return s;
    }

    function sheetKey() { return SHEET_KEY + (state.loc || 'all'); }
    function loadSheet() {
        var saved = null;
        try { saved = JSON.parse(lsGet(sheetKey()) || 'null'); } catch (e) { saved = null; }
        state.sheet = {}; state.order = []; state.memo = '';
        if (saved && saved.sheet && saved.order) {
            state.sheet = saved.sheet; state.order = saved.order.filter(function (id) { return !!state.sheet[id]; });
            state.memo = saved.memo || '';
        }
    }
    function saveSheet() {
        if (!state.order.length && !state.memo) { lsDel(sheetKey()); return; }
        lsSet(sheetKey(), JSON.stringify({ sheet: state.sheet, order: state.order, memo: state.memo, savedAt: Date.now() }));
    }

    // ---------------------------------------------------------------- api --

    function parseJson(t, action) {
        try { return JSON.parse(t); } catch (e) {
            var snippet = String(t || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
            return { ok: false, error: 'Server returned a non-JSON response for "' + action + '". ' + (snippet || '(empty response)') };
        }
    }
    function apiGet(action, params) {
        var qs = Object.keys(params || {}).map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
        }).join('&');
        return fetch(API + '&action=' + action + (qs ? '&' + qs : '') + '&_ts=' + (++reqSeq), { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) { return r.text(); }).then(function (t) { return parseJson(t, action); }).catch(unreachable);
    }
    // fetch() rejects when the request never got an answer: wifi dropped, the
    // tablet slept, the server hung up. Every caller here handles "not ok"
    // and none handles a rejection -- left alone, a single lost request
    // froze that caller for good: a device's saves sat on "Saving..." until
    // someone reloaded the page, with nothing reaching NetSuite meanwhile.
    function unreachable() {
        return { ok: false, offline: true, error: 'Could not reach NetSuite. Check the connection on this device.' };
    }
    function apiPost(action, body) {
        return fetch(API + '&action=' + action + '&_ts=' + (++reqSeq), {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {})
        }).then(function (r) { return r.text(); }).then(function (t) { return parseJson(t, action); }).catch(unreachable);
    }

    // ---------------------------------------------------------------- dom --

    function el(tag, attrs, children) {
        var e = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (k) {
                var v = attrs[k];
                if (v == null || v === false) { return; }
                if (k === 'class') { e.className = v; }
                else if (k === 'text') { e.textContent = v; }
                else if (k.indexOf('on') === 0) { e.addEventListener(k.slice(2), v); }
                else { e.setAttribute(k, v === true ? '' : v); }
            });
        }
        (children || []).forEach(function (c) {
            if (c == null || c === false) { return; }
            e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        });
        return e;
    }
    function fmt(n) {
        n = Number(n);
        if (!isFinite(n)) { return '0'; }
        return (Math.round(n * 10000) / 10000).toString();
    }
    function signed(n) { return (n > 0 ? '+' : '') + fmt(n); }
    // What the units are worth at average cost, for the sheet's summary.
    function money(n) {
        n = Number(n);
        if (!isFinite(n)) { n = 0; }
        var s = Math.abs(Math.round(n * 100) / 100).toFixed(2);
        var parts = s.split('.');
        return (n < 0 ? '-$' : '$') + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + parts[1];
    }
    // What a summary's units are worth at average cost, under its label. Left
    // off entirely when no item carrying a change has a cost, so an account
    // that does not report one shows nothing rather than $0.00.
    function costNote(costed, amount, id) {
        if (!costed) { return null; }
        return el('div', { class: 'ic-cost', id: id, text: money(amount) });
    }
    function locName(id) {
        var hit = (BOOT.locations || []).filter(function (l) { return l.id === id; })[0];
        return hit ? hit.name : '';
    }

    // -------------------------------------------------------------- sheet --

    function round4(n) { return Math.round((Number(n) || 0) * 10000) / 10000; }
    // Who keyed this line, and when: the NetSuite user signed in on this device.
    // It rides on the sheet, the exports and the adjustment line memo, so a
    // doubtful count can be traced back to the person who took it.
    function stamp(line) {
        line.by = BOOT.user || ''; line.at = Date.now(); markDirty(line.id);
        // Counting again is not being finished.
        if (finished().done) { setFinished(false); }
        return line;
    }
    function fmtWhen(ms) {
        if (!ms) { return ''; }
        try { return new Date(ms).toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
        catch (e) { return new Date(ms).toLocaleString(); }
    }
    // A "last modified" from the server: NetSuite hands back the user's own
    // display format, which is shown as is; an ISO string is made readable.
    function fmtAt(v) {
        var t = String(v || '');
        if (!/^\d{4}-\d{2}-\d{2}T/.test(t)) { return t; }
        var d = new Date(t);
        return isNaN(d.getTime()) ? t : fmtWhen(d.getTime());
    }
    // The item name opens its record in a new tab. The generic item page takes
    // any item type, so no record-type lookup is needed.
    // Items with stock on the books that nobody has counted yet. A full count
    // resets every one of them to 0, so each is a discrepancy as real as a
    // miscount -- but with no count line it had no row on the Sheet, and
    // Needs review showed only the counted items that were off. They are
    // listed under Needs review now. The list is read from NetSuite at most
    // every three minutes; items counted since are dropped here, on the page.
    function loadNotCounted(s, force) {
        if (!BOOT.canSubmit) { return; }
        var u = s.notCounted;
        if (u && (u.loading || (!force && Date.now() - (u.at || 0) < 180000))) { return; }
        u = s.notCounted = { loading: true, at: Date.now(), items: u ? u.items : null, error: '' };
        apiPost('uncounted', { loc: state.loc || '' }).then(function (r) {
            u.loading = false; u.at = Date.now();
            if (r && r.ok && !r.truncated) { u.items = (r.items || []).concat(r.blocked || []); u.error = ''; }
            else { u.error = (r && r.error) || (r && r.truncated ? 'too many items to list whole.' : 'Could not reach NetSuite.'); }
            if (state.session && state.session.notCounted === u && state.view === 'sheet' && !state.confirm && !state.submitting) { render(); }
        });
    }
    function notCountedList(s) {
        var u = s.notCounted;
        if (!u || !u.items) { return null; }
        return u.items.filter(function (it) { return !s.byItem[it.id]; });
    }
    function notCountedRow(it, full) {
        var row = el('div', { class: 'ic-row is-review', 'data-uncounted-for': it.id });
        // The discrepancy is shown whichever submit is picked: the books say
        // there is stock and nobody found any. The flag says what a submit
        // would actually do about it.
        var off = it.blocked ? null : round4(-it.onhand);
        row.appendChild(el('div', { class: 'ic-info' }, [
            el('div', { class: 'ic-name' }, [itemLink(it.id, it.name)]),
            it.display ? el('div', { class: 'ic-desc', text: it.display }) : null,
            el('div', { class: 'ic-flag is-review', text: it.blocked ? 'Not counted - needs inventory detail (' + it.blocked + '), cannot be reset here'
                : full ? 'Not counted - the full count resets it to 0' : 'Not counted - a spot count leaves it as it is' }),
            it.committed > 0 ? el('div', { class: 'ic-flag', text: fmt(it.committed) + ' committed to open orders' }) : null
        ]));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On hand', text: fmt(it.onhand) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Avail', text: '' }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Committed', text: fmt(it.committed || 0) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On order', text: '' }));
        row.appendChild(el('div', { class: 'ic-line-ctl' }, [
            el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Count it', onclick: function () {
                state.q = String(it.name || '').split(' : ').pop(); state.loaded = false; state.results = []; state.view = 'search'; render();
            } })
        ]));
        row.appendChild(el('div', { class: 'ic-deltacell' }, [
            el('div', { class: 'ic-delta ' + (off == null ? 'is-zero' : off < 0 ? 'is-neg' : 'is-pos'), text: off == null ? 'n/a' : signed(off) })
        ]));
        row.appendChild(el('div', { class: 'ic-xcell' }));
        row.appendChild(el('div', { class: 'ic-rowpanel' }));
        return row;
    }
    function itemLink(id, name) {
        if (!id) { return el('span', { text: name }); }
        return el('a', { href: '/app/common/item/item.nl?id=' + encodeURIComponent(id), target: '_blank', rel: 'noopener', title: 'Open the item record in a new tab', text: name });
    }
    // ------------------------------------------------------------- shared --
    // Every line this device keys is pushed to NetSuite (action=sync) so the
    // administrator's sheet shows everyone's count. The local sheet stays the
    // working copy: changes are batched, retried on failure, and reconciled
    // with the server on load and every minute. Once a line has been saved,
    // NetSuite owns it -- if it is gone from the server (posted, or discarded
    // by the administrator) it leaves this sheet too.
    var SHARED = !!(BOOT.shared && BOOT.shared.ready);
    // savedAt / goneAt: when a save or a delete of an item last came back from
    // NetSuite. reconcile() reads a snapshot that may be older than either.
    var sync = { dirty: {}, removed: {}, timer: null, inflight: false, status: SHARED ? 'idle' : 'off', error: '', backoff: 0, lastOk: 0, pulling: false, savedAt: {}, goneAt: {} };
    function markDirty(id) { if (!SHARED) { return; } sync.dirty[id] = Date.now(); delete sync.removed[id]; scheduleSync(); }
    function markRemoved(id) { if (!SHARED) { return; } sync.removed[id] = true; delete sync.dirty[id]; scheduleSync(); }
    function pendingCount() { return Object.keys(sync.dirty).length + Object.keys(sync.removed).length; }
    function scheduleSync(ms) {
        if (!SHARED) { return; }
        clearTimeout(sync.timer);
        sync.timer = setTimeout(pushSync, ms == null ? 1200 : ms);
        if (pendingCount() && sync.status !== 'offline') { sync.status = 'pending'; }
        paintSync();
    }
    function pushSync() {
        if (!SHARED || sync.inflight) { return; }
        if (BOOT.multiLoc && !state.loc) { return; }
        var ids = Object.keys(sync.dirty).slice(0, 50), dels = Object.keys(sync.removed).slice(0, 50);
        if (!ids.length && !dels.length) { sync.status = 'saved'; paintSync(); return; }
        var sentAt = {}, upserts = [];
        ids.forEach(function (id) {
            sentAt[id] = sync.dirty[id];
            var l = state.sheet[id];
            if (l) { upserts.push({ item: id, shelf: shelfOf(l), orders: l.orders || [], onhand: l.onhand }); }
        });
        sync.inflight = true; sync.status = 'saving'; paintSync();
        apiPost('sync', { loc: state.loc || '', device: state.device, label: state.deviceLabel || '', upserts: upserts, deletes: dels }).then(function (res) {
            sync.inflight = false;
            if (!res || !res.ok) {
                sync.status = 'offline'; sync.error = (res && res.error) || 'Could not reach NetSuite.';
                sync.backoff = Math.min(60000, sync.backoff ? sync.backoff * 2 : 5000);
                scheduleSync(sync.backoff);
                return;
            }
            sync.backoff = 0; sync.error = ''; sync.lastOk = Date.now();
            var failed = {}, nFailed = 0, firstErr = '';
            (res.errors || []).forEach(function (e) { failed[e.item] = e.error; nFailed++; if (!firstErr) { firstErr = e.error; } });
            ids.forEach(function (id) {
                if (sync.dirty[id] !== sentAt[id]) { return; }      // changed again while in flight: goes next time
                delete sync.dirty[id];
                var l = state.sheet[id];
                if (l) { if (failed[id]) { l.error = 'Not saved to NetSuite: ' + failed[id]; } else { l.synced = true; l.error = ''; sync.savedAt[id] = Date.now(); } }
            });
            dels.forEach(function (id) { delete sync.removed[id]; sync.goneAt[id] = Date.now(); });
            saveSheet();
            // The administrator's merged sheet now lags this device's own lines.
            if (BOOT.canSubmit && state.session && (upserts.length || dels.length)) { state.session.stale = true; }
            if (nFailed) {
                // NetSuite refused these (a mandatory field, a permission): say so
                // in the header and leave them until the line is edited again.
                sync.failed = nFailed; sync.error = firstErr; sync.status = 'error'; paintSync();
                if (pendingCount()) { scheduleSync(50); }
                return;
            }
            sync.failed = 0;
            if (pendingCount()) { scheduleSync(50); } else { sync.status = 'saved'; paintSync(); }
        });
    }
    function syncText() {
        if (!SHARED) { return ''; }
        var n = pendingCount();
        if (sync.status === 'saving') { return 'Saving to NetSuite…'; }
        if (sync.status === 'offline') { return 'Not saved (' + n + ' line' + (n === 1 ? '' : 's') + ') — retrying' + (sync.error ? ': ' + String(sync.error).slice(0, 160) : ''); }
        if (sync.status === 'error') { return 'NetSuite refused ' + sync.failed + ' line' + (sync.failed === 1 ? '' : 's') + ': ' + sync.error; }
        if (sync.status === 'pending') { return n + ' line' + (n === 1 ? '' : 's') + ' to save'; }
        if (sync.lastOk) { return 'Saved to NetSuite · ' + fmtWhen(sync.lastOk); }
        return 'Shared count';
    }
    function paintSync() {
        var e = document.getElementById('icSync');
        if (!e) { return; }
        e.textContent = syncText();
        e.className = 'ic-sync' + ((sync.status === 'offline' || sync.status === 'error') ? ' is-bad' : (sync.status === 'saving' || sync.status === 'pending') ? ' is-busy' : '');
        e.title = sync.error || '';
        paintSessionBanner();
    }
    // A save refused because NetSuite no longer knows who this tab is: the
    // session behind it went stale (timed out, or the person signed in again
    // or switched role in another tab), or NetSuite answered with a login
    // page instead of JSON. Retrying never fixes that -- only a reload signs
    // the tab back in -- so it gets a banner nobody can miss, not just the
    // small header text.
    function sessionLost() {
        return SHARED && sync.status === 'offline' && /no signed-in user|non-json response/i.test(String(sync.error || ''));
    }
    function sessionBanner() {
        return el('div', { id: 'icSession', class: 'ic-session', role: 'alert', hidden: !sessionLost() }, [
            el('p', {}, [
                el('b', { text: 'NetSuite is not reporting a signed-in user for this tab, so nothing can save. ' }),
                'Your counts are safe in this browser and will go up once it is fixed. Reload the page first (a session that timed out, or a sign-in or role switch in another tab, comes back with a reload). If this banner returns straight away, send your administrator the line below and the footer of this page.',
                el('br'),
                el('small', { id: 'icSessionWhy', class: 'ic-meta' })
            ]),
            el('button', { class: 'ic-btn is-sm', type: 'button', text: 'Reload page', onclick: function () { location.reload(); } })
        ]);
    }
    function paintSessionBanner() {
        var b = document.getElementById('icSession');
        if (!b) { return; }
        b.hidden = !sessionLost();
        var w = document.getElementById('icSessionWhy');
        if (w) { w.textContent = sessionLost() ? String(sync.error || '') : ''; }
    }
    // What the server holds for this device against what the browser holds.
    // Lines never saved are pushed; lines saved before and now gone from the
    // server were posted or discarded, so they leave here too; lines on both
    // sides are pushed only when they differ (the browser is the working copy).
    // "I'm finished": said by the counter, per location, kept in this
    // browser, and reported to the administrator with every heartbeat.
    function finishedKey() { return 'bsg_invcount_done_v1:' + (state.loc || 'all'); }
    function finished() {
        try { var f = JSON.parse(lsGet(finishedKey()) || 'null'); return (f && f.done) ? f : { done: false, at: 0 }; }
        catch (e) { return { done: false, at: 0 }; }
    }
    function setFinished(on) {
        if (on) { lsSet(finishedKey(), JSON.stringify({ done: true, at: Date.now() })); } else { lsDel(finishedKey()); }
        beat();
    }
    // Tells the administrator's sheet this device is here, what it holds,
    // and what has not saved. Sent with every reconcile (about once a
    // minute while the tab is showing) and whenever "finished" changes.
    // Nothing waits on the answer: it is a status report.
    function beat() {
        if (!SHARED || (BOOT.multiLoc && !state.loc)) { return; }
        var f = finished();
        var stuck = sync.status === 'offline' || sync.status === 'error';
        apiPost('presence', { loc: state.loc || '', device: state.device, label: state.deviceLabel || '', lines: state.order.length,
            pending: pendingCount(), note: stuck ? String(sync.error || '').slice(0, 160) : '', done: !!f.done, doneAt: f.at || 0, version: BOOT.version || '' });
    }
    function finishedControl() {
        if (!SHARED) { return null; }
        var f = finished(), n = pendingCount();
        if (f.done) {
            return el('div', { class: 'ic-devlabel' }, [
                el('b', { text: 'Marked finished · ' + fmtWhen(f.at) }),
                el('span', { class: 'ic-meta', text: 'The administrator can see you are done. Counting anything else takes the mark off again.' }),
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Not finished after all', onclick: function () { setFinished(false); render(); } })
            ]);
        }
        return el('div', { class: 'ic-devlabel' }, [
            el('button', { class: 'ic-btn is-sm', type: 'button', text: 'I\'m finished counting', onclick: function () {
                if (pendingCount()) { state.finishMsg = pendingCount() + ' of your lines have not saved to NetSuite yet. Wait until the top of the page says Saved, then press this again.'; render(); return; }
                state.finishMsg = ''; setFinished(true); render();
            } }),
            el('span', { class: 'ic-meta', text: state.finishMsg || (n ? n + ' line' + (n === 1 ? '' : 's') + ' still saving…' : 'Press when you have counted everything you were given, so the administrator knows not to wait for you.') })
        ]);
    }

    function reconcile() {
        if (!SHARED || sync.pulling) { return; }
        if (BOOT.multiLoc && !state.loc) { return; }
        beat();
        sync.pulling = true;
        // The answer is a snapshot taken some time after this moment. A save or
        // a delete that came back from NetSuite since then may not be in it, so
        // its absence (or presence) there proves nothing: without this check a
        // line saved while the request was out was dropped from the sheet as
        // "posted or discarded", and a line just removed was put back, each
        // until the next reconcile a minute later.
        var askedAt = Date.now();
        function since(map, id) { return (map[id] || 0) >= askedAt; }
        apiGet('mine', { loc: state.loc || '', device: state.device }).then(function (res) {
            sync.pulling = false;
            if (!res || !res.ok) { sync.status = 'offline'; sync.error = (res && res.error) || 'Could not reach NetSuite.'; paintSync(); scheduleSync(15000); return; }
            var server = {}, changed = false, cleared = false;
            (res.lines || []).forEach(function (s) { server[s.item] = s; });
            state.order.slice().forEach(function (id) {
                var l = state.sheet[id], s = server[id];
                if (!l) { return; }
                if (!s) {
                    if (since(sync.savedAt, id)) { return; }           // saved after the snapshot: it is there now
                    if (l.synced && !sync.dirty[id]) { removeLocal(id); changed = true; cleared = true; }
                    else { sync.dirty[id] = sync.dirty[id] || Date.now(); }
                    return;
                }
                var same = round4(s.shelf) === round4(shelfOf(l)) && JSON.stringify((s.orders || []).map(function (o) { return [o.ref, o.qty]; })) === JSON.stringify((l.orders || []).map(function (o) { return [o.ref, o.qty]; }));
                if (!same) { sync.dirty[id] = sync.dirty[id] || Date.now(); }
                else { l.synced = true; }
            });
            (res.lines || []).forEach(function (s) {
                if (state.sheet[s.item] || sync.removed[s.item] || since(sync.goneAt, s.item)) { return; }
                var line = ensureLine({ id: s.item, name: s.name || ('item ' + s.item), onhand: s.onhand });
                line.orders = (s.orders || []).slice();
                line.count = round4((Number(s.shelf) || 0) + ordersTotal(line));
                line.by = BOOT.user || ''; line.at = Date.now(); line.synced = true;
                changed = true;
            });
            saveSheet(); updateBadge();
            // The count this device finished has been posted (or discarded):
            // the next one starts unfinished.
            if (cleared && !state.order.length && finished().done) { setFinished(false); }
            if (pendingCount()) { scheduleSync(100); } else { sync.status = sync.lastOk ? 'saved' : 'idle'; if (!sync.lastOk) { sync.lastOk = Date.now(); } paintSync(); }
            if (changed && state.view !== 'done') { render(); }
        });
    }
    // Who is holding this device, as the administrator will see it.
    function deviceLabelField() {
        if (!SHARED) { return null; }
        return el('div', { class: 'ic-devlabel' }, [
            el('label', { for: 'icDevLabel', text: 'This device' }),
            el('input', { id: 'icDevLabel', type: 'text', maxlength: '40', placeholder: 'e.g. Warehouse tablet 1', value: state.deviceLabel || '', autocomplete: 'off',
                onchange: function (ev) { state.deviceLabel = String(ev.target.value || '').trim().slice(0, 40); savePrefs(); state.order.forEach(function (id) { markDirty(id); }); } }),
            el('span', { class: 'ic-meta', text: 'Shown with your name on the administrator\'s sheet, so a count can be traced to a place as well as a person.' })
        ]);
    }
    // Shown to administrators until the custom record exists.
    function setupNotice() {
        var sh = BOOT.shared || {}, su = BOOT.sharedSetup || {}, F = su.fields || {};
        var spec = { item: 'List/Record → Item (mandatory)', location: 'List/Record → Location', shelf: 'Decimal Number', orders: 'Long Text', onhand: 'Decimal Number',
            counter: 'List/Record → Employee', device: 'Free-Form Text', label: 'Free-Form Text', posted: 'Check Box', adjustment: 'List/Record → Transaction' };
        var list = el('ul', {}, [el('li', {}, ['Record type, ID ', el('code', { text: su.record || '' }), ' — Access Type: No Permission Required'])]);
        Object.keys(spec).forEach(function (k) {
            if (!F[k]) { return; }
            list.appendChild(el('li', {}, [el('code', { text: F[k] }), ' — ' + spec[k] + (sh.missing && sh.missing === F[k] ? '  ← missing' : '')]));
        });
        if (su.countedAt) { list.appendChild(el('li', {}, [el('code', { text: su.countedAt }), ' — Free-Form Text (optional: lets "Keep the latest" go by when an item was counted)'])); }
        return el('div', { class: 'ic-setup' }, [
            el('b', { text: 'Shared count is not set up yet' }),
            el('p', { text: 'Until the custom record below exists, each device keeps its own sheet and only this one can be submitted from here. Create it once (Customization › Lists, Records & Fields › Record Types › New, then its Fields subtab), then reload this page. NetSuite said: ' + (sh.error || 'record type missing') + '.' }),
            list
        ]);
    }

    function ordersTotal(line) {
        var t = 0;
        (line.orders || []).forEach(function (o) { t += Number(o.qty) || 0; });
        return round4(t);
    }
    function belowCommitted(line) {
        var c = Number(line.committed) || 0;
        return !line.blocked && c > 0 && (Number(line.count) || 0) < c;
    }

    function lineFor(item) {
        return state.sheet[item.id] || null;
    }
    // A sheet line for the item, created from whatever we know about it. Lines
    // created from the Open orders tab know only id and name; hydrateLine fills
    // in on-hand etc. in the background.
    function ensureLine(item) {
        var line = state.sheet[item.id];
        if (!line) {
            line = { id: item.id, name: item.name || ('item ' + item.id), display: item.display || '', desc: item.desc || '', upc: item.upc || '', vendor: item.vendor || '',
                parent: item.parent || '',
                onhand: item.onhand, available: item.available, committed: item.committed, onorder: item.onorder, cost: item.cost, blocked: item.blocked || '', count: 0, orders: [] };
            state.sheet[item.id] = line;
            state.order.push(item.id);
            if (item.onhand == null) { hydrateLine(item.id); }
        }
        return line;
    }
    var hydrating = {};
    function hydrateLine(id) {
        if (hydrating[id]) { return; }
        hydrating[id] = true;
        apiPost('onhand', { ids: [id], loc: state.loc || '' }).then(function (res) {
            hydrating[id] = false;
            var line = state.sheet[id], fresh = res && res.ok && res.items && res.items[id];
            if (!line || !fresh) { return; }
            line.name = fresh.name || line.name; line.display = fresh.display; line.desc = fresh.desc; line.upc = fresh.upc; line.vendor = fresh.vendor; line.parent = fresh.parent || '';
            line.onhand = fresh.onhand; line.available = fresh.available; line.committed = fresh.committed; line.onorder = fresh.onorder; line.cost = fresh.cost; line.blocked = fresh.blocked || '';
            saveSheet();
            markDirty(id);
            if (state.view === 'sheet') { render(); }
        });
    }
    // The Qty box holds what is ON THE SHELF. Units committed to open orders
    // that have been pulled are not on the shelf; they come back in by ticking
    // those orders, which add on top. So the shelf NetSuite expects is
    // Available (on hand - committed), and the total it expects is on hand.
    function shelfOf(line) {
        return round4((Number(line.count) || 0) - ordersTotal(line));
    }
    // "Correct" on a result row: the counter looked, and the shelf holds what
    // NetSuite expects -- Available. Committed units are accounted for on the
    // Open orders tab, not here, so ticking this alone leaves the line short by
    // the committed quantity until those orders are ticked too (the sheet says
    // so). With nothing committed, Available is on hand and the delta is zero.
    function confirmExpected(item) {
        return setCount(item, Number(item.available) || 0);
    }
    // Drives the Correct box: the shelf matches Available.
    function matchesExpected(line) {
        if (!line || line.blocked || line.available == null) { return false; }
        return shelfOf(line) === round4(Number(line.available) || 0);
    }
    // Drives "· no change" and the confirm panel: the total matches on hand, so
    // this line produces no adjustment at all.
    function noChange(line) {
        return !!line && !line.blocked && round4(Number(line.count) || 0) === round4(Number(line.onhand) || 0);
    }

    // The Qty box on a result row is what was found on the shelf; units ticked
    // on open orders sit on top of it.
    function setCount(item, count) {
        var line = ensureLine(item);
        line.count = round4(count + ordersTotal(line));
        line.viaTick = false;
        line.error = '';
        line.addedAt = Date.now();
        stamp(line);
        saveSheet();
        updateBadge();
        return line;
    }
    // Tick / untick an open order (or picked/packed fulfillment) for an item:
    // its committed units go into that item's count and the order is recorded.
    function orderKey(entry) { return (entry && (entry.key || entry.ref)) || ''; }
    function tickOrder(item, entry, checked) {
        var existed = !!state.sheet[item.id];
        var line = ensureLine(item);
        if (!existed) { line.viaTick = true; } // never keyed: only here because of a tick
        // What is on the shelf, before any order tick is counted on top. Taken
        // first so the total below can be rebuilt from it rather than nudged up
        // and down: a stale tick left by an older key scheme would otherwise
        // stay baked into the count even once its entry has gone.
        var shelfPortion = shelfOf(line);
        var k = orderKey(entry);
        // A plain order ref means this item has only this one line on the
        // order, so any tick naming that order is this same line under an
        // older label and gives way. A ref#line only gives way to its own
        // line number, leaving a genuine sibling line alone.
        var oneLine = k === entry.ref;
        line.orders = (line.orders || []).filter(function (o) {
            return oneLine ? o.ref !== entry.ref : orderKey(o) !== k;
        });
        if (checked) { line.orders.push({ ref: entry.ref, key: k, qty: round4(entry.committed) }); }
        line.count = round4(shelfPortion + ordersTotal(line));
        if (!checked && line.viaTick && !line.orders.length && line.count === 0) {
            removeLine(item.id);
            return null;
        }
        stamp(line);
        line.error = '';
        saveSheet();
        updateBadge();
        return line;
    }
    // Ticks made on other devices (action=ticks), shown locked on this one so
    // nobody hunts for units that have already been found.
    var others = { map: {}, lines: {}, loadedAt: 0, loading: false, error: '', waiters: [] };
    function othersKey(item, key) { return String(item) + '|' + String(key); }
    function loadOthers(cb) {
        if (!SHARED || (BOOT.multiLoc && !state.loc)) { if (cb) { cb(false); } return; }
        if (cb) { others.waiters.push(cb); }
        if (others.loading) { return; }            // the fetch in flight will call every waiter
        others.loading = true;
        apiGet('ticks', { loc: state.loc || '', device: state.device }).then(function (res) {
            others.loading = false;
            var waiters = others.waiters; others.waiters = [];
            var changed = false;
            if (!res || !res.ok) {
                others.error = (res && res.error) || 'Could not reach NetSuite.';
            } else {
                var map = {}, lines = {};
                // Recorded under the key it was stored with AND under the bare
                // order ref, so a tick another counter made under an older key
                // scheme still shows this device that those units are found.
                (res.ticks || []).forEach(function (t) {
                    var who = { name: t.name || 'someone', label: t.label || '' };
                    map[othersKey(t.item, t.key || t.ref)] = who;
                    if (t.ref) { var byRef = othersKey(t.item, t.ref); if (!map[byRef]) { map[byRef] = who; } }
                });
                (res.lines || []).forEach(function (l) { (lines[String(l.item)] = lines[String(l.item)] || []).push({ name: l.name || 'someone', label: l.label || '', shelf: Number(l.shelf) || 0, on: Number(l.on) || 0, at: l.at || '' }); });
                changed = JSON.stringify(map) !== JSON.stringify(others.map) || JSON.stringify(lines) !== JSON.stringify(others.lines) || !!others.error;
                others.map = map; others.lines = lines; others.loadedAt = Date.now(); others.error = '';
            }
            waiters.forEach(function (w) { try { w(changed); } catch (e) { /* one bad waiter must not stop the rest */ } });
        });
    }
    // Repaints the Open orders tab that is on screen now, whichever render
    // built it -- a callback from an earlier fetch must not paint a dead one.
    function repaintOrders() {
        if (state.view === 'orders' && state.repaintOrders) { state.repaintOrders(); }
    }
    function othersStale() { return SHARED && Date.now() - others.loadedAt > 30000; }
    // Other devices' lines for an item on the count list, or null.
    function countedByOthers(itemId) { var l = others.lines[String(itemId)]; return l && l.length ? l : null; }
    function countedByText(list, prefix) {
        return prefix + list.map(function (l) { return l.name + (l.label ? ' · ' + l.label : '') + ': ' + fmt(l.shelf + l.on) + (l.on ? ' (incl. ' + fmt(l.on) + ' on open orders)' : '') + (l.at ? ' · ' + fmtAt(l.at) : ''); }).join('; ');
    }
    // Someone else's line whose shelf is what NetSuite expects: their Correct.
    function othersMatch(list, item) {
        if (!list || !item || item.available == null) { return false; }
        var avail = round4(Number(item.available) || 0);
        return list.some(function (l) { return round4(l.shelf) === avail; });
    }
    function resultItem(id) { return state.results.filter(function (it) { return String(it.id) === String(id); })[0] || null; }
    // Repaint every count-list row on screen after other devices' lines changed.
    function repaintCounted() {
        if (state.view !== 'search') { return; }
        Array.prototype.forEach.call(document.querySelectorAll('.ic-row[data-row-for]'), function (row) { refreshResultRow(row.getAttribute('data-row-for')); });
    }
    // 'me', or who on another device ticked this order line, or null.
    // itemId + the entry's own key (its ref alone when two lines don't share
    // one, its ref#line when they do) -- passing a bare ref would treat two
    // separate lines of the same item on one order as a single tick.
    function tickedBy(itemId, key) {
        if (isTicked(itemId, key)) { return 'me'; }
        return others.map[othersKey(itemId, key)] || null;
    }
    function tickedByText(t) { return 'ticked by ' + t.name + (t.label ? ' · ' + t.label : ''); }
    // A plain order ref means the item has only this one line on the order, so
    // any tick naming that order is this line, whatever key scheme labelled it.
    // A ref#line is one of several siblings and only its own tick counts.
    function isTicked(itemId, key) {
        var line = state.sheet[itemId];
        if (!line) { return false; }
        var plain = String(key).indexOf('#') === -1;
        return (line.orders || []).some(function (o) { return plain ? o.ref === key : orderKey(o) === key; });
    }
    function inclText(line) {
        var t = ordersTotal(line);
        return t ? 'Includes ' + fmt(t) + ' on open orders: ' + line.orders.map(function (o) { return o.ref; }).join(', ') : '';
    }

    function removeLocal(id) {
        delete state.sheet[id];
        state.order = state.order.filter(function (x) { return x !== id; });
        saveSheet();
        updateBadge();
    }
    function removeLine(id) {
        removeLocal(id);
        markRemoved(id);
    }
    function parseCount(v) {
        var s = String(v == null ? '' : v).trim();
        if (!s) { return null; }
        var n = Number(s);
        if (!isFinite(n) || n < 0) { return null; }
        return Math.round(n * 10000) / 10000;
    }
    function totals() {
        var lines = 0, pos = 0, neg = 0, blocked = 0, below = 0, changed = 0, posCost = 0, negCost = 0, costed = false;
        state.order.forEach(function (id) {
            var l = state.sheet[id];
            if (!l) { return; }
            lines++;
            if (l.blocked) { blocked++; return; }
            if (belowCommitted(l)) { below++; }
            if (!noChange(l)) { changed++; }
            var d = (Number(l.count) || 0) - (Number(l.onhand) || 0);
            var c = Number(l.cost) || 0;
            if (c > 0 && d !== 0) { costed = true; }
            if (d > 0) { pos += d; posCost += d * c; } else { neg += -d; negCost += -d * c; }
        });
        return { lines: lines, pos: pos, neg: neg, blocked: blocked, below: below, changed: changed, posCost: posCost, negCost: negCost, costed: costed };
    }
    function sheetSize() {
        if (SHARED && BOOT.canSubmit && state.session && state.session.items) { return state.session.items.length; }
        return state.order.length;
    }
    function updateBadge() {
        var b = document.getElementById('icSheetBadge');
        if (b) { b.textContent = String(sheetSize()); }
    }

    // ------------------------------------------------------------- search --

    // Loads one page of the item list: the full in-stock list when the search box
    // is empty, the matching subset when it is not. reset = start from page 0
    // (existing rows stay on screen until the new page lands, so typing does
    // not flicker); otherwise appends the next page.
    function runSearch(reset) {
        var q = state.q.trim();
        if (BOOT.multiLoc && !state.loc) {
            state.results = []; state.total = 0; state.more = false; state.loaded = false; state.searching = false; state.searchError = '';
            renderResults();
            return;
        }
        state.searching = true; state.searchError = '';
        renderResults();
        var mySeq = ++searchSeq;
        var page = reset ? 0 : state.page + 1;
        apiGet('search', { q: q, loc: state.loc || '', page: page, instock: state.instock ? 'T' : 'F' }).then(function (res) {
            if (mySeq !== searchSeq) { return; } // a newer request superseded this one
            state.searching = false;
            if (!res || !res.ok) {
                state.searchError = (res && res.error) || 'Could not load items.';
                if (reset) { state.results = []; state.total = 0; state.more = false; }
            } else {
                state.results = reset ? res.items : state.results.concat(res.items);
                state.total = typeof res.total === 'number' ? res.total : state.results.length;
                state.page = res.page || 0;
                state.more = !!res.more;
                state.stockApplied = res.stockApplied !== false;
                state.loaded = true;
            }
            renderResults();
            if (reset && q && res && res.ok) { autoFocusSingle(q); }
        });
    }
    function setInStock(v) {
        if (state.instock === v) { return; }
        state.instock = v; savePrefs();
        runSearch(true);
    }
    function countLabel(q) {
        var n = state.total, shown = state.results.length;
        var where = state.loc ? ' at ' + locName(state.loc) : '';
        if (q) {
            return (n > shown ? shown + ' of ' + n : String(n)) + ' match' + (n === 1 ? '' : 'es') + ' for "' + q + '"' + (state.instock ? ' in stock' : '');
        }
        return (n > shown ? shown + ' of ' + n : String(n)) + (state.instock ? ' items in stock' : ' items') + where;
    }
    var searchSeq = 0;

    // A barcode scanner types the UPC and presses Enter: when the query lands on
    // exactly one countable item, jump straight to its count box.
    function autoFocusSingle(q) {
        var live = state.results.filter(function (it) { return !it.blocked; });
        if (live.length !== 1) { return; }
        var only = live[0];
        var exact = only.upc && only.upc === q;
        if (!exact && state.results.length !== 1) { return; }
        var input = document.querySelector('[data-qty-for="' + only.id + '"]');
        if (input) { input.focus(); input.select(); }
    }

    function onSearchInput(ev) {
        state.q = ev.target.value;
        var clear = document.getElementById('icClear');
        if (clear) { clear.style.display = state.q ? '' : 'none'; }
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () { runSearch(true); }, 280);
    }
    function onSearchKey(ev) {
        if (ev.key !== 'Enter') { return; }
        ev.preventDefault();
        clearTimeout(searchTimer);
        runSearch(true);
    }

    var ordersCache = {};   // itemId -> { orders: [...] } | { error } for this page load

    // The open orders for one item, loaded on first open. Each gets a checkbox:
    // ticking it puts the order's committed units into the item's count.
    function ordersPanel(item, onChange) {
        var box = el('div', { class: 'ic-orders', hidden: true });
        function paint() {
            box.innerHTML = '';
            var cached = ordersCache[item.id];
            if (!cached) {
                box.appendChild(el('div', { class: 'ic-progress', text: 'Loading open orders…' }));
                apiGet('orders', { item: item.id, loc: state.loc || '' }).then(function (res) {
                    ordersCache[item.id] = (!res || !res.ok) ? { error: (res && res.error) || 'Could not load orders.' } : { orders: res.orders || [] };
                    if (!box.hidden) { paint(); }
                });
                return;
            }
            if (cached.error) { box.appendChild(el('div', { class: 'ic-error', text: cached.error })); return; }
            if (!cached.orders.length) {
                box.appendChild(el('div', { text: 'No received-but-unshipped sales orders for this item' + (state.loc ? ' at ' + locName(state.loc) : '') + '. Anything marked shipped is already off the books.' }));
                return;
            }
            box.appendChild(el('div', { class: 'ic-meta', text: 'Received or pulled for these orders, not marked shipped. Tick an order once you have found its units (staged, at the decorator, waiting for pickup): they are added to the count.' }));
            if (others.error) { box.appendChild(el('div', { class: 'ic-error', text: 'Other devices\' ticks could not be loaded: ' + others.error })); }
            cached.orders.forEach(function (o) { box.appendChild(orderRow(item, o, onChange)); });
        }
        return {
            box: box,
            toggle: function () {
                if (!box.hidden) { box.hidden = true; return; }
                box.hidden = false;
                paint();
                if (othersStale()) { loadOthers(function (changed) { if (changed && !box.hidden) { paint(); } }); }
            }
        };
    }

    // "0 shipped of 10 · 10 to count (10 layaway) · Pending Fulfillment"
    function orderDetail(o) {
        return fmt(o.shipped) + ' shipped of ' + fmt(o.qty) + ' · ' + fmt(o.committed) + ' to count'
            + (o.pulled ? ' (' + fmt(o.pulled) + ' ' + String(o.pulledStatus || 'pulled').toLowerCase() + (o.uncommitted && !/^packed, not yet shipped$/.test(o.pulledStatus || '') ? ', do not commit' : '') + ')' : '')
            + (o.backordered ? ' · ' + fmt(o.backordered) + ' more not received yet' : '')
            + (o.status ? ' · ' + o.status : '');
    }

    // One order line with its checkbox, shared by the item panels and the
    // Open orders tab.
    function orderRow(item, o, onChange) {
        var off = !(o.committed > 0);
        var by = tickedBy(item.id, orderKey(o)), theirs = by && by !== 'me';
        var cb = el('input', { type: 'checkbox', 'aria-label': 'Counted: ' + o.ref + ' ' + (o.itemName || item.name || '') });
        cb.checked = !!by;
        cb.disabled = off || !!theirs;
        cb.addEventListener('change', function () {
            tickOrder(item, o, cb.checked);
            if (onChange) { onChange(); }
        });
        var detail = orderDetail(o);
        return el('label', { class: 'ic-order' + (off ? ' is-off' : '') + (theirs ? ' is-others' : '') }, [
            cb,
            el('span', {}, [
                o.url ? el('a', { href: o.url, target: '_blank', rel: 'noopener', text: o.ref }) : el('b', { text: o.ref }),
                o.customer ? ' · ' + o.customer : '',
                el('br'),
                el('small', { text: detail + (o.date ? ' · ' + o.date : '') }),
                theirs ? el('small', { class: 'ic-tickedby', text: ' · ' + tickedByText(by) }) : null
            ])
        ]);
    }

    // "Committed: 10" with the number clickable when there is something to see.
    function committedEl(committed, panel) {
        if (!(Number(committed) > 0)) { return el('b', { text: fmt(committed == null ? 0 : committed) }); }
        return el('button', { class: 'ic-commit-link', type: 'button', text: fmt(committed), 'aria-label': 'Show open orders (' + fmt(committed) + ' committed)', onclick: function () { panel.toggle(); } });
    }

    function onSheetText(line) {
        var t = ordersTotal(line);
        return 'On sheet: ' + fmt(line.count)
            + (t ? ' (incl. ' + fmt(t) + ' on open orders)' : '')
            + (noChange(line) ? ' · no change' : '');
    }

    function resultRow(item) {
        var line = lineFor(item), theirs = countedByOthers(item.id);
        var panel = ordersPanel(item, function () { refreshResultRow(item.id); });
        var row = el('div', { class: 'ic-row' + (line || theirs ? ' is-onsheet' : '') + (item.blocked ? ' is-blocked' : ''), 'data-row-for': item.id });
        var info = el('div', { class: 'ic-info' }, [
            el('div', { class: 'ic-name' }, [itemLink(item.id, item.name)]),
            (item.display || item.desc) ? el('div', { class: 'ic-desc', text: item.display && item.desc && item.display !== item.desc ? item.display + ' - ' + item.desc : (item.display || item.desc) }) : null,
            item.upc ? el('div', { class: 'ic-meta', text: 'UPC ' + item.upc }) : null,
            item.blocked ? el('div', { class: 'ic-flag', text: 'Needs inventory detail (' + item.blocked + ') - adjust manually' }) : null,
            line ? el('div', { class: 'ic-onsheet', 'data-onsheet-for': item.id, text: onSheetText(line) }) : null,
            theirs ? el('div', { class: 'ic-onsheet is-others', 'data-others-for': item.id, text: countedByText(theirs, line ? 'Also counted by ' : 'Counted by ') }) : null
        ]);
        row.appendChild(info);
        row.appendChild(el('div', { class: 'ic-vendor', text: item.vendor || '' }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On hand', 'data-cell': 'onhand', text: fmt(item.onhand) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Avail', 'data-cell': 'available', text: fmt(item.available) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Committed', 'data-cell': 'committed' }, [committedEl(item.committed, panel)]));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On order', 'data-cell': 'onorder', text: fmt(item.onorder) }));
        var ctl = el('div', { class: 'ic-ctl' });
        row.appendChild(ctl);
        row.appendChild(el('div', { class: 'ic-rowpanel' }, [panel.box]));
        if (!item.blocked) {
            var input = el('input', {
                class: 'ic-qty', type: 'text', inputmode: 'decimal', enterkeyhint: 'next', autocomplete: 'off', placeholder: 'Qty',
                // The box is what is on the shelf; ticked orders sit on top
                // of it (setCount adds them). It used to be filled with the
                // TOTAL, so pressing Enter or Update on a row that already had
                // ticked orders keyed the total back in as the shelf and
                // added the ticked units a second time, every time.
                'data-qty-for': item.id, value: line ? fmt(shelfOf(line)) : '', 'aria-label': 'Counted quantity for ' + item.name
            });
            var btn = el('button', { class: 'ic-btn', type: 'button', text: line ? 'Update' : 'Add' });
            // Right of Add: "counted it, the book is right". Ticking it puts the
            // item on the sheet at its current on-hand (zero delta); unticking
            // takes it back off.
            var ok = el('input', { type: 'checkbox', 'data-ok-for': item.id,
                'aria-label': 'Counted ' + (item.name || 'this item') + ' and the shelf holds the expected ' + fmt(item.available) });
            ok.checked = matchesExpected(line);
            // Nobody on this device has keyed it, but someone else found the
            // expected quantity: their Correct shows, and stays theirs.
            if (!line && othersMatch(theirs, item)) { ok.checked = true; ok.disabled = true; }
            ok.addEventListener('change', function () {
                if (ok.checked) {
                    confirmExpected(item);
                    input.value = fmt(item.available);
                } else {
                    removeLine(item.id);
                    input.value = '';
                }
                refreshResultRow(item.id);
            });
            var okWrap = el('label', { class: 'ic-ok' + (ok.checked ? ' is-on' : '') + (ok.disabled ? ' is-others' : ''), title: 'Counted, and the shelf holds the expected ' + fmt(item.available) + (Number(item.committed) > 0 ? ' (the ' + fmt(item.committed) + ' committed are accounted for on Open orders)' : '') }, [
                ok, el('span', { text: 'Correct' })
            ]);
            function commit(advance) {
                var c = parseCount(input.value);
                if (c === null) { input.focus(); input.classList.add('is-bad'); return; }
                setCount(item, c);
                refreshResultRow(item.id);
                if (advance) {
                    var all = Array.prototype.slice.call(document.querySelectorAll('[data-qty-for]'));
                    var idx = all.indexOf(input);
                    var next = all[idx + 1];
                    if (next) { next.focus(); next.select(); }
                    else { var s = document.getElementById('icSearch'); if (s) { s.focus(); s.select(); } }
                }
            }
            input.addEventListener('keydown', function (ev) {
                if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
            });
            btn.addEventListener('click', function () { commit(false); });
            ctl.appendChild(input); ctl.appendChild(btn); ctl.appendChild(okWrap);
        }
        return row;
    }

    // Repaint the on-sheet tag / button of one result row after its line changed.
    function refreshResultRow(itemId) {
        var row = document.querySelector('[data-row-for="' + itemId + '"]');
        if (!row) { return; }
        var line = state.sheet[itemId], theirs = countedByOthers(itemId), item = resultItem(itemId);
        var info = row.querySelector('.ic-info');
        var tag = info && info.querySelector('[data-onsheet-for]');
        var otag = info && info.querySelector('[data-others-for]');
        var btn = row.querySelector('.ic-ctl .ic-btn');
        var ok = row.querySelector('[data-ok-for]');
        if (ok) {
            ok.checked = matchesExpected(line);
            ok.disabled = false;
            if (!line && othersMatch(theirs, item)) { ok.checked = true; ok.disabled = true; }
            // :has() is not everywhere yet, so the green state is a class too.
            if (ok.parentNode) { ok.parentNode.className = 'ic-ok' + (ok.checked ? ' is-on' : '') + (ok.disabled ? ' is-others' : ''); }
        }
        if (line) {
            if (btn) { btn.textContent = 'Update'; }
            if (tag) { tag.textContent = onSheetText(line); }
            else if (info) { info.appendChild(el('div', { class: 'ic-onsheet', 'data-onsheet-for': itemId, text: onSheetText(line) })); }
        } else {
            if (btn) { btn.textContent = 'Add'; }
            if (tag) { tag.parentNode.removeChild(tag); }
        }
        if (theirs) {
            var txt = countedByText(theirs, line ? 'Also counted by ' : 'Counted by ');
            if (otag) { otag.textContent = txt; }
            else if (info) { info.appendChild(el('div', { class: 'ic-onsheet is-others', 'data-others-for': itemId, text: txt })); }
        } else if (otag) { otag.parentNode.removeChild(otag); }
        if (line || theirs) { row.classList.add('is-onsheet'); } else { row.classList.remove('is-onsheet'); }
    }

    function renderResults() {
        var box = document.getElementById('icResults');
        if (!box) { return; }
        box.innerHTML = '';
        if (state.searchError) { box.appendChild(el('div', { class: 'ic-error', text: state.searchError })); }
        if (BOOT.multiLoc && !state.loc) {
            box.appendChild(el('div', { class: 'ic-empty', text: 'Pick a location at the top to load its inventory.' }));
            return;
        }
        var q = state.q.trim();
        if (state.instock && state.loaded && !state.stockApplied) {
            box.appendChild(el('div', { class: 'ic-warn', text: 'This account does not support the In stock filter, so every item is listed.' }));
        }
        box.appendChild(el('div', { class: 'ic-listhead' }, [
            el('div', { class: 'ic-count', text: state.loaded ? countLabel(q) : '' }),
            el('div', { class: 'ic-seg', role: 'group', 'aria-label': 'Which items to list' }, [
                el('button', { class: 'ic-segbtn' + (state.instock ? ' is-on' : ''), type: 'button', text: 'In stock', onclick: function () { setInStock(true); } }),
                el('button', { class: 'ic-segbtn' + (!state.instock ? ' is-on' : ''), type: 'button', text: 'All items', onclick: function () { setInStock(false); } })
            ])
        ]));
        var list = el('div', { class: 'ic-list' });
        naturalItemOrder(state.results).forEach(function (it) { list.appendChild(resultRow(it)); });
        if (othersStale()) { loadOthers(function (changed) { if (changed) { repaintCounted(); } }); }
        var table = el('div', { class: 'ic-table is-items' });
        if (state.results.length) {
            table.appendChild(el('div', { class: 'ic-thead' }, [
                el('div', { text: 'Item' }),
                el('div', { text: 'Vendor' }),
                el('div', { class: 'ic-th-num', text: 'On hand' }),
                el('div', { class: 'ic-th-num', text: 'Avail' }),
                el('div', { class: 'ic-th-num', text: 'Committed' }),
                el('div', { class: 'ic-th-num', text: 'On order' }),
                el('div', { class: 'ic-th-num', text: 'Count' })
            ]));
        }
        table.appendChild(list);
        box.appendChild(table);
        if (state.searching) {
            box.appendChild(el('div', { class: 'ic-progress', text: state.results.length ? 'Loading…' : 'Loading inventory…' }));
        } else if (!state.results.length) {
            var msg;
            if (q) { msg = 'No ' + (state.instock ? 'in-stock ' : '') + 'items match "' + q + '".' + (state.instock ? ' Try All items.' : ''); }
            else { msg = state.instock ? 'Nothing in stock at this location. Try All items.' : 'No inventory items at this location.'; }
            box.appendChild(el('div', { class: 'ic-empty', text: msg }));
        } else if (state.more) {
            var left = Math.max(0, state.total - state.results.length);
            box.appendChild(el('div', { class: 'ic-more' }, [
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Load more' + (left ? ' (' + left + ' left)' : ''), onclick: function () { runSearch(false); } })
            ]));
        }
        // The rows this list was waiting for have landed, so the place saved
        // before a reload can be held now even though it could not be earlier.
        restoreScroll();
    }

    function renderSearchView(main) {
        var wrap = el('div', { class: 'ic-search' }, [
            el('input', {
                id: 'icSearch', type: 'text', placeholder: 'Style #, description, UPC…', value: state.q,
                autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search',
                oninput: onSearchInput, onkeydown: onSearchKey
            }),
            el('button', { id: 'icClear', class: 'ic-clear', type: 'button', text: '×', 'aria-label': 'Clear search', style: state.q ? '' : 'display:none', onclick: function () {
                state.q = ''; var s = document.getElementById('icSearch'); if (s) { s.value = ''; s.focus(); }
                var c = document.getElementById('icClear'); if (c) { c.style.display = 'none'; }
                runSearch(true);
            } })
        ]);
        main.appendChild(wrap);
        main.appendChild(el('p', { class: 'ic-hint', text: 'Every item at this location is listed below; In stock keeps those with quantity on hand; what is only on order has not been received and is not listed. Search to jump to one, key what is on the shelf and press Add (Enter jumps to the next item), or tick Correct when the shelf holds the expected quantity. Units pulled for open orders are added on the Open orders tab. Counts wait on the Sheet tab until you submit.' }));
        main.appendChild(el('div', { id: 'icResults' }));
        renderResults();
        if (!(BOOT.multiLoc && !state.loc)) { main.appendChild(exportBar('items')); }
        if (!state.loaded && !state.searching && !state.searchError) { runSearch(true); }
    }

    // -------------------------------------------------------------- sheet --

    function sheetRow(line) {
        var row = el('div', { class: 'ic-row' + (line.error ? ' has-error' : '') });
        var delta = el('div', { class: 'ic-delta' });
        var warn = el('div', { class: 'ic-commit-warn' });
        var incl = el('div', { class: 'ic-incl' });
        var who = el('div', { class: 'ic-meta ic-who' });
        var input = el('input', { class: 'ic-qty', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: fmt(line.count), 'aria-label': 'Counted quantity for ' + line.name });
        function paintDelta() {
            if (line.blocked) { delta.className = 'ic-delta is-zero'; delta.textContent = 'n/a'; return; }
            var d = round4((Number(line.count) || 0) - (Number(line.onhand) || 0));
            delta.className = 'ic-delta ' + (d > 0 ? 'is-pos' : d < 0 ? 'is-neg' : 'is-zero');
            delta.textContent = signed(d);
        }
        function paintWarn() {
            if (belowCommitted(line)) {
                warn.textContent = fmt(line.committed) + ' units are committed to open sales orders and are not counted here yet. Tick those orders (below, or on the Open orders tab) to bring them in, or ship what has already left. Otherwise this line adjusts down by ' + fmt(round4((Number(line.onhand) || 0) - (Number(line.count) || 0))) + '.';
                warn.hidden = false;
            } else { warn.hidden = true; }
        }
        function paint() {
            input.value = fmt(line.count);
            paintDelta();
            var t = inclText(line);
            incl.textContent = t; incl.hidden = !t;
            who.textContent = line.by ? 'Counted by ' + line.by + (line.at ? ' · ' + fmtWhen(line.at) : '') : '';
            who.hidden = !line.by;
            paintWarn();
            saveSheet(); paintTotals();
        }
        // This box is the TOTAL (shelf + ticked orders). A total smaller
        // than the units ticked on open orders has no shelf count left in it
        // -- it used to be sent as a negative shelf, which NetSuite refused,
        // leaving the older number saved while this screen showed the new.
        function tooLow(c) {
            var t = ordersTotal(line);
            if (!(c < t)) { return false; }
            warn.textContent = 'That is less than the ' + fmt(t) + ' units ticked on open orders for this item. Enter at least ' + fmt(t) + ', or untick an order first.';
            warn.hidden = false;
            return true;
        }
        function apply(v) {
            var c = parseCount(v);
            if (c === null || tooLow(c)) { return; }
            line.count = c; line.error = ''; row.classList.remove('has-error'); stamp(line); paint();
        }
        input.addEventListener('input', function () {
            var c = parseCount(input.value);
            if (c === null || tooLow(c)) { return; }
            line.count = c; line.error = ''; row.classList.remove('has-error'); stamp(line);
            // no input.value rewrite while typing (keeps the caret); update the rest
            paintDelta(); paintWarn();
            saveSheet(); paintTotals();
        });
        input.addEventListener('blur', function () { paint(); });
        var minus = el('button', { class: 'ic-step', type: 'button', text: '−', 'aria-label': 'Minus one', onclick: function () { apply(Math.max(0, (Number(line.count) || 0) - 1)); } });
        var plus = el('button', { class: 'ic-step', type: 'button', text: '+', 'aria-label': 'Plus one', onclick: function () { apply((Number(line.count) || 0) + 1); } });
        var remove = el('button', { class: 'ic-x', type: 'button', text: '×', 'aria-label': 'Remove ' + line.name, onclick: function () {
            removeLine(line.id); render();
        } });

        var panel = ordersPanel(line, paint);
        var ordersBtn = el('button', { class: 'ic-link', type: 'button', text: 'Open orders' + (Number(line.committed) > 0 ? ' (' + fmt(line.committed) + ' committed)' : ''), onclick: function () { panel.toggle(); } });

        row.appendChild(el('div', { class: 'ic-info' }, [
            el('div', { class: 'ic-name' }, [itemLink(line.id, line.name)]),
            (line.display || line.desc) ? el('div', { class: 'ic-desc', text: line.display || line.desc }) : null,
            line.vendor ? el('div', { class: 'ic-meta', text: line.vendor }) : null,
            who,
            line.blocked ? el('div', { class: 'ic-flag', text: 'Needs inventory detail (' + line.blocked + ') - will be skipped' }) : null,
            line.blocked ? null : ordersBtn
        ]));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On hand', text: fmt(line.onhand) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Avail', text: fmt(line.available) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Committed' }, [committedEl(line.committed, panel)]));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On order', text: fmt(line.onorder) }));
        row.appendChild(el('div', { class: 'ic-line-ctl' }, [minus, input, plus]));
        row.appendChild(el('div', { class: 'ic-deltacell' }, [delta]));
        row.appendChild(el('div', { class: 'ic-xcell' }, [remove]));
        row.appendChild(el('div', { class: 'ic-rowpanel' }, [
            line.error ? el('div', { class: 'ic-error', text: line.error }) : null,
            incl,
            warn,
            panel.box
        ]));
        paint();
        return row;
    }

    // ------------------------------------------------------- shared sheet --
    // The administrator's sheet in a shared count: everyone's open lines,
    // merged per item. Two counters on one item are two sub-lines that add up
    // -- a warehouse count and a retail-floor count of the same SKU -- and
    // either can be left out, or the total set by hand, before posting.

    // The administrator's leave-out and hand-set-total decisions, kept in
    // this browser so a page reload (not just a same-tab reload of the
    // session) does not silently put an unticked duplicate back in.
    function sessionPrefsKey(loc) { return 'bsg_invcount_session_v1:' + (loc || 'all'); }
    function loadSessionPrefs(loc) {
        try { var p = JSON.parse(lsGet(sessionPrefsKey(loc)) || 'null'); return (p && typeof p === 'object') ? p : {}; }
        catch (e) { return {}; }
    }
    function saveSessionPrefs() {
        var s = state.session;
        if (!s) { return; }
        lsSet(sessionPrefsKey(s.loc), JSON.stringify({ excluded: s.excluded, overrides: s.overrides, overrideSig: s.overrideSig }));
    }
    function loadSession(after) {
        var prev = state.session || {};
        // Same location, same in-page session: carry its live decisions
        // forward. A brand new page (prev.loc unset or a different location)
        // has no live session to carry, so it picks up what was saved.
        var carried = prev.loc === state.loc ? prev : loadSessionPrefs(state.loc);
        state.session = { loc: state.loc, loading: true, error: '', lines: [], items: [], byItem: {}, fresh: {}, freshDone: false, loadedAt: 0, truncated: false,
            excluded: carried.excluded || {}, overrides: carried.overrides || {}, overrideSig: carried.overrideSig || {}, droppedOverrides: prev.loc === state.loc ? (prev.droppedOverrides || []) : [],
            remaining: prev.loc === state.loc ? prev.remaining : undefined,
            notCounted: prev.loc === state.loc ? prev.notCounted : undefined,
            filter: prev.filter || 'all', precheck: null };
        var s = state.session;
        apiGet('session', { loc: state.loc || '' }).then(function (res) {
            if (state.session !== s) { return; }   // superseded (location change, discard)
            s.loading = false;
            if (!res || !res.ok) { s.error = (res && res.error) || 'Could not load the shared count.'; render(); return; }
            s.lines = res.lines || []; s.truncated = !!res.truncated; s.loadedAt = Date.now();
            s.devices = res.devices || [];
            mergeSession(s);
            pruneDecisions(s);
            updateBadge();
            if (state.view === 'sheet') { render(); loadFresh(s, after); }
            else if (after) { after(); }
        });
    }
    function mergeSession(s) {
        var byItem = {}, items = [];
        s.lines.forEach(function (l) {
            var m = byItem[l.item];
            if (!m) { m = byItem[l.item] = { id: l.item, name: l.name || ('item ' + l.item), subs: [] }; items.push(m); }
            m.subs.push(l);
        });
        // Sub-lines oldest first (the server sends newest first so 'seq' can
        // say which is latest); names and memos then read in counting order.
        items.forEach(function (m) { m.subs.sort(function (a, b) { return (Number(b.seq) || 0) - (Number(a.seq) || 0); }); });
        items.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
        s.items = naturalItemOrder(items); s.byItem = byItem;
    }
    // The counts behind an item, as one string: which lines, and what each
    // holds. A hand-set total is a decision about exactly these.
    function subsSig(m) {
        return m.subs.map(function (l) { return [String(l.id), round4(Number(l.shelf) || 0), JSON.stringify((l.orders || []).map(function (o) { return [o.ref, o.key || o.ref, o.qty]; }))].join(':'); }).sort().join('|');
    }
    // A hand-set total is kept in this browser by item, so it outlives the
    // counts it was typed over: a counter re-keys the item, a second person
    // counts it, or the lines are cleared and the item is counted afresh next
    // month -- and the old number would quietly decide what posts. So a total
    // is dropped as soon as the lines under it are not the ones it was set
    // over, and the sheet says which items that happened to. Leave-outs name
    // a line, not an item, and simply go when their line does. (A total saved
    // before this check existed has nothing to compare; it adopts the lines
    // it finds.) A truncated load cannot tell "gone" from "not shown", so it
    // prunes nothing.
    function pruneDecisions(s) {
        if (s.truncated) { return; }
        var changed = false, lineIds = {};
        s.lines.forEach(function (l) { lineIds[l.id] = true; });
        Object.keys(s.excluded).forEach(function (id) { if (!lineIds[id]) { delete s.excluded[id]; changed = true; } });
        Object.keys(s.overrides).forEach(function (item) {
            var m = s.byItem[item], sig = m ? subsSig(m) : '';
            if (m && s.overrideSig[item] == null) { s.overrideSig[item] = sig; changed = true; return; }
            if (m && s.overrideSig[item] === sig) { return; }
            if (m) { s.droppedOverrides.push(m.name); }
            delete s.overrides[item]; delete s.overrideSig[item]; changed = true;
        });
        Object.keys(s.overrideSig).forEach(function (item) { if (s.overrides[item] == null) { delete s.overrideSig[item]; changed = true; } });
        if (changed) { saveSessionPrefs(); }
    }
    // Fresh on-hand for every merged item, 200 at a time; the deltas the
    // administrator sees are against NetSuite right now, not the counters' screens.
    function loadFresh(s, after) {
        if (s.freshLoading || s.freshDone) { if (after) { after(); } return; }
        var ids = s.items.map(function (m) { return m.id; }), i = 0;
        s.freshLoading = true;
        function next() {
            if (state.session !== s) { return; }
            if (i >= ids.length) { s.freshLoading = false; s.freshDone = true; render(); if (after) { after(); } return; }
            var batch = ids.slice(i, i + 200); i += 200;
            apiPost('onhand', { ids: batch, loc: state.loc || '' }).then(function (res) {
                if (res && res.ok && res.items) { Object.keys(res.items).forEach(function (k) { s.fresh[k] = res.items[k]; }); }
                batch.forEach(function (id) { if (!s.fresh[id]) { s.fresh[id] = { missing: true }; } });
                next();
            });
        }
        next();
    }
    // The merged count for an item: the shelf units of the counters not left
    // out, plus each ticked open order once (two people ticking the same order
    // are agreeing, not doubling it), unless the administrator set a total.
    // Two people on one item: the same number from both is one count, not
    // double (they found the same shelf); different numbers are added up --
    // two areas of the building -- or, with "Keep the latest" on, the newest
    // one is kept (the same shelf counted again, better).
    // Remembered in this browser: it decides what a submit posts, so a reload
    // must not quietly put an administrator back on adding.
    function dupeMode() { return state.dupes === 'latest' ? 'latest' : 'add'; }
    function setDupeMode(v) { state.dupes = v; savePrefs(); render(); }
    // One entry per real order line, however many ticks name it. Ticks stored
    // while this feature's keying changed carry different labels for the very
    // same line -- a bare order ref from before line-aware keys, a ref#line
    // after -- and two counters who both found the same units each stored
    // their own. Only a ref whose ticks carry genuinely DIFFERENT line numbers
    // is two lines (two decoration jobs on one blank); everything else is one
    // line wearing more than one label, and counts once.
    function collapseOrderEntries(list) {
        var byRef = {}, order = [];
        (list || []).forEach(function (o) {
            if (!o) { return; }
            var ref = String(o.ref == null ? '' : o.ref);
            var m = (o.key && o.key !== ref) ? /#(.+)$/.exec(String(o.key)) : null;
            if (!byRef[ref]) { byRef[ref] = []; order.push(ref); }
            byRef[ref].push({ line: m ? m[1] : null, qty: Number(o.qty) || 0 });
        });
        var out = [];
        order.forEach(function (ref) {
            var seen = {}, lines = [];
            byRef[ref].forEach(function (e) { if (e.line != null && !seen[e.line]) { seen[e.line] = true; lines.push(e.line); } });
            if (lines.length > 1) {
                lines.forEach(function (n) {
                    out.push({ ref: ref, qty: byRef[ref].filter(function (e) { return e.line === n; })[0].qty });
                });
            } else {
                out.push({ ref: ref, qty: byRef[ref][0].qty });
            }
        });
        return out;
    }
    function mergedFor(m) {
        var s = state.session, shelf = 0, rawOrders = [], names = [], ids = [], live = 0, latest = '', latestSeq = Infinity, liveSubs = [];
        m.subs.forEach(function (l) {
            ids.push(l.id);
            if (s.excluded[l.id]) { return; }
            live++;
            liveSubs.push(l);
            (l.orders || []).forEach(function (o) { rawOrders.push(o); });
            if (l.counterName && names.indexOf(l.counterName) === -1) { names.push(l.counterName); }
            // 'at' is display text ("9/14/2026 9:05 am") and does not sort;
            // seq does (0 = saved most recently).
            if ((Number(l.seq) || 0) < latestSeq) { latestSeq = Number(l.seq) || 0; latest = String(l.at || ''); }
        });
        var orders = collapseOrderEntries(rawOrders);
        var mode = 'one', keptBy = '';
        if (liveSubs.length > 1) {
            if (dupeMode() === 'latest') {
                var newest = liveSubs.reduce(function (a, b) { return (Number(b.seq) || 0) < (Number(a.seq) || 0) ? b : a; });
                shelf = round4(Number(newest.shelf) || 0); mode = 'latest'; keptBy = newest.counterName || '';
            } else {
                liveSubs.forEach(function (l) { shelf += round4(Number(l.shelf) || 0); }); mode = 'added';
            }
        } else if (liveSubs.length === 1) { shelf = Number(liveSubs[0].shelf) || 0; }
        var onOrders = 0;
        orders.forEach(function (o) { onOrders += o.qty; });
        var computed = round4(shelf + onOrders);
        var ov = s.overrides[m.id];
        var total = ov != null ? round4(ov) : computed;
        var f = s.fresh[m.id] || {};
        var onhand = f.onhand == null ? null : Number(f.onhand);
        var drift = m.subs.some(function (l) { return !s.excluded[l.id] && l.onhand != null && onhand != null && round4(l.onhand) !== round4(onhand); });
        var usable = !f.missing && !f.blocked && live > 0;
        return { computed: computed, total: total, overridden: ov != null, orders: orders, onOrders: onOrders,
            names: names, ids: ids, seen: m.subs.map(function (l) { return { id: l.id, shelf: l.shelf, orders: l.orders || [] }; }),
            live: live, latest: latest, fresh: f, onhand: onhand, drift: drift, usable: usable, mode: mode, keptBy: keptBy,
            delta: onhand == null || !usable ? null : round4(total - onhand),
            // Needs review: every item that would actually post a + or -
            // adjustment (a real discrepancy, whether one counter or several),
            // plus anything that cannot post normally (missing or blocked) --
            // an item that lands exactly on its on-hand needs nobody's time.
            review: !!f.missing || !!f.blocked || (onhand != null && usable && round4(total - onhand) !== 0) };
    }
    function sharedTotals(s) {
        var t = { items: 0, pos: 0, neg: 0, changed: 0, review: 0, blocked: 0, counters: {}, lines: 0, multi: 0, multiPos: 0, multiNeg: 0, posCost: 0, negCost: 0, costed: false };
        s.items.forEach(function (m) {
            var g = mergedFor(m);
            t.items++; t.lines += m.subs.length;
            if (g.review) { t.review++; }
            if (g.live > 1) { t.multi++; }
            if (!g.usable) { t.blocked++; return; }
            if (g.delta == null) { return; }
            if (g.delta !== 0) { t.changed++; }
            var c = Number(g.fresh && g.fresh.cost) || 0;
            if (c > 0 && g.delta !== 0) { t.costed = true; }
            if (g.delta > 0) { t.pos += g.delta; t.posCost += g.delta * c; if (g.live > 1) { t.multiPos += g.delta; } } else { t.neg += -g.delta; t.negCost += -g.delta * c; if (g.live > 1) { t.multiNeg += -g.delta; } }
        });
        s.lines.forEach(function (l) {
            var k = (l.counterName || 'Unknown') + '|' + (l.label || '');
            var c = t.counters[k] || (t.counters[k] = { name: l.counterName || 'Unknown', label: l.label || '', lines: 0, at: '', seq: Infinity });
            c.lines++;
            if ((Number(l.seq) || 0) < c.seq) { c.seq = Number(l.seq) || 0; c.at = l.at || ''; }
        });
        return t;
    }

    function sharedRow(m) {
        var s = state.session, g = mergedFor(m), f = g.fresh;
        var row = el('div', { class: 'ic-row' + (g.review ? ' is-review' : '') + (f.missing ? ' has-error' : ''), 'data-row-for': m.id });
        var subs = el('div', { class: 'ic-subs' });
        m.subs.forEach(function (l) {
            var off = !!s.excluded[l.id];
            var cb = el('input', { type: 'checkbox', 'aria-label': 'Include the count from ' + (l.counterName || 'this counter') });
            cb.checked = !off;
            cb.addEventListener('change', function () { if (cb.checked) { delete s.excluded[l.id]; } else { s.excluded[l.id] = true; } saveSessionPrefs(); render(); });
            var extra = (l.orders || []).length ? ' + ' + (l.orders || []).map(function (o) { return fmt(o.qty) + ' on ' + o.ref; }).join(', ') : '';
            var stale = l.onhand != null && g.onhand != null && round4(l.onhand) !== round4(g.onhand);
            subs.appendChild(el('label', { class: 'ic-sub' + (off ? ' is-off' : ''), 'data-sub-for': l.id }, [
                m.subs.length > 1 ? cb : el('span', { class: 'ic-sub-dot', text: '·' }),
                el('span', {}, [
                    el('b', { text: fmt(l.shelf) + extra }),
                    ' · ' + (l.counterName || 'unknown') + (l.label ? ' · ' + l.label : '') + (l.at ? ' · ' + fmtAt(l.at) : ''),
                    stale ? el('span', { class: 'ic-drift', text: ' · on hand was ' + fmt(l.onhand) + ' when counted' }) : null
                ])
            ]));
        });
        var input = el('input', { class: 'ic-qty' + (g.overridden ? ' is-override' : ''), type: 'text', inputmode: 'decimal', autocomplete: 'off', value: fmt(g.total), 'aria-label': 'Counted quantity for ' + m.name });
        input.addEventListener('change', function () {
            var c = parseCount(input.value);
            if (c === null) { input.value = fmt(g.total); return; }
            if (c === g.computed) { delete s.overrides[m.id]; delete s.overrideSig[m.id]; } else { s.overrides[m.id] = c; s.overrideSig[m.id] = subsSig(m); }
            saveSessionPrefs();
            render();
        });
        var reset = el('button', { class: 'ic-x', type: 'button', text: '↺', title: 'Back to the counted total (' + fmt(g.computed) + ')', 'aria-label': 'Use the counted total', onclick: function () { delete s.overrides[m.id]; delete s.overrideSig[m.id]; saveSessionPrefs(); render(); } });
        if (!g.overridden) { reset.style.visibility = 'hidden'; }
        var delta = el('div', { class: 'ic-delta ' + (g.delta == null ? 'is-zero' : g.delta > 0 ? 'is-pos' : g.delta < 0 ? 'is-neg' : 'is-zero'), text: g.delta == null ? (f.missing || f.blocked ? 'n/a' : '…') : signed(g.delta) });
        row.appendChild(el('div', { class: 'ic-info' }, [
            el('div', { class: 'ic-name' }, [itemLink(m.id, f.name || m.name)]),
            (f.display || f.desc) ? el('div', { class: 'ic-desc', text: f.display || f.desc }) : null,
            m.subs.length > 1 ? el('div', { class: 'ic-flag is-review', text: m.subs.length + ' counters' + (g.live < m.subs.length ? ' · ' + (m.subs.length - g.live) + ' left out' : '') + (g.mode === 'latest' ? ' · latest kept' + (g.keptBy ? ' (' + g.keptBy + ')' : '') : g.mode === 'added' ? ' · added together' : '') }) : null,
            g.drift ? el('div', { class: 'ic-flag', text: 'On hand changed since it was counted' }) : null,
            f.missing ? el('div', { class: 'ic-flag', text: 'Not found at this location - will be skipped' }) : null,
            f.blocked ? el('div', { class: 'ic-flag', text: 'Needs inventory detail (' + f.blocked + ') - will be skipped' }) : null,
            g.overridden ? el('div', { class: 'ic-onsheet', text: 'Total set by hand · counted ' + fmt(g.computed) }) : null,
            subs
        ]));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On hand', text: g.onhand == null ? '…' : fmt(g.onhand) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Avail', text: f.available == null ? '…' : fmt(f.available) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'Committed', text: f.committed == null ? '…' : fmt(f.committed) }));
        row.appendChild(el('div', { class: 'ic-num', 'data-label': 'On order', text: f.onorder == null ? '…' : fmt(f.onorder) }));
        row.appendChild(el('div', { class: 'ic-line-ctl' }, [input]));
        row.appendChild(el('div', { class: 'ic-deltacell' }, [delta]));
        row.appendChild(el('div', { class: 'ic-xcell' }, [reset]));
        row.appendChild(el('div', { class: 'ic-rowpanel' }, [
            g.orders.length ? el('div', { class: 'ic-incl', text: 'Includes ' + fmt(g.onOrders) + ' on open orders: ' + g.orders.map(function (o) { return o.ref; }).join(', ') }) : null
        ]));
        return row;
    }

    // What the export carries: the sheet as it is on screen, so Needs review
    // exports the items being reviewed rather than all 2,000 of them.
    function sharedExportLines() {
        var s = state.session;
        var out = [];
        s.items.forEach(function (m) {
            var g = mergedFor(m), f = g.fresh;
            if (s.filter === 'review' && !g.review) { return; }
            out.push({ name: f.name || m.name, display: f.display || f.desc || '', vendor: f.vendor || '', parent: f.parent || '', cost: f.cost,
                onhand: g.onhand, count: g.total, orders: g.orders, by: g.names.join(', '), when: fmtAt(g.latest) });
        });
        // Needs review ends with the items nobody counted, so its export does
        // too: counted 0 against what the books hold, marked NOT COUNTED.
        if (s.filter === 'review') {
            (notCountedList(s) || []).forEach(function (it) {
                out.push({ name: it.name, display: it.display || '', vendor: it.vendor || '', parent: it.parent || '', cost: it.cost,
                    onhand: it.onhand, count: 0, orders: [], by: 'NOT COUNTED', when: '' });
            });
        }
        return out;
    }

    function renderSharedSheetView(main) {
        if (BOOT.multiLoc && !state.loc) {
            main.appendChild(el('div', { class: 'ic-empty', text: 'Pick a location at the top to load the shared count.' }));
            return;
        }
        var s = state.session;
        // Not while a confirm is open: a reload swaps in a new sheet that has
        // no uncounted list and no pre-check, leaving the confirm waiting on
        // answers nobody asked for. The submit itself re-checks every line.
        if (!s || s.loc !== state.loc || (s.stale && !s.loading && !state.submitting && !state.confirm)) { loadSession(); s = state.session; }
        main.appendChild(deviceLabelField());
        main.appendChild(finishedControl());
        if (s.loading) { main.appendChild(el('div', { class: 'ic-progress', text: 'Loading everyone\'s counts…' })); return; }
        if (s.error) {
            main.appendChild(el('div', { class: 'ic-error', text: s.error }));
            main.appendChild(el('div', { class: 'ic-actions' }, [el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Try again', onclick: function () { loadSession(); render(); } })]));
            return;
        }
        if (!s.freshDone) { loadFresh(s); }
        if (!s.notCounted || s.filter === 'review') { loadNotCounted(s); }
        var nc = notCountedList(s);
        var t = sharedTotals(s);
        var counterKeys = Object.keys(t.counters).sort();
        main.appendChild(el('div', { class: 'ic-sum' }, [
            el('div', {}, [el('b', { id: 'icTotLines', text: String(t.items) }), 'items']),
            el('div', {}, [el('b', { text: String(counterKeys.length) }), 'counters']),
            el('div', {}, [el('b', { id: 'icTotPos', text: '+' + fmt(t.pos) }), 'units up', costNote(t.costed, t.posCost, 'icTotPosCost')]),
            el('div', {}, [el('b', { id: 'icTotNeg', text: '−' + fmt(t.neg) }), 'units down', costNote(t.costed, t.negCost, 'icTotNegCost')]),
            el('div', {}, [el('b', { text: state.loc ? locName(state.loc) : (BOOT.multiLoc ? 'No location' : 'All locations') }), 'location'])
        ]));
        if (counterKeys.length) {
            main.appendChild(el('div', { class: 'ic-chips' }, counterKeys.map(function (k) {
                var c = t.counters[k];
                return el('span', { class: 'ic-chip' }, [el('b', { text: c.name }), c.label ? el('span', { text: c.label }) : null, el('span', { class: 'ic-meta', text: c.lines + ' line' + (c.lines === 1 ? '' : 's') + (c.at ? ' · ' + fmtAt(c.at) : '') })]);
            })));
        }
        var board = devicesPanel(s);
        if (board) { main.appendChild(board); }
        var full = state.countMode === 'full';
        var where = state.loc ? ' at ' + locName(state.loc) : '';
        main.appendChild(el('div', { class: 'ic-dupes', id: 'icCountMode' }, [
            el('div', { class: 'ic-dupes-text' }, [
                el('b', { text: full ? 'Full year-end count. ' : 'Spot count. ' }),
                full
                    ? 'Items counted or ticked post as counted, and every other item with stock on the books' + where + ' is reset to 0 -- if nobody counted it, it is not here. You are shown that list, and must confirm it, before anything posts.'
                    : 'Only the items counted below change. Everything else' + where + ' is left exactly as it is.'
            ]),
            el('div', { class: 'ic-seg', role: 'group', 'aria-label': 'What this submit covers' }, [
                el('button', { class: 'ic-segbtn' + (!full ? ' is-on' : ''), type: 'button', text: 'Spot count', onclick: function () { setCountMode('spot'); } }),
                el('button', { class: 'ic-segbtn' + (full ? ' is-on' : ''), type: 'button', text: 'Full year-end count', onclick: function () { setCountMode('full'); } })
            ])
        ]));
        if (t.multi) {
            main.appendChild(el('div', { class: 'ic-dupes', id: 'icDupes' }, [
                el('div', { class: 'ic-dupes-text' }, [
                    el('b', { text: t.multi + ' item' + (t.multi === 1 ? ' was' : 's were') + ' counted by two people. ' }),
                    (dupeMode() === 'latest' ? 'Only the latest count is kept for each -- for a shelf counted twice by mistake, even when both counters landed on the same number.' : 'The counts are added up for each -- for two areas of the building.') + ' Those items carry +' + fmt(t.multiPos) + ' / −' + fmt(t.multiNeg) + ' of the units up / down. This choice is remembered in this browser.'
                ]),
                (dupeMode() === 'latest' && !BOOT.countedAt && (BOOT.sharedSetup || {}).countedAt) ? el('div', { class: 'ic-dupes-text' }, [
                    el('b', { text: 'Latest here means saved last, which is not always counted last. ' }),
                    'Renaming a device re-saves all of its lines, so they can look newest. Check the kept counter on each item below, or add a Free-Form Text field ',
                    el('code', { text: BOOT.sharedSetup.countedAt }),
                    ' to the BSG Count Line record so the page can go by when each item was actually counted (lines counted before the field exists keep going by their save).'
                ]) : null,
                el('div', { class: 'ic-seg', role: 'group', 'aria-label': 'Two people counted the same item' }, [
                    el('button', { class: 'ic-segbtn' + (dupeMode() === 'add' ? ' is-on' : ''), type: 'button', text: 'Add them up', onclick: function () { setDupeMode('add'); } }),
                    el('button', { class: 'ic-segbtn' + (dupeMode() === 'latest' ? ' is-on' : ''), type: 'button', text: 'Keep the latest', onclick: function () { setDupeMode('latest'); } })
                ])
            ]));
        }
        if (s.droppedOverrides.length) {
            var dn = s.droppedOverrides.length;
            main.appendChild(el('div', { class: 'ic-warn' }, [
                'The counts changed under ' + dn + ' item' + (dn === 1 ? '' : 's') + ' whose total you had set by hand, so ' + (dn === 1 ? 'that total was' : 'those totals were') + ' dropped and the counted total is back: '
                    + s.droppedOverrides.slice(0, 5).join(', ') + (dn > 5 ? ', …' : '') + '. Check ' + (dn === 1 ? 'it' : 'them') + ' and set the total again if it still applies. ',
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'OK', onclick: function () { s.droppedOverrides = []; render(); } })
            ]));
        }
        if (s.truncated) { main.appendChild(el('div', { class: 'ic-warn', text: 'The shared count has more than 5,000 lines; only the first 5,000 are shown. Post these, then reload for the rest.' })); }
        if (state.submitError) { main.appendChild(el('div', { class: 'ic-error', text: state.submitError })); }
        if (!s.items.length) {
            main.appendChild(el('div', { class: 'ic-empty', text: 'Nobody has counted anything yet at this location. Counts appear here as each device saves them.' }));
            main.appendChild(el('div', { class: 'ic-actions' }, [
                el('button', { class: 'ic-btn', type: 'button', text: 'Go to search', onclick: function () { state.view = 'search'; render(); } }),
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Reload', onclick: function () { loadSession(); render(); } })
            ]));
            return;
        }
        main.appendChild(el('div', { class: 'ic-listhead' }, [
            el('div', { class: 'ic-count', text: t.lines + ' line' + (t.lines === 1 ? '' : 's') + ' from ' + counterKeys.length + ' counter' + (counterKeys.length === 1 ? '' : 's') + ' · ' + t.review + ' to review · ' + t.changed + ' change' + (t.changed === 1 ? '' : 's') + (nc ? ' · ' + nc.length + ' not counted' : '') + (s.loadedAt ? ' · loaded ' + fmtWhen(s.loadedAt) : '') }),
            el('div', { class: 'ic-actions' }, [
                el('div', { class: 'ic-seg', role: 'group', 'aria-label': 'Which items to list' }, [
                    el('button', { class: 'ic-segbtn' + (s.filter === 'all' ? ' is-on' : ''), type: 'button', text: 'All', onclick: function () { s.filter = 'all'; render(); } }),
                    el('button', { class: 'ic-segbtn' + (s.filter === 'review' ? ' is-on' : ''), type: 'button', text: 'Needs review (' + (t.review + (nc ? nc.length : 0)) + ')', onclick: function () { s.filter = 'review'; render(); } })
                ]),
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Reload', onclick: function () { state.submitError = ''; loadSession(); loadNotCounted(state.session, true); render(); } })
            ])
        ]));
        var list = el('div', { class: 'ic-list' });
        var shown = 0;
        s.items.forEach(function (m) {
            if (s.filter === 'review' && !mergedFor(m).review) { return; }
            shown++;
            list.appendChild(sharedRow(m));
        });
        var ncNote = null;
        if (s.filter === 'review') {
            var nu = s.notCounted || {};
            if (nc && nc.length) {
                shown += nc.length;
                list.appendChild(el('div', { class: 'ic-commit-warn', id: 'icNotCounted' }, [el('p', {}, [
                    el('b', { text: nc.length + ' item' + (nc.length === 1 ? '' : 's') + ' with stock on the books ' + (nc.length === 1 ? 'has' : 'have') + ' not been counted. ' }),
                    full ? 'The full count resets each to 0 unless someone counts it first.' : 'A spot count leaves them as they are; a full year-end count would reset each to 0.',
                    nu.at ? ' Listed ' + fmtWhen(nu.at) + '.' : ''
                ])]));
                nc.slice(0, 1000).forEach(function (it) { list.appendChild(notCountedRow(it, full)); });
                if (nc.length > 1000) { list.appendChild(el('div', { class: 'ic-meta', text: '... and ' + (nc.length - 1000) + ' more. The Not counted yet button below exports every one.' })); }
            } else if (!nc && nu.loading) {
                ncNote = el('div', { class: 'ic-progress', text: 'Listing the items nobody has counted yet…' });
            }
            if (nu.error) { ncNote = el('div', { class: 'ic-warn', text: 'Could not list the items nobody has counted: ' + nu.error + ' Press Reload to try again.' }); }
        }
        main.appendChild(el('div', { class: 'ic-table is-sheet' }, [
            el('div', { class: 'ic-thead' }, [
                el('div', { text: 'Item' }), el('div', { class: 'ic-th-num', text: 'On hand' }), el('div', { class: 'ic-th-num', text: 'Avail' }),
                el('div', { class: 'ic-th-num', text: 'Committed' }), el('div', { class: 'ic-th-num', text: 'On order' }), el('div', { text: 'Counted' }),
                el('div', { class: 'ic-th-num', text: 'Adjust' }), el('div', {})
            ]),
            list
        ]));
        if (ncNote) { main.appendChild(ncNote); }
        if (!shown && !ncNote) { main.appendChild(el('div', { class: 'ic-empty', text: 'Nothing needs review.' })); }

        var form = el('div', { class: 'ic-form' });
        form.appendChild(el('div', {}, [
            el('label', { for: 'icMemo', text: 'Memo (goes on the Inventory Adjustment)' }),
            el('input', { id: 'icMemo', type: 'text', maxlength: '200', placeholder: 'e.g. Q3 cycle count', value: state.memo,
                oninput: function (ev) { state.memo = ev.target.value; saveSheet(); } })
        ]));
        if (!BOOT.accountLocked) {
            var sel = el('select', { id: 'icAccount', onchange: function (ev) { state.account = ev.target.value; savePrefs(); } });
            sel.appendChild(el('option', { value: '', text: '— pick the adjustment account —' }));
            (BOOT.accounts || []).forEach(function (a) {
                var o = el('option', { value: a.id, text: a.label });
                if (a.id === state.account) { o.selected = true; }
                sel.appendChild(o);
            });
            form.appendChild(el('div', {}, [el('label', { for: 'icAccount', text: 'Adjustment account' }), sel]));
        }
        form.appendChild(exportBar('sheet', sharedExportLines));
        if (state.submitting) {
            form.appendChild(el('div', { class: 'ic-progress', text: state.progress || 'Submitting…' }));
        } else if (state.confirm) {
            var live = t.items - t.blocked;
            var nothing = t.changed === 0;
            var pre = s.precheck;
            form.appendChild(el('div', { class: 'ic-confirm' }, [
                el('p', {}, [el('b', { text: nothing
                    ? 'Nothing to adjust — every counted item already matches.'
                    : 'Create an Inventory Adjustment for ' + t.changed + ' item' + (t.changed === 1 ? '' : 's') + (state.loc ? ' at ' + locName(state.loc) : '') + '?' })]),
                el('p', { text: nothing
                    ? 'All ' + live + ' item' + (live === 1 ? '' : 's') + ' equal the on-hand NetSuite already holds, so submitting records the count, clears everyone\'s sheets, and creates no Inventory Adjustment.'
                    : 'Those ' + t.changed + ' item' + (t.changed === 1 ? '' : 's') + ' move to the merged count (+' + fmt(t.pos) + ' / −' + fmt(t.neg) + ' units). The other ' + (live - t.changed) + ' already match and are left off. Every counter\'s lines are then cleared from their sheets.' }),
                t.review ? el('p', { text: t.review + ' item' + (t.review === 1 ? ' is' : 's are') + ' flagged for review (two counters, or on hand changed). Where two people counted one item, the counts are ' + (dupeMode() === 'latest' ? 'resolved by keeping the latest' : 'added together') + ' unless one is unticked or a total set by hand.' }) : null,
                t.blocked ? el('p', { text: t.blocked + ' item' + (t.blocked === 1 ? ' is' : 's are') + ' skipped and stay on the sheet.' }) : null,
                notFinishedNote(s),
                full ? uncountedPanel(s) : null,
                pre === null ? el('p', { class: 'ic-meta', text: 'Checking today\'s adjustments…' }) : (pre && pre.length ? el('div', { class: 'ic-commit-warn' }, [
                    el('b', { text: pre.length + ' item' + (pre.length === 1 ? ' was' : 's were') + ' already adjusted by a count today: ' }),
                    pre.slice(0, 8).map(function (a) { var m = s.byItem[a.item]; return (m ? m.name : 'item ' + a.item) + ' (' + signed(a.qty) + (a.tranid ? ', #' + a.tranid : '') + ')'; }).join('; ') + (pre.length > 8 ? '; …' : ''),
                    ' Submitting adjusts them again against the current on-hand.'
                ]) : null),
                el('div', { class: 'ic-actions' }, [
                    el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Cancel', onclick: function () { state.confirm = false; render(); } }),
                    el('button', { class: 'ic-btn is-ok', type: 'button', disabled: full && !fullReady(s),
                        text: full ? 'Yes, post the full count' : (nothing ? 'Yes, record the count' : 'Yes, submit count'), onclick: submitShared })
                ])
            ]));
        } else {
            var left = remainingPanel(s);
            if (left) { form.appendChild(left); }
            form.appendChild(el('div', { class: 'ic-actions' }, [
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Not counted yet…', onclick: function () {
                    s.remaining = null; render();
                    apiPost('uncounted', { loc: state.loc || '' }).then(function (r) {
                        if (state.session !== s) { return; }
                        s.remaining = (r && r.ok) ? r : { error: (r && r.error) || 'Could not reach NetSuite.' };
                        if (state.view === 'sheet' && !state.confirm) { render(); }
                    });
                } }),
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Refresh on-hand', onclick: function () { s.fresh = {}; s.freshDone = false; s.freshLoading = false; render(); } }),
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Discard all counts…', onclick: discardAll }),
                el('button', { class: 'ic-btn', type: 'button', text: full ? 'Submit full year-end count…' : 'Submit count…', onclick: function () {
                    state.submitError = '';
                    if (BOOT.multiLoc && !state.loc) { state.submitError = 'Pick a location at the top first.'; render(); return; }
                    if (!BOOT.accountLocked && !state.account) { state.submitError = 'Pick the adjustment account first.'; render(); return; }
                    if (!s.freshDone) { state.submitError = 'Still loading on-hand — one moment.'; render(); return; }
                    if (t.items - t.blocked <= 0) { state.submitError = 'No countable items on the shared sheet.'; render(); return; }
                    state.confirm = true; s.precheck = null;
                    // Listed fresh every time the confirm opens: what was not
                    // counted a minute ago may have been counted since.
                    s.uncounted = null; s.reviewed = false; s.showUncounted = false;
                    if (full) {
                        apiPost('uncounted', { loc: state.loc || '' }).then(function (r) {
                            if (state.session !== s) { return; }
                            s.uncounted = (r && r.ok) ? r : { error: (r && r.error) || 'Could not list the items that were not counted.' };
                            if (state.confirm) { render(); }
                        });
                    }
                    render();
                    apiPost('precheck', { loc: state.loc || '', items: s.items.map(function (m) { return m.id; }) }).then(function (r) {
                        if (state.session !== s) { return; }
                        s.precheck = (r && r.ok && r.adjusted) || [];
                        if (state.confirm) { render(); }
                    });
                } })
            ]));
        }
        main.appendChild(form);
    }

    // Spot count or full year-end count. Switching closes an open confirm:
    // what it was about to post has just changed.
    function setCountMode(v) { state.countMode = v === 'full' ? 'full' : 'spot'; state.confirm = false; state.submitError = ''; render(); }
    // The full count may post only once its list has loaded whole and the
    // administrator has said they looked at it.
    function fullReady(s) {
        var u = s.uncounted;
        return !!(u && u.ok && !u.truncated && s.reviewed);
    }
    function uncountedCsv(u, note, filename) {
        function q(v) { var t = String(v == null ? '' : v); return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; }
        var rows = [['Item', 'Description', 'Pref. vendor', 'On hand', 'Committed to open orders', 'Avg cost', 'Value', 'Note'].join(',')];
        u.items.forEach(function (it) { rows.push([q(it.name), q(it.display), q(it.vendor), it.onhand, it.committed || '', it.cost || '', it.cost ? Math.round(it.onhand * it.cost * 100) / 100 : '', note || 'Reset to 0'].join(',')); });
        u.blocked.forEach(function (it) { rows.push([q(it.name), q(it.display), q(it.vendor), it.onhand, it.committed || '', it.cost || '', '', q('Needs inventory detail (' + it.blocked + '): adjust in NetSuite')].join(',')); });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([rows.join('\r\n')], { type: 'text/csv' }));
        a.download = filename || 'not-counted-reset-to-0.csv';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    }
    // What a device last said about itself, and whether that is a problem.
    function deviceState(d) {
        var quiet = (Number(d.age) || 0) > 180000;      // three missed heartbeats
        var mins = Math.round((Number(d.age) || 0) / 60000);
        var bits = [];
        bits.push(d.done ? 'Finished ' + fmtWhen(d.doneAt) : 'Counting');
        bits.push((d.lines || 0) + ' line' + (d.lines === 1 ? '' : 's'));
        if (d.pending) { bits.push(d.pending + ' NOT SAVED'); }
        if (quiet) { bits.push('not heard from for ' + (mins >= 120 ? Math.round(mins / 60) + ' hours' : mins + ' min')); }
        return { text: bits.join(' · '), bad: !!d.pending || !!d.note, quiet: quiet, why: d.note || '' };
    }
    function who(d) { return (d.name || 'Someone') + (d.label ? ' · ' + d.label : ''); }
    // The status board: every device heard from today, not only the ones
    // that managed to save something.
    function devicesPanel(s) {
        var list = s.devices || [];
        if (!list.length) { return null; }
        var done = list.filter(function (d) { return d.done; }).length;
        var trouble = list.filter(function (d) { return deviceState(d).bad; }).length;
        return el('div', { class: 'ic-dupes', id: 'icDevices' }, [
            el('div', { class: 'ic-dupes-text' }, [
                el('b', { text: done + ' of ' + list.length + ' device' + (list.length === 1 ? '' : 's') + ' finished' + (trouble ? ' · ' + trouble + ' with counts that have not saved' : '') + '. ' }),
                el('div', {}, list.map(function (d) {
                    var st = deviceState(d);
                    return el('div', { class: st.bad ? 'ic-flag' : 'ic-meta', title: st.why }, [
                        el('b', { text: who(d) + ': ' }), st.text + (st.why ? ' — ' + st.why : '') + (d.version && BOOT.version && d.version !== BOOT.version ? ' · old page (v' + d.version + '), ask them to reload' : '')
                    ]);
                }))
            ])
        ]);
    }
    // Said in the confirm: who the count may still be waiting on.
    function notFinishedNote(s) {
        var waiting = (s.devices || []).filter(function (d) { return d.device !== state.device && (!d.done || d.pending); });
        if (!waiting.length) { return null; }
        return el('div', { class: 'ic-commit-warn' }, [
            el('b', { text: waiting.length + ' device' + (waiting.length === 1 ? ' has' : 's have') + ' not finished: ' }),
            waiting.slice(0, 8).map(function (d) { return who(d) + ' (' + (d.pending ? d.pending + ' not saved' : 'not marked finished') + ')'; }).join('; ') + (waiting.length > 8 ? '; …' : '') + '. ',
            'Counts that have not saved are not on this sheet' + (state.countMode === 'full' ? ', and in a full count their items would be reset to 0.' : '.')
        ]);
    }
    // Progress, for the administrator, at any point in the count: which
    // items with stock on the books nobody has counted yet, and whose they
    // are. It is the same list a full count resets, asked for early enough
    // to send someone to the shelf instead.
    function remainingPanel(s) {
        var u = s.remaining;
        if (u === undefined) { return null; }
        var close = el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Close', onclick: function () { delete s.remaining; render(); } });
        if (u === null) { return el('div', { class: 'ic-commit-warn' }, [el('p', { class: 'ic-meta', text: 'Listing the items nobody has counted yet…' })]); }
        if (u.error || u.truncated) { return el('div', { class: 'ic-commit-warn' }, [el('p', { text: 'Could not list what is left: ' + (u.error || 'too many items to list whole.') }), close]); }
        var n = u.items.length + u.blocked.length, byVendor = {}, names = [];
        u.items.concat(u.blocked).forEach(function (it) { var v = it.vendor || 'No preferred vendor'; if (!byVendor[v]) { byVendor[v] = 0; names.push(v); } byVendor[v]++; });
        names.sort(function (a, b) { return byVendor[b] - byVendor[a]; });
        return el('div', { class: 'ic-commit-warn' }, [
            el('p', {}, [
                el('b', { text: n ? n + ' of ' + u.inStock + ' items with stock on the books have not been counted yet. ' : 'Every item with stock on the books has been counted. ' }),
                n ? 'Most are from: ' + names.slice(0, 8).map(function (v) { return v + ' (' + byVendor[v] + ')'; }).join(', ') + (names.length > 8 ? ', …' : '') + '.' : ''
            ]),
            u.kept ? el('p', { class: 'ic-meta', text: u.kept + ' more were counted and posted in the last ' + u.keptDays + ' days and are not listed.' }) : null,
            el('div', { class: 'ic-actions' }, [
                n ? el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Export the list (CSV)', onclick: function () { uncountedCsv(u, 'Not counted yet', 'not-counted-yet.csv'); } }) : null,
                close
            ])
        ]);
    }
    // The part of the confirm that only a full count has: what will be reset.
    function uncountedPanel(s) {
        var u = s.uncounted;
        if (!u) { return el('p', { class: 'ic-meta', text: 'Listing the items nobody counted…' }); }
        if (u.error) { return el('div', { class: 'ic-error', text: 'The full count cannot post: ' + u.error }); }
        if (u.truncated) { return el('div', { class: 'ic-error', text: 'The full count cannot post: there are too many items or count lines here to list every uncounted item, and a partial reset would be worse than none.' }); }
        var n = u.items.length, units = 0, value = 0, costed = false, onOrders = 0;
        u.items.forEach(function (it) { units += Math.abs(it.onhand); if (it.cost) { costed = true; value += it.onhand * it.cost; } if (it.committed > 0) { onOrders++; } });
        var cb = el('input', { type: 'checkbox', id: 'icReviewed' });
        cb.checked = !!s.reviewed;
        cb.addEventListener('change', function () { s.reviewed = cb.checked; render(); });
        var list = null;
        if (s.showUncounted) {
            list = el('div', { class: 'ic-uncounted' }, u.items.slice(0, 500).map(function (it) {
                return el('div', { class: 'ic-meta', text: it.name + (it.display ? ' — ' + it.display : '') + ' · on hand ' + fmt(it.onhand) + ' → 0' + (it.committed > 0 ? ' · ' + fmt(it.committed) + ' COMMITTED TO OPEN ORDERS' : '') });
            }).concat(n > 500 ? [el('div', { class: 'ic-meta', text: '… and ' + (n - 500) + ' more. Export has every one.' })] : []));
            list.style.maxHeight = '280px'; list.style.overflow = 'auto'; list.style.margin = '6px 0';
        }
        return el('div', { class: 'ic-commit-warn' }, [
            el('p', {}, [
                el('b', { text: n ? n + ' item' + (n === 1 ? '' : 's') + ' with stock on the books ' + (n === 1 ? 'was' : 'were') + ' NOT counted and will be reset to 0: ' : 'Every item with stock on the books was counted. Nothing will be reset. ' }),
                n ? fmt(units) + ' unit' + (units === 1 ? '' : 's') + (costed ? ', ' + money(Math.abs(value)) + ' at average cost' : '') + '. If a shelf, a back room or an outside location was skipped, its stock is in this list -- cancel and count it first.' : ''
            ]),
            n ? el('div', { class: 'ic-actions' }, [
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: s.showUncounted ? 'Hide the list' : 'View the ' + n, onclick: function () { s.showUncounted = !s.showUncounted; render(); } }),
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Export (CSV)', onclick: function () { uncountedCsv(u); } })
            ]) : null,
            list,
            onOrders ? el('p', {}, [el('b', { text: onOrders + ' of these ' + (onOrders === 1 ? 'has' : 'have') + ' units committed to open sales orders that nobody ticked. ' }),
                'Those units are usually staged, at the decorator or waiting for pickup. Check the Open orders tab before writing them off; the export marks which items.']) : null,
            u.blocked.length ? el('p', { text: u.blocked.length + ' uncounted item' + (u.blocked.length === 1 ? ' needs' : 's need') + ' inventory detail (serial, lot or bin) and cannot be reset here -- adjust ' + (u.blocked.length === 1 ? 'it' : 'them') + ' the normal way: ' + u.blocked.slice(0, 6).map(function (it) { return it.name; }).join(', ') + (u.blocked.length > 6 ? ', …' : '') + '.' }) : null,
            (u.inactive && u.inactive.length) ? el('p', {}, [
                el('b', { text: u.inactive.length + ' inactive item' + (u.inactive.length === 1 ? ' still holds' : 's still hold') + ' stock and ' + (u.inactive.length === 1 ? 'is' : 'are') + ' not part of this count: ' }),
                u.inactive.slice(0, 12).map(function (it) { return it.name + ' (' + fmt(it.onhand) + ')'; }).join(', ') + (u.inactive.length > 12 ? ', …' : '') + '. Inactive items cannot be counted here and are not reset. Reactivate and count them, or adjust them in NetSuite, or they carry this stock into the new year.'
            ]) : null,
            (u.kept && u.keptNames && u.keptNames.length) ? el('p', { text: 'Left as posted: ' + u.keptNames.join(', ') + (u.kept > u.keptNames.length ? ', …' : '') + '. If any of these was a practice count, count it again now so it is part of this count.' }) : null,
            u.kept ? el('p', { text: u.kept + ' item' + (u.kept === 1 ? ' has' : 's have') + ' no open count but ' + (u.kept === 1 ? 'was' : 'were') + ' counted and posted in the last ' + u.keptDays + ' days, so ' + (u.kept === 1 ? 'it is' : 'they are') + ' left as posted.' }) : null,
            el('p', { class: 'ic-meta', text: 'Inactive items are never reset.' }),
            el('label', { class: 'ic-sub', for: 'icReviewed' }, [cb, el('span', {}, [el('b', { text: n ? 'I have reviewed the list: these ' + n + ' item' + (n === 1 ? ' is' : 's are') + ' not in the building.' : 'Post this as the full year-end count.' })])])
        ]);
    }

    function submitShared() {
        var s = state.session, lines = [];
        var full = state.countMode === 'full';
        if (full && !fullReady(s)) { return; }
        s.items.forEach(function (m) {
            var g = mergedFor(m);
            if (!g.usable) { return; }
            lines.push({ item: m.id, count: g.total, orders: g.orders, by: g.names.join(', '), ids: g.ids, seen: g.seen });
        });
        // After the counted items, so a count that fails part-way has posted
        // what was found before anything is written off.
        if (full) { s.uncounted.items.forEach(function (it) { if (!s.byItem[it.id]) { lines.push({ item: it.id, count: 0, reset: true }); } }); }
        var size = BOOT.sharedBatch || 100, batches = [];
        for (var i = 0; i < lines.length; i += size) { batches.push(lines.slice(i, i + size)); }
        var total = lines.length, sent = 0, into = '';
        var nameOf = {};
        s.items.forEach(function (m) { nameOf[m.id] = m.name; });
        if (full) { s.uncounted.items.forEach(function (it) { if (!nameOf[it.id]) { nameOf[it.id] = it.name; } }); }
        var done = { adjustments: [], applied: 0, skipped: 0, blocked: [], unmarked: [], location: state.loc ? locName(state.loc) : '', shared: true, full: full, reset: 0 };
        state.confirm = false; state.submitting = true; state.submitError = '';
        var n = 0;
        function retryMark(unmarked, adj, cb) {
            if (!unmarked || !unmarked.length) { cb(); return; }
            apiPost('mark', { ids: unmarked, adjustment: adj ? adj.id : '' }).then(function (r) {
                var left = (r && r.ok) ? (r.unmarked || []) : unmarked;
                if (left.length && left.length < unmarked.length) { retryMark(left, adj, cb); return; }
                done.unmarked = done.unmarked.concat(left);
                cb();
            });
        }
        function finish() {
            state.submitting = false; state.progress = '';
            lsDel(sessionPrefsKey(s.loc));
            state.session = null;    // whatever is left -- blocked, or arrived meanwhile -- reloads on the next visit
            state.countMode = 'spot'; // the next submit is a spot count unless a full one is chosen again
            state.done = done; state.view = 'done';
            render();
            reconcile();             // this device's own posted lines leave its local sheet
        }
        // Stop: nothing more is sent. What posted stays posted; the rest is
        // still open on the shared sheet.
        function fail(res) {
            state.submitting = false; state.progress = '';
            state.submitError = ((res && res.error) || 'Submit failed.') + (sent > 0 && !(res && res.stale) ? ' (' + sent + ' of ' + total + ' items were already sent and posted; what is left is still on the shared sheet. Submitting again is safe.)' : '');
            if (done.adjustments.length) { state.done = done; }
            // A stale item was decided on old numbers: forget that decision, keep the others.
            (res && res.stale || []).forEach(function (st) {
                delete s.overrides[st.item]; delete s.overrideSig[st.item];
                var m = s.byItem[st.item];
                if (m) { m.subs.forEach(function (l) { delete s.excluded[l.id]; }); }
            });
            loadSession();
            render();
        }
        function ok(res, batch) {
            sent += batch.length;
            if (res.adjustment) {
                into = res.adjustment.id;
                if (!done.adjustments.some(function (a) { return a.id === res.adjustment.id; })) { done.adjustments.push(res.adjustment); }
            }
            done.applied += (res.applied || []).length;
            done.reset += (res.applied || []).filter(function (l) { return l.reset; }).length;
            done.skipped += (res.skipped || []).length;
            (res.blocked || []).forEach(function (b) { done.blocked.push({ name: b.name || nameOf[b.item] || ('item ' + b.item), reason: b.reason || '' }); });
            retryMark(res.unmarked, res.adjustment, next);
        }
        // A batch NetSuite would not take. Three things it can be, cheapest
        // first. (1) Something no retry fixes -- stale counts, the session,
        // the role: stop. (2) The adjustment has grown too slow to open and
        // save again (it is loaded whole for every batch added to it): send
        // the same batch once more as a NEW adjustment and carry on into
        // that one. (3) One line NetSuite refuses, which fails all hundred
        // with it and would otherwise fail them on every retry: halve the
        // batch until the line stands alone, set it aside with NetSuite's
        // reason, and post the rest. Retrying is safe at every step because
        // a line is a count, not a change -- an item that did post is found
        // already matching and left off.
        function refused(res, batch, target, retried) {
            var err = String((res && res.error) || '');
            var noAnswer = !res || res.offline || /non-json response/i.test(err);
            var hard = (res && res.stale) || /no signed-in user|your role cannot|pick a location|pick an adjustment account|shared count is|too many recently posted/i.test(err);
            if (hard) { fail(res); return; }
            // retried holds the adjustment the first try was going into.
            if (target && !retried && !batch.halved) { into = ''; attempt(batch, '', target); return; }
            if (noAnswer) { fail(res); return; }
            // A new adjustment was refused too, so size was not the trouble:
            // go back to the one the count was going into.
            if (retried) { into = retried; }
            if (batch.length > 1) {
                var half = Math.ceil(batch.length / 2), a = batch.slice(0, half), b = batch.slice(half);
                a.halved = true; b.halved = true;
                batches.unshift(b); batches.unshift(a);
                next();
                return;
            }
            sent += 1;
            done.blocked.push({ name: nameOf[batch[0].item] || ('item ' + batch[0].item), reason: (batch[0].reset ? 'Not reset: ' : '') + (err || 'NetSuite refused this line.') });
            next();
        }
        function attempt(batch, target, retried) {
            apiPost('submit', { loc: state.loc || '', account: state.account || '', memo: state.memo || '', lines: batch, adjustment: target }).then(function (res) {
                if (res && res.ok) { ok(res, batch); } else { refused(res, batch, target, retried); }
            });
        }
        function next() {
            if (!batches.length) { finish(); return; }
            var batch = batches.shift();
            state.progress = total > size ? 'Submitting… ' + sent + ' of ' + total + ' items sent. Keep this tab open.' : 'Creating the Inventory Adjustment…';
            render();
            // Every batch adds its lines to the adjustment the count is
            // already going into: a count is one count, however many
            // requests it takes to send it.
            attempt(batch, into, false);
        }
        next();
    }

    // Everyone's open lines at this location, gone. The counters' devices notice
    // within a minute and empty their sheets too.
    function discardAll() {
        var s = state.session || { lines: [] };
        var who = {};
        s.lines.forEach(function (l) { who[l.counterName || '?'] = true; });
        var n = s.lines.length, w = Object.keys(who).length;
        if (!window.confirm('Discard all ' + n + ' count line' + (n === 1 ? '' : 's') + ' from ' + w + ' counter' + (w === 1 ? '' : 's') + (state.loc ? ' at ' + locName(state.loc) : '') + '? Their sheets empty out too. Nothing is posted to NetSuite.')) { return; }
        state.submitting = true; state.progress = 'Discarding…'; state.submitError = ''; render();
        function step() {
            apiPost('discard', { loc: state.loc || '', scope: 'all' }).then(function (r) {
                if (!r || !r.ok) { state.submitting = false; state.progress = ''; state.submitError = (r && r.error) || 'Discard failed.'; state.session = null; render(); return; }
                lsDel(sessionPrefsKey(state.loc));
                if (r.remaining > 0 && r.deleted > 0) { step(); return; }
                state.submitting = false; state.progress = ''; state.session = null;
                state.order.slice().forEach(removeLocal);
                sync.dirty = {}; sync.removed = {};
                render();
            });
        }
        step();
    }

    function paintTotals() {
        var t = totals();
        var e;
        if ((e = document.getElementById('icTotLines'))) { e.textContent = String(t.lines); }
        if ((e = document.getElementById('icTotPos'))) { e.textContent = '+' + fmt(t.pos); }
        if ((e = document.getElementById('icTotNeg'))) { e.textContent = '−' + fmt(t.neg); }
    }

    function renderSheetView(main) {
        var t = totals();
        if (!SHARED && BOOT.canSubmit && BOOT.shared && !BOOT.shared.off) { main.appendChild(setupNotice()); }
        if (SHARED) { main.appendChild(deviceLabelField()); main.appendChild(finishedControl()); }
        main.appendChild(el('div', { class: 'ic-sum' }, [
            el('div', {}, [el('b', { id: 'icTotLines', text: String(t.lines) }), 'lines']),
            el('div', {}, [el('b', { id: 'icTotPos', text: '+' + fmt(t.pos) }), 'units up', costNote(t.costed, t.posCost, 'icTotPosCost')]),
            el('div', {}, [el('b', { id: 'icTotNeg', text: '−' + fmt(t.neg) }), 'units down', costNote(t.costed, t.negCost, 'icTotNegCost')]),
            el('div', {}, [el('b', { text: state.loc ? locName(state.loc) : (BOOT.multiLoc ? 'No location' : 'All locations') }), 'location'])
        ]));
        if (!state.order.length) {
            main.appendChild(el('div', { class: 'ic-empty', text: 'The sheet is empty. Search for items and add counts.' }));
            main.appendChild(el('div', { class: 'ic-actions' }, [
                el('button', { class: 'ic-btn', type: 'button', text: 'Go to search', onclick: function () { state.view = 'search'; render(); } })
            ]));
            return;
        }
        var list = el('div', { class: 'ic-list' });
        // Newest first: the line you just added is the one you want to see.
        state.order.slice().reverse().forEach(function (id) {
            var line = state.sheet[id];
            if (line) { list.appendChild(sheetRow(line)); }
        });
        main.appendChild(el('div', { class: 'ic-table is-sheet' }, [
            el('div', { class: 'ic-thead' }, [
                el('div', { text: 'Item' }),
                el('div', { class: 'ic-th-num', text: 'On hand' }),
                el('div', { class: 'ic-th-num', text: 'Avail' }),
                el('div', { class: 'ic-th-num', text: 'Committed' }),
                el('div', { class: 'ic-th-num', text: 'On order' }),
                el('div', { text: 'Counted' }),
                el('div', { class: 'ic-th-num', text: 'Adjust' }),
                el('div', {})
            ]),
            list
        ]));

        var form = el('div', { class: 'ic-form' });
        form.appendChild(el('div', {}, [
            el('label', { for: 'icMemo', text: 'Memo (goes on the Inventory Adjustment)' }),
            el('input', { id: 'icMemo', type: 'text', maxlength: '200', placeholder: 'e.g. Q3 cycle count - aisle 4', value: state.memo,
                oninput: function (ev) { state.memo = ev.target.value; saveSheet(); } })
        ]));
        if (!BOOT.accountLocked) {
            var sel = el('select', { id: 'icAccount', onchange: function (ev) { state.account = ev.target.value; savePrefs(); } });
            sel.appendChild(el('option', { value: '', text: '— pick the adjustment account —' }));
            (BOOT.accounts || []).forEach(function (a) {
                var o = el('option', { value: a.id, text: a.label });
                if (a.id === state.account) { o.selected = true; }
                sel.appendChild(o);
            });
            form.appendChild(el('div', {}, [el('label', { for: 'icAccount', text: 'Adjustment account' }), sel]));
        }
        form.appendChild(exportBar('sheet'));
        if (state.submitError) { form.appendChild(el('div', { class: 'ic-error', text: state.submitError })); }
        if (state.submitting) {
            form.appendChild(el('div', { class: 'ic-progress', text: state.progress || 'Submitting…' }));
        } else if (state.confirm) {
            var live = t.lines - t.blocked;
            // Every line matching on-hand is the good case, not a no-op to
            // apologise for: say so plainly instead of asking them to confirm
            // an adjustment that will not exist.
            var nothingToAdjust = t.changed === 0;
            form.appendChild(el('div', { class: 'ic-confirm' }, [
                el('p', {}, [el('b', { text: nothingToAdjust
                    ? 'Nothing to adjust — every counted line already matches.'
                    : 'Create an Inventory Adjustment for ' + t.changed + ' line' + (t.changed === 1 ? '' : 's') + (state.loc ? ' at ' + locName(state.loc) : '') + '?' })]),
                el('p', { text: nothingToAdjust
                    ? 'All ' + live + ' line' + (live === 1 ? '' : 's') + ' on this sheet equal the on-hand NetSuite already holds, so submitting records the count and creates no Inventory Adjustment. Nothing about your inventory changes.'
                    : 'Those ' + t.changed + ' item' + (t.changed === 1 ? '' : 's') + ' move to the count you entered (' + '+' + fmt(t.pos) + ' / −' + fmt(t.neg) + ' units). The other ' + (live - t.changed) + ' already match and are left off the adjustment entirely.' }
                    ),
                (t.blocked || t.below) ? el('p', { text: (t.blocked ? t.blocked + ' flagged line' + (t.blocked === 1 ? ' is' : 's are') + ' skipped. ' : '') + (t.below ? t.below + ' line' + (t.below === 1 ? ' is' : 's are') + ' below the quantity committed to open sales orders — check the Open orders tab before posting.' : '') }) : null,
                el('div', { class: 'ic-actions' }, [
                    el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Cancel', onclick: function () { state.confirm = false; render(); } }),
                    el('button', { class: 'ic-btn is-ok', type: 'button', text: nothingToAdjust ? 'Yes, record the count' : 'Yes, submit count', onclick: submitSheet })
                ])
            ]));
        } else if (!BOOT.canSubmit) {
            form.appendChild(el('div', { class: 'ic-warn', text: SHARED
                ? 'Your counts save to NetSuite as you go (see the status at the top). The administrator reviews everyone\'s lines together and posts the adjustment; these leave your sheet once that happens.'
                : 'Your role cannot post inventory adjustments. Export the sheet above and hand it to an administrator, who can key or import the counts.' }));
            if (SHARED) {
                form.appendChild(el('div', { class: 'ic-actions' }, [
                    el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Clear my lines on this device…', onclick: function () {
                        if (window.confirm('Remove all ' + state.order.length + ' lines you counted on this device? They are removed from the shared count too. Nothing is posted to NetSuite.')) {
                            state.order.slice().forEach(removeLine); state.memo = ''; saveSheet(); render();
                        }
                    } })
                ]));
            }
        } else {
            form.appendChild(el('div', { class: 'ic-actions' }, [
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Refresh on-hand', onclick: refreshOnHand }),
                el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Clear sheet', onclick: function () {
                    if (window.confirm('Remove all ' + state.order.length + ' lines from the sheet? Nothing is posted to NetSuite.')) {
                        state.order.slice().forEach(removeLine); state.memo = ''; saveSheet(); render();
                    }
                } }),
                el('button', { class: 'ic-btn', type: 'button', text: 'Submit count…', onclick: function () {
                    state.submitError = '';
                    if (BOOT.multiLoc && !state.loc) { state.submitError = 'Pick a location at the top first.'; render(); return; }
                    if (!BOOT.accountLocked && !state.account) { state.submitError = 'Pick the adjustment account first.'; render(); return; }
                    if (t.lines - t.blocked <= 0) { state.submitError = 'No countable lines on the sheet.'; render(); return; }
                    state.confirm = true; render();
                } })
            ]));
        }
        main.appendChild(form);
    }

    function refreshOnHand() {
        var ids = state.order.slice();
        if (!ids.length) { return; }
        state.submitting = true; state.progress = 'Refreshing on-hand…'; state.submitError = '';
        render();
        apiPost('onhand', { ids: ids, loc: state.loc || '' }).then(function (res) {
            state.submitting = false; state.progress = '';
            if (!res || !res.ok) { state.submitError = (res && res.error) || 'Refresh failed.'; render(); return; }
            ids.forEach(function (id) {
                var line = state.sheet[id], fresh = res.items && res.items[id];
                if (!line) { return; }
                if (fresh) { line.onhand = fresh.onhand; line.available = fresh.available; line.committed = fresh.committed; line.onorder = fresh.onorder; line.blocked = fresh.blocked || ''; line.error = ''; }
                else { line.error = 'Not found at this location any more.'; }
            });
            saveSheet(); render();
        });
    }

    // Submit in batches of BOOT.maxLines, one adjustment each, in order. Lines
    // that posted (or already matched) leave the sheet; blocked ones stay on it
    // with the reason so nothing silently disappears.
    function submitSheet() {
        var ids = state.order.filter(function (id) { return state.sheet[id] && !state.sheet[id].blocked; });
        var batches = [];
        for (var i = 0; i < ids.length; i += (BOOT.maxLines || 200)) { batches.push(ids.slice(i, i + (BOOT.maxLines || 200))); }
        var done = { adjustments: [], applied: 0, skipped: 0, blocked: [], location: state.loc ? locName(state.loc) : '' };
        state.confirm = false; state.submitting = true; state.submitError = '';
        var n = 0;
        function next() {
            if (n >= batches.length) {
                state.submitting = false; state.progress = '';
                state.done = done; state.view = 'done';
                render();
                return;
            }
            var batch = batches[n++];
            state.progress = batches.length > 1 ? 'Submitting batch ' + n + ' of ' + batches.length + '…' : 'Creating the Inventory Adjustment…';
            render();
            apiPost('submit', {
                loc: state.loc || '', account: state.account || '', memo: state.memo || '',
                lines: batch.map(function (id) {
                    var l = state.sheet[id];
                    return { item: id, count: l.count, orders: l.orders || [], by: l.by || '' };
                })
            }).then(function (res) {
                if (!res || !res.ok) {
                    state.submitting = false; state.progress = '';
                    state.submitError = ((res && res.error) || 'Submit failed.') + (n > 1 ? ' (Earlier batches posted; the remaining lines are still on the sheet.)' : '');
                    if (done.adjustments.length) { state.done = done; }
                    render();
                    return;
                }
                if (res.adjustment && !done.adjustments.some(function (a) { return a.id === res.adjustment.id; })) { done.adjustments.push(res.adjustment); }
                done.applied += (res.applied || []).length;
                done.skipped += (res.skipped || []).length;
                (res.applied || []).concat(res.skipped || []).forEach(function (l) { removeLine(String(l.item)); });
                (res.blocked || []).forEach(function (b) {
                    var line = state.sheet[String(b.item)];
                    if (line) { line.error = b.reason || 'Blocked.'; }
                    done.blocked.push({ name: b.name || (line && line.name) || ('item ' + b.item), reason: b.reason || '' });
                });
                saveSheet();
                next();
            });
        }
        next();
    }

    // Downloads go through a hidden form POST to the same Suitelet (action=export)
    // in a new tab, so the browser handles the file and the page keeps its state.
    var NO_REP = 'No sales rep';
    function repRank(name) { return name === NO_REP ? 1 : 0; }
    function dateKey(v) {
        var m = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/.exec(String(v || '').trim());
        if (!m) { return 0; }
        var y = parseInt(m[3], 10);
        if (y < 100) { y += 2000; }
        return y * 10000 + parseInt(m[1], 10) * 100 + parseInt(m[2], 10);
    }

    function exportBar(what, linesFn) {
        function go(format) {
            var fields = { action: 'export', what: what, format: format, loc: state.loc || '', instock: state.instock ? 'T' : 'F', q: state.q || '' };
            if (what === 'orders') {
                var ticked = [];
                state.order.forEach(function (id) {
                    var l = state.sheet[id];
                    (l && l.orders || []).forEach(function (o) { ticked.push(o.ref + '|' + id); });
                });
                Object.keys(others.map).forEach(function (k) { var p = k.split('|'); ticked.push(p[1] + '|' + p[0]); });
                fields.payload = JSON.stringify({ ticked: ticked });
            } else if (what === 'sheet') {
                fields.payload = JSON.stringify({
                    memo: state.memo || '',
                    scope: (state.session && state.session.filter === 'review') ? 'review' : 'all',
                    lines: linesFn ? linesFn() : state.order.map(function (id) { return state.sheet[id]; }).filter(Boolean).map(function (l) {
                        return { name: l.name, display: l.display || l.desc || '', vendor: l.vendor || '', parent: l.parent || '', cost: l.cost,
                            onhand: l.onhand, count: l.count, orders: l.orders || [], by: l.by || '', when: fmtWhen(l.at) };
                    })
                });
            }
            var form = el('form', { method: 'post', action: API, target: '_blank', style: 'display:none' });
            Object.keys(fields).forEach(function (k) {
                form.appendChild(el('input', { type: 'hidden', name: k, value: fields[k] }));
            });
            document.body.appendChild(form);
            form.submit();
            setTimeout(function () { if (form.parentNode) { form.parentNode.removeChild(form); } }, 1000);
        }
        var label = what === 'orders' ? 'Export open orders:' : what === 'sheet' ? 'Export sheet:' : 'Export this list:';
        return el('div', { class: 'ic-export', 'data-export': what }, [
            el('span', { text: label }),
            el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'CSV', onclick: function () { go('csv'); } }),
            BOOT.excel === false ? null : el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Excel', onclick: function () { go('xlsx'); } }),
            el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'PDF', onclick: function () { go('pdf'); } })
        ]);
    }

    // Open orders tab: every unshipped sales-order line (and picked/packed
    // fulfillment) at the location, grouped by order -- the printout replaced.
    function loadAllOrders() {
        state.allOrders = { loading: true };
        var loc = state.loc || '';
        apiGet('orders', { loc: loc }).then(function (res) {
            state.allOrders = (!res || !res.ok) ? { error: (res && res.error) || 'Could not load open orders.' } : { entries: res.orders || [], truncated: !!res.truncated, loc: loc };
            if (state.view === 'orders') { render(); }
        });
    }
    function renderOrdersView(main) {
        if (BOOT.multiLoc && !state.loc) {
            main.appendChild(el('div', { class: 'ic-empty', text: 'Pick a location at the top to load its open orders.' }));
            return;
        }
        var a = state.allOrders;
        if (!a || (a.loc !== undefined && a.loc !== (state.loc || ''))) { loadAllOrders(); a = state.allOrders; }
        main.appendChild(el('p', { class: 'ic-hint', text: 'Sales orders at this location whose items have been received or pulled and packed but not marked shipped. Tick a line once you have found its units (staged, at the decorator, waiting for pickup): they are added to that item’s count on the Sheet. Orders whose items have not been received, and anything marked shipped, are not listed.' }));
        var bar = el('div', { class: 'ic-search' }, [
            el('input', { id: 'icOrdFilter', type: 'text', placeholder: 'Filter by order #, customer or item…', value: state.ordersFilter, autocomplete: 'off',
                oninput: function (ev) { state.ordersFilter = ev.target.value; paintGroups(); } }),
            el('button', { class: 'ic-clear', type: 'button', text: '×', 'aria-label': 'Clear filter', style: state.ordersFilter ? '' : 'display:none', onclick: function () {
                state.ordersFilter = ''; var f = document.getElementById('icOrdFilter'); if (f) { f.value = ''; } paintGroups();
            } })
        ]);
        main.appendChild(bar);
        var head = el('div', { class: 'ic-listhead' }, [
            el('div', { class: 'ic-count', id: 'icOrdCount' }),
            el('div', { class: 'ic-actions' }, [
                // One click here says every unit committed to every open order
                // was found. That is the administrator's call to make; counters
                // tick what they have seen, an order at a time.
                BOOT.canSubmit ? el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Select all', onclick: function () { selectAllVisible(true); } }) : null,
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Clear my ticks', onclick: function () { selectAllVisible(false); } }),
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Expand all', onclick: function () { setAllOpen(true); } }),
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Collapse all', onclick: function () { setAllOpen(false); } }),
                el('button', { class: 'ic-btn is-ghost is-sm', type: 'button', text: 'Reload', onclick: function () { state.allOrders = null; others.loadedAt = 0; render(); } })
            ])
        ]);
        function setAllOpen(open) {
            state.ordersOpen = {};
            state.repsClosed = {};
            if (a.entries) {
                if (open) { a.entries.forEach(function (o) { state.ordersOpen[o.ref] = true; }); }
                else { a.entries.forEach(function (o) { state.repsClosed[o.rep || NO_REP] = true; }); }
            }
            paintGroups();
        }
        function matchesFilter(o, q) {
            if (!q) { return true; }
            var hay = (o.ref + ' ' + o.customer + ' ' + (o.rep || '') + ' ' + o.itemName).toLowerCase();
            return hay.indexOf(q) !== -1;
        }
        // Every sales rep's every order, ticked (or unticked) at once. Scoped to
        // whatever the filter box currently matches, so typing an item or rep
        // name first narrows it to just that slice. Lines someone else already
        // ticked are theirs and are left alone, same as the per-order control --
        // an order line is ticked by one counter, ever; nobody else's tick can
        // add its units a second time. Ticking a big batch first re-fetches who
        // else has already ticked what, so a bulk grab uses the freshest lock
        // data instead of whatever was last polled up to 30 seconds ago.
        function selectAllVisible(want) {
            if (!a || !a.entries) { return; }
            function proceed() {
                var q = state.ordersFilter.trim().toLowerCase();
                var targets = [];
                a.entries.forEach(function (o) {
                    if (!matchesFilter(o, q)) { return; }
                    if (want) {
                        if (!(o.committed > 0)) { return; }
                        var by = tickedBy(o.item, orderKey(o));
                        if (by && by !== 'me') { return; }
                        if (!isTicked(o.item, orderKey(o))) { targets.push(o); }
                    } else if (isTicked(o.item, orderKey(o))) {
                        targets.push(o);
                    }
                });
                if (!targets.length) { paintGroups(); return; }
                var scope = q ? ' matching "' + state.ordersFilter.trim() + '"' : ' across every sales rep\'s open orders';
                var msg = want
                    ? 'Tick ' + targets.length + ' line' + (targets.length === 1 ? '' : 's') + scope + ' as counted? Their units are added to the Sheet. Nothing is posted to NetSuite.'
                    : 'Untick ' + targets.length + ' line' + (targets.length === 1 ? '' : 's') + ' you ticked' + scope + '? Their units come back out of the Sheet.';
                if (!window.confirm(msg)) { return; }
                targets.forEach(function (o) { tickOrder({ id: o.item, name: o.itemName }, o, want); });
                paintGroups();
            }
            if (want && SHARED) { loadOthers(proceed); } else { proceed(); }
        }
        main.appendChild(head);
        var box = el('div', { id: 'icOrdGroups', class: 'ic-list' });
        main.appendChild(box);
        main.appendChild(exportBar('orders'));
        function paintGroups() {
            box.innerHTML = '';
            var cnt = document.getElementById('icOrdCount');
            var clr = bar.querySelector('.ic-clear');
            if (clr) { clr.style.display = state.ordersFilter ? '' : 'none'; }
            if (a.loading) { box.appendChild(el('div', { class: 'ic-progress', text: 'Loading open orders…' })); if (cnt) { cnt.textContent = ''; } return; }
            if (a.error) { box.appendChild(el('div', { class: 'ic-error', text: a.error })); if (cnt) { cnt.textContent = ''; } return; }
            if (SHARED && others.error) { box.appendChild(el('div', { class: 'ic-error', text: 'Other devices\' ticks could not be loaded, so only yours are shown: ' + others.error + ' Press Reload to try again.' })); }
            var q = state.ordersFilter.trim().toLowerCase();
            var groups = {}, order = [];
            a.entries.forEach(function (o) {
                if (!matchesFilter(o, q)) { return; }
                if (!groups[o.ref]) { groups[o.ref] = { ref: o.ref, customer: o.customer, po: o.po || '', memo: o.memo || '', rep: o.rep || NO_REP, date: o.date, status: o.status, url: o.url, lines: [] }; order.push(o.ref); }
                groups[o.ref].lines.push(o);
            });
            // Sales rep first, their orders oldest first.
            var reps = {}, repNames = [];
            order.forEach(function (ref) {
                var r = groups[ref].rep;
                if (!reps[r]) { reps[r] = []; repNames.push(r); }
                reps[r].push(ref);
            });
            repNames.sort(function (x, y) { return repRank(x) - repRank(y) || (x < y ? -1 : x > y ? 1 : 0); });
            repNames.forEach(function (r) {
                reps[r].sort(function (x, y) {
                    return dateKey(groups[x].date) - dateKey(groups[y].date) || (x < y ? -1 : x > y ? 1 : 0);
                });
            });
            var lineCount = 0, ticked = 0;
            order.forEach(function (ref) { groups[ref].lines.forEach(function (o) { lineCount++; if (tickedBy(o.item, orderKey(o))) { ticked++; } }); });
            if (cnt) {
                cnt.textContent = repNames.length + ' sales rep' + (repNames.length === 1 ? '' : 's') + ' · ' + order.length + ' open order' + (order.length === 1 ? '' : 's') + ' · ' + lineCount + ' line' + (lineCount === 1 ? '' : 's') + ' to count · ' + ticked + ' ticked' + (a.truncated ? ' · LIST CUT SHORT: the newest orders are missing, tell the administrator' : '');
            }
            if (!order.length) {
                box.appendChild(el('div', { class: 'ic-empty', text: q ? 'Nothing matches "' + state.ordersFilter.trim() + '".' : 'No received-but-unshipped sales order lines at this location.' }));
                return;
            }

            function orderGroupEl(ref) {
                var g = groups[ref];
                var grp = el('div', { class: 'ic-ordgrp' });
                // Collapsed unless the user opened it; a filter opens what it matched.
                var open = !!q || !!state.ordersOpen[ref];
                var gTicked = 0, gToCount = 0;
                g.lines.forEach(function (o) { gToCount += Number(o.committed) || 0; if (tickedBy(o.item, orderKey(o))) { gTicked++; } });
                var headEl = el('div', { class: 'ic-ordhead', role: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: function (ev) {
                    if (ev.target && ev.target.tagName === 'A') { return; } // the order link itself
                    state.ordersOpen[ref] = !state.ordersOpen[ref];
                    paintGroups();
                } }, [
                    el('span', { class: 'ic-caret', text: open ? '▾' : '▸' }),
                    g.url ? el('a', { href: g.url, target: '_blank', rel: 'noopener', text: g.ref }) : el('b', { text: g.ref }),
                    g.customer ? el('span', { text: g.customer }) : null,
                    g.po ? el('small', { class: 'ic-ordpo', text: 'PO ' + g.po }) : null,
                    g.memo ? el('small', { class: 'ic-ordmemo', text: g.memo }) : null,
                    el('small', { text: (g.date ? g.date + ' · ' : '') + (g.status || '') }),
                    el('span', { class: 'ic-ordsum' + (gTicked === g.lines.length ? ' is-ticked' : ''), text: g.lines.length + ' line' + (g.lines.length === 1 ? '' : 's') + ' · ' + fmt(gToCount) + ' to count · ' + gTicked + ' ticked' })
                ]);
                grp.appendChild(headEl);
                if (!open) { return grp; }
                // "Select all" first: large team orders have dozens of lines. Lines
                // someone else already ticked are theirs and are left alone.
                var theirsCount = 0;
                var tickable = g.lines.filter(function (o) {
                    if (!(o.committed > 0)) { return false; }
                    var by = tickedBy(o.item, orderKey(o));
                    if (by && by !== 'me') { theirsCount++; return false; }
                    return true;
                });
                var mineTicked = tickable.filter(function (o) { return isTicked(o.item, orderKey(o)); }).length;
                if (tickable.length > 1) {
                    var all = el('input', { type: 'checkbox', class: 'ic-ordall', 'aria-label': 'Select all lines on ' + g.ref });
                    all.checked = mineTicked === tickable.length;
                    all.indeterminate = mineTicked > 0 && mineTicked < tickable.length;
                    all.addEventListener('change', function () {
                        var want = all.checked;
                        tickable.forEach(function (o) {
                            if (isTicked(o.item, orderKey(o)) !== want) { tickOrder({ id: o.item, name: o.itemName }, o, want); }
                        });
                        paintGroups();
                    });
                    grp.appendChild(el('label', { class: 'ic-ordline ic-ordall-row' }, [
                        all,
                        el('span', { class: 'ic-info' }, [
                            el('div', { class: 'ic-name', text: 'Select all' }),
                            el('div', { class: 'ic-meta', text: tickable.length + ' lines · ' + fmt(gToCount) + ' to count' + (theirsCount ? ' · ' + theirsCount + ' already ticked by others' : '') })
                        ])
                    ]));
                }
                g.lines.forEach(function (o) {
                    var item = { id: o.item, name: o.itemName };
                    var off = !(o.committed > 0);
                    var by = tickedBy(o.item, orderKey(o)), theirs = by && by !== 'me';
                    var cb = el('input', { type: 'checkbox', 'aria-label': 'Counted: ' + o.ref + ' ' + o.itemName });
                    cb.checked = !!by;
                    cb.disabled = off || !!theirs;
                    cb.addEventListener('change', function () {
                        tickOrder(item, o, cb.checked);
                        paintGroups();
                    });
                    var detail = orderDetail(o);
                    var line = state.sheet[o.item];
                    grp.appendChild(el('label', { class: 'ic-ordline' + (off ? ' is-off' : '') + (theirs ? ' is-others' : '') }, [
                        cb,
                        el('span', { class: 'ic-info' }, [
                            el('div', { class: 'ic-name', text: o.itemName || ('item ' + o.item) }),
                            el('div', { class: 'ic-meta', text: detail + (line ? ' · on sheet: ' + fmt(line.count) : '') }),
                            theirs ? el('div', { class: 'ic-tickedby', text: tickedByText(by) }) : null
                        ])
                    ]));
                });
                return grp;
            }

            repNames.forEach(function (repName) {
                var refs = reps[repName];
                var repOpen = !!q || !state.repsClosed[repName];
                var rTicked = 0, rLines = 0, rToCount = 0;
                refs.forEach(function (ref) {
                    groups[ref].lines.forEach(function (o) {
                        rLines++; rToCount += Number(o.committed) || 0;
                        if (tickedBy(o.item, orderKey(o))) { rTicked++; }
                    });
                });
                var sec = el('div', { class: 'ic-repgrp', 'data-rep': repName });
                sec.appendChild(el('div', { class: 'ic-rephead', role: 'button', 'aria-expanded': repOpen ? 'true' : 'false', onclick: function () {
                    if (state.repsClosed[repName]) { delete state.repsClosed[repName]; } else { state.repsClosed[repName] = true; }
                    paintGroups();
                } }, [
                    el('span', { class: 'ic-caret', text: repOpen ? '▾' : '▸' }),
                    el('span', { class: 'ic-repname', text: repName }),
                    el('span', { class: 'ic-repsum' + (rLines && rTicked === rLines ? ' is-ticked' : ''), text: refs.length + ' order' + (refs.length === 1 ? '' : 's') + ' · ' + rLines + ' line' + (rLines === 1 ? '' : 's') + ' · ' + fmt(rToCount) + ' to count · ' + rTicked + ' ticked' })
                ]));
                if (repOpen) {
                    var body = el('div', { class: 'ic-repbody' });
                    refs.forEach(function (ref) { body.appendChild(orderGroupEl(ref)); });
                    sec.appendChild(body);
                }
                box.appendChild(sec);
            });
        }
        state.repaintOrders = paintGroups;
        paintGroups();
        if (othersStale()) { loadOthers(function (changed) { if (changed) { repaintOrders(); } }); }
    }

    function renderDoneView(main) {
        var d = state.done || { adjustments: [], applied: 0, skipped: 0, blocked: [] };
        var box = el('div', { class: 'ic-done' });
        if (d.adjustments.length) {
            box.appendChild(el('h2', { text: d.adjustments.length === 1 ? 'Inventory Adjustment created' : d.adjustments.length + ' Inventory Adjustments created' }));
            d.adjustments.forEach(function (a) {
                var label = 'Inventory Adjustment ' + (a.tranid ? '#' + a.tranid : '(id ' + a.id + ')');
                box.appendChild(el('div', {}, [a.url ? el('a', { href: a.url, target: '_blank', rel: 'noopener', text: label }) : el('b', { text: label })]));
            });
        } else {
            box.appendChild(el('h2', { text: 'No adjustment needed' }));
        }
        box.appendChild(el('ul', {}, [
            el('li', { text: d.applied + ' line' + (d.applied === 1 ? '' : 's') + ' adjusted' + (d.location ? ' at ' + d.location : '') }),
            d.full ? el('li', { text: 'Full year-end count: ' + (d.reset || 0) + ' of those lines ' + ((d.reset || 0) === 1 ? 'is an item' : 'are items') + ' nobody counted, reset to 0' }) : null,
            el('li', { text: d.skipped + ' already matched on-hand (left off the adjustment)' }),
            d.blocked.length ? el('li', { text: d.blocked.length + ' could not be adjusted and stayed on the sheet:' }) : null
        ]));
        if (d.blocked.length) {
            box.appendChild(el('ul', {}, d.blocked.map(function (b) { return el('li', { text: b.name + ' - ' + b.reason }); })));
        }
        if (d.unmarked && d.unmarked.length) {
            box.appendChild(el('div', { class: 'ic-warn', text: d.unmarked.length + ' count line' + (d.unmarked.length === 1 ? '' : 's') + ' posted but could not be marked as posted in NetSuite, so ' + (d.unmarked.length === 1 ? 'it' : 'they') + ' will show on the shared sheet again. Check the adjustment above before submitting them a second time.' }));
        }
        main.appendChild(box);
        main.appendChild(el('div', { class: 'ic-actions' }, [
            el('button', { class: 'ic-btn', type: 'button', text: 'Count more items', onclick: function () { state.done = null; state.q = ''; state.loaded = false; state.results = []; state.view = 'search'; render(); } }),
            d.shared ? el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Back to the shared sheet', onclick: function () { state.done = null; state.view = 'sheet'; render(); } })
                : (state.order.length ? el('button', { class: 'ic-btn is-ghost', type: 'button', text: 'Back to sheet (' + state.order.length + ')', onclick: function () { state.done = null; state.view = 'sheet'; render(); } }) : null)
        ]));
    }

    // ------------------------------------------------------------- render --

    function renderHeader(root) {
        var head = el('div', { class: 'ic-head' });
        var row = el('div', { class: 'ic-head-row' }, [
            el('div', { class: 'ic-title', text: BOOT.title || 'Inventory Count' }),
            SHARED ? el('span', { id: 'icSync', class: 'ic-sync', text: syncText() }) : null,
            BOOT.user ? el('div', { class: 'ic-user', text: BOOT.user }) : null
        ]);
        if (BOOT.multiLoc) {
            var sel = el('select', { 'aria-label': 'Location', onchange: function (ev) {
                // The save queue belongs to the location on screen. Switching
                // used to empty it, so counts keyed in the last second or two
                // (or while offline) were never sent unless the counter came
                // back to this location; and a save that landed mid-switch
                // marked the same item at the NEW location as saved.
                if (SHARED && ev.target.value !== state.loc && (pendingCount() || sync.inflight)) {
                    ev.target.value = state.loc;
                    window.alert('Some counts at this location have not saved to NetSuite yet. Wait until the top of the page says "Saved to NetSuite", then switch location.');
                    scheduleSync(50);
                    return;
                }
                if (state.order.length && ev.target.value !== state.loc) {
                    // Sheets are per location; switching keeps this one saved under its own location.
                    saveSheet();
                }
                state.loc = ev.target.value; savePrefs(); loadSheet();
                state.results = []; state.total = 0; state.page = 0; state.loaded = false; state.searchError = '';
                state.allOrders = null; ordersCache = {}; state.session = null;
                sync.dirty = {}; sync.removed = {}; sync.savedAt = {}; sync.goneAt = {};
                // Other devices' ticks and counts are per location too.
                others.map = {}; others.lines = {}; others.loadedAt = 0; others.error = '';
                state.confirm = false; state.countMode = 'spot';
                render(); // the search view reloads the list for the new location
                reconcile();
                if (SHARED && BOOT.canSubmit && state.loc) { loadSession(); }   // the Sheet badge shows what is waiting here
            } });
            sel.appendChild(el('option', { value: '', text: (BOOT.locations || []).length ? '— pick location —' : 'No locations found' }));
            (BOOT.locations || []).forEach(function (l) {
                var o = el('option', { value: l.id, text: l.name });
                if (l.id === state.loc) { o.selected = true; }
                sel.appendChild(o);
            });
            row.appendChild(el('div', { class: 'ic-loc' }, [el('span', { text: 'Location' }), sel]));
        }
        head.appendChild(row);
        head.appendChild(el('div', { class: 'ic-tabs' }, [
            el('div', { class: 'ic-tabseg', role: 'tablist' }, [
                el('button', { class: 'ic-tab' + (state.view === 'search' ? ' is-on' : ''), type: 'button', text: 'Count', onclick: function () { state.view = 'search'; state.done = null; render(); } }),
                el('button', { class: 'ic-tab' + (state.view === 'orders' ? ' is-on' : ''), type: 'button', text: 'Open orders', onclick: function () {
                    state.view = 'orders'; state.done = null;
                    others.loadedAt = 0;   // opening the tab always fetches other devices' ticks afresh
                    render();
                } }),
                el('button', { class: 'ic-tab' + (state.view === 'sheet' ? ' is-on' : ''), type: 'button', onclick: function () {
                    state.view = 'sheet'; state.done = null; state.submitError = ''; state.confirm = false;
                    // Coming back to the merged sheet after a while: show what has arrived since.
                    if (SHARED && BOOT.canSubmit && state.session && !state.session.loading && Date.now() - (state.session.loadedAt || 0) > 30000) { state.session.stale = true; }
                    render();
                } }, [
                    'Sheet', el('span', { id: 'icSheetBadge', class: 'ic-badge', text: String(sheetSize()) })
                ])
            ])
        ]));
        root.appendChild(head);
    }

    function render() {
        var root = document.getElementById('app');
        if (!root) { return; }
        var active = document.activeElement;
        var keepSearchFocus = active && active.id === 'icSearch';
        state.repaintOrders = null;
        // Emptying the page drops it to nothing and the browser scrolls to the
        // top on its own; that is the rebuild moving, not the reader, so the
        // place stays saved for restoreScroll below.
        scroll.quietUntil = Date.now() + 250;
        root.innerHTML = '';
        renderHeader(root);
        var main = el('div', { class: 'ic-main' });
        if (SHARED) { main.appendChild(sessionBanner()); }
        (BOOT.warnings || []).forEach(function (w) { main.appendChild(el('div', { class: 'ic-warn', text: w })); });
        if (BOOT.multiLoc && !state.loc) {
            main.appendChild(el('div', { class: 'ic-warn', text: 'Pick the location you are counting at the top. On-hand quantities and the adjustment are per location.' }));
        }
        // Attach before rendering the view: the list renderer finds its container
        // by id, which only works once the section is in the document.
        root.appendChild(main);
        if (state.view === 'done') { renderDoneView(main); }
        else if (state.view === 'sheet') { if (SHARED && BOOT.canSubmit) { renderSharedSheetView(main); } else { renderSheetView(main); } }
        else if (state.view === 'orders') { renderOrdersView(main); }
        else { renderSearchView(main); }
        main.appendChild(el('div', { class: 'ic-footer', 'data-version': BOOT.version || '', 'data-user': BOOT.userId || '', text: (BOOT.version ? 'v' + BOOT.version + ' · ' : '') + (SHARED && BOOT.userId ? 'user ' + BOOT.userId + ' · ' : '') + (SHARED
            ? (BOOT.canSubmit
                ? 'Counts save to NetSuite as they are keyed, from every device. Submitting posts everyone\'s merged sheet as an Inventory Adjustment, as you.'
                : 'Counts save to NetSuite as you key them. An administrator reviews everyone\'s lines together and posts the adjustment.')
            : (BOOT.canSubmit
                ? 'Counts are saved in this browser until you submit. Submitting creates an Inventory Adjustment in NetSuite as you.'
                : 'Counts are saved in this browser. Your role cannot post adjustments, so export the sheet when you are done.')) }));
        if (state.view === 'search' && (keepSearchFocus || !state.q)) {
            var s = document.getElementById('icSearch');
            if (s && !('ontouchstart' in window && !keepSearchFocus)) { s.focus(); }
        }
        restoreScroll();
    }

    // --------------------------------------------------------------- boot --

    function init() {
        var prefs = loadPrefs();
        var locs = BOOT.locations || [];
        if (BOOT.multiLoc) {
            var known = locs.filter(function (l) { return l.id === prefs.loc; })[0];
            state.loc = known ? known.id : (locs.length === 1 ? locs[0].id : '');
        }
        state.instock = typeof prefs.instock === 'boolean' ? prefs.instock : BOOT.inStockDefault !== false;
        if (!BOOT.accountLocked) {
            var accts = BOOT.accounts || [];
            var pick = accts.filter(function (a) { return a.id === prefs.account; })[0] || accts.filter(function (a) { return a.suggested; })[0];
            state.account = pick ? pick.id : '';
        }
        state.device = prefs.device || newDeviceId();
        state.deviceLabel = prefs.deviceLabel || '';
        state.dupes = prefs.dupes === 'latest' ? 'latest' : 'add';
        loadSheet();
        savePrefs();
        watchScroll();
        render();
        if (SHARED) {
            // Lines this browser never got saved are pending from the start,
            // not only after a reconcile (which NetSuite might refuse too).
            state.order.forEach(function (id) { var l = state.sheet[id]; if (l && !l.synced) { sync.dirty[id] = Date.now(); } });
            if (pendingCount()) { scheduleSync(); }
            reconcile();
            if (BOOT.canSubmit && !(BOOT.multiLoc && !state.loc)) { loadSession(); }
            // Pick up posts and discards while the page sits open, and never
            // let a tab close with counts that have not reached NetSuite.
            setInterval(function () {
                if (document.hidden || sync.inflight) { return; }
                reconcile();
                // The administrator's merged sheet follows the counters while it is
                // being looked at and nothing is mid-edit or mid-submit.
                var a = document.activeElement, typing = a && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA');
                if (BOOT.canSubmit && state.view === 'sheet' && state.session && !state.session.loading && !state.submitting && !state.confirm && !typing) { loadSession(); }
            }, 60000);
            setInterval(function () {
                if (document.hidden || (state.view !== 'orders' && state.view !== 'search')) { return; }
                loadOthers(function (changed) { if (changed) { repaintOrders(); repaintCounted(); } });
            }, 30000);
            document.addEventListener('visibilitychange', function () { if (!document.hidden) { reconcile(); if (othersStale()) { loadOthers(function (changed) { if (changed) { repaintOrders(); repaintCounted(); } }); } } });
            window.addEventListener('beforeunload', function (ev) { if (pendingCount()) { ev.preventDefault(); ev.returnValue = ''; } });
        }
    }

    if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', init); }
    else { init(); }
})();
`;

    return { onRequest: onRequest };
});
