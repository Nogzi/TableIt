(function () {
    'use strict';
    const T = window.TableIt;
    const esc = T.escapeHtml;
    const root = document.getElementById('staff-app');
    const toastBox = document.getElementById('st-toasts');

    let tables = [];
    let menu = [];
    let orders = new Map();
    let conn = 'disconnected';
    let loaded = false;
    let loadError = null;
    let sheetOpen = false;
    let flashId = null;
    let lastRoute = null;
    let renderPending = false;
    let reloadSeq = 0;
    let appliedSeq = 0;
    const reloadEvents = new Set(); // one record per reload in flight: the live data received while it waits
    let unsent = []; // drafts that could not be sent after the waiter had moved on
    let lineSeq = 0;
    let draft = newDraft(null);

    function newRequestId() {
        if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
        const h = function (n) { let s = ''; for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16); return s; };
        return h(8) + '-' + h(4) + '-4' + h(3) + '-' + '89ab'[Math.floor(Math.random() * 4)] + h(3) + '-' + h(12);
    }

    function newDraft(tableId) { return { tableId: tableId, lines: [], note: '', clientRequestId: newRequestId(), sending: false, removed: [], placed: null }; }

    // ---------- helpers ----------
    function toast(msg, kind, ms) {
        const el = document.createElement('div');
        el.className = 'st-toast ' + (kind || 'info');
        el.textContent = msg;
        toastBox.appendChild(el);
        setTimeout(function () { el.remove(); }, ms || 3000);
    }
    const OPEN = ['New', 'InProgress', 'Ready'];
    const isOpen = function (o) { return OPEN.indexOf(o.status) >= 0; };
    function orderTotal(o) { return o.lines.reduce(function (s, l) { return s + l.unitPrice * l.quantity; }, 0); }
    function fmtTime(iso) { return new Date(iso).toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' }); }
    function tableById(id) { return tables.find(function (t) { return t.id === id; }); }
    function menuById(id) { return menu.find(function (m) { return m.id === id; }); }
    // Lines are addressed by key, not position: a menu update can remove lines while the screen is not re-rendered.
    function lineByKey(key) { return draft.lines.find(function (l) { return l.key === key; }); }
    function tableLabel(id) { const t = tableById(id); return t ? 'table ' + t.number : 'a removed table'; }
    // Removes unavailable items from the draft. A draft that is being sent is locked.
    function pruneDraft() {
        if (draft.sending) return false;
        const gone = draft.lines.filter(function (l) { const m = menuById(l.menuItemId); return !m || !m.isAvailable; });
        draft.lines = draft.lines.filter(function (l) { return gone.indexOf(l) < 0; });
        // Remembered because an earlier attempt may have sent them, and removing them was not the waiter's edit.
        draft.removed = draft.removed.concat(gone);
        return gone.length > 0;
    }
    function orderBody(d) {
        return {
            tableId: d.tableId,
            note: d.note.trim() || null,
            clientRequestId: d.clientRequestId,
            lines: d.lines.map(function (l) { return { menuItemId: l.menuItemId, quantity: l.quantity, note: (l.note || '').trim() || null }; })
        };
    }
    // The only two ways a draft leaves the screen unsent without the waiter being asked: into the banner, or nowhere if empty.
    function setAside() {
        if (!draft.sending && (draft.lines.length || draft.note.trim())) unsent.push(draft);
    }
    // Shows the builder for another table (Back, Forward or an edited address), without losing either draft.
    function switchDraft(tableId) {
        if (draft.tableId === tableId) return;
        setAside();
        let i = unsent.length - 1;
        while (i >= 0 && unsent[i].tableId !== tableId) i--;
        if (i < 0) { draft = newDraft(tableId); return; }
        draft = unsent.splice(i, 1)[0];
        sheetOpen = true;
        if (pruneDraft()) toast(REMOVED_MSG, 'warning', 4000);
    }
    function placedText(d) {
        return 'Only the first version of the order for ' + tableLabel(d.tableId) + ' is with the kitchen. ' +
            'Send extra items as a new order and pass other changes on in person.';
    }
    function tally(lines) {
        const t = new Map();
        lines.forEach(function (l) {
            const k = l.menuItemId + '|' + (l.note || '').trim();
            t.set(k, (t.get(k) || 0) + l.quantity);
        });
        return t;
    }
    // True when the stored order holds everything in the draft and nothing more, except items the app removed from it.
    function sameContent(d, o) {
        const stored = tally(o.lines), wanted = tally(d.lines), removed = tally(d.removed);
        return d.note.trim() === (o.note || '').trim() &&
            Array.from(stored.keys()).concat(Array.from(wanted.keys())).every(function (k) {
                const has = stored.get(k) || 0, want = wanted.get(k) || 0;
                return has >= want && has <= want + (removed.get(k) || 0);
            });
    }
    // The server holds order `o` for draft `d`: drop the draft only if the order says what the draft says.
    // `answered` is true when a send has just ended, which the waiter must always hear about.
    function settle(d, o, answered) {
        const known = d.placed;
        d.placed = o;
        if (!sameContent(d, o)) {
            if (answered || !known) toast(placedText(d), 'warning', 8000);
            return;
        }
        toast(d === draft ? 'Order sent' : 'Order for ' + tableLabel(d.tableId) + ' sent', 'success');
        if (d !== draft) { unsent.splice(unsent.indexOf(d), 1); return; }
        draft = newDraft(null);
        if (route().name === 'builder') go('table/' + d.tableId);
    }
    // A send that seemed to fail may have reached the server: the order then turns up with the draft's request ID.
    function settlePlaced(o) {
        const id = o.clientRequestId;
        if (!id) return;
        const d = draft.clientRequestId === id ? draft : unsent.find(function (x) { return x.clientRequestId === id; });
        // A draft being sent is settled by its response. One being typed in is settled when the typing ends.
        if (!d || d.sending || (d === draft && isTypingNote())) return;
        settle(d, o, false);
        refresh();
    }
    const REMOVED_MSG = 'Menu updated: unavailable items were removed from your draft';
    function draftTotal() {
        return draft.lines.reduce(function (s, l) { const m = menuById(l.menuItemId); return s + (m ? m.price * l.quantity : 0); }, 0);
    }
    const PENCIL = '<svg class="st-pencil" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M12.146.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1 0 .708l-10 10a.5.5 0 0 1-.168.11l-5 2a.5.5 0 0 1-.65-.65l2-5a.5.5 0 0 1 .11-.168l10-10zM11.207 2.5 13.5 4.793 14.793 3.5 12.5 1.207 11.207 2.5zm1.586 3L10.5 3.207 4 9.707V10h.5a.5.5 0 0 1 .5.5v.5h.5a.5.5 0 0 1 .5.5v.5h.293l6.5-6.5zm-9.761 5.175-.106.106-1.528 3.821 3.821-1.528.106-.106A.5.5 0 0 1 5 12.5V12h-.5a.5.5 0 0 1-.5-.5V11h-.5a.5.5 0 0 1-.468-.325z"/></svg>';
    function noteCount() {
        return (draft.note.trim() ? 1 : 0) + draft.lines.filter(function (l) { return (l.note || '').trim(); }).length;
    }
    function noteIndHtml() {
        const n = noteCount();
        return n ? PENCIL + ' ' + n + ' note' + (n === 1 ? '' : 's') : '';
    }
    function orderNoteLabel() {
        const n = draft.note.trim();
        return n ? 'Note: ' + n : 'Add order note';
    }
    // Update note-related UI in place (no re-render, so inputs keep focus and caret).
    function updateNoteUi() {
        const ind = document.getElementById('st-notes-ind');
        if (ind) ind.innerHTML = noteIndHtml();
        const lbl = document.getElementById('st-ordernote-lbl');
        if (lbl) lbl.textContent = orderNoteLabel();
    }
    function draftCount() { return draft.lines.reduce(function (s, l) { return s + l.quantity; }, 0); }

    function route() {
        const h = location.hash.replace(/^#/, '');
        let m = /^table\/(\d+)\/new$/.exec(h);
        if (m) return { name: 'builder', id: +m[1] };
        m = /^table\/(\d+)$/.exec(h);
        if (m) return { name: 'table', id: +m[1] };
        return { name: 'tables' };
    }
    function go(hash) { location.hash = hash; }

    const connDot = function () { return '<span class="st-conn ' + conn + '" title="' + conn + '"></span>'; };

    // ---------- render ----------
    function isTypingNote() {
        const a = document.activeElement;
        return !!a && root.contains(a) && (a.id === 'st-order-note' || a.dataset.lineNote !== undefined);
    }

    // Re-render for data that arrived by itself. Never replaces a note field while someone is typing in it.
    function refresh() {
        if (isTypingNote()) { renderPending = true; return; }
        renderKeepScroll();
    }

    function unsentHtml() {
        const warning = function (text, buttons) {
            return '<div class="alert alert-warning d-flex align-items-center gap-2 my-2"><span class="flex-grow-1">' + esc(text) + '</span>' + buttons + '</div>';
        };
        return unsent.map(function (d) {
            const req = ' data-req="' + esc(d.clientRequestId) + '"';
            return warning(d.placed ? placedText(d) : 'Order for ' + tableLabel(d.tableId) + ' was not sent',
                '<button class="btn btn-warning" data-act="open-unsent"' + req + '>Open</button>' +
                '<button class="btn btn-outline-secondary" data-act="discard-unsent"' + req + '>Discard</button>');
        }).join('');
    }

    function render() {
        renderPending = false;
        if (!loaded) {
            root.innerHTML = loadError
                ? '<div class="alert alert-danger mt-3">' + esc(loadError) + '</div><button class="btn btn-primary btn-lg" data-act="reload">Retry</button>'
                : '<div class="text-center text-muted py-5">Loading...</div>';
            return;
        }
        const r = route();
        if (r.name !== 'tables' && !tableById(r.id)) {
            // Another table's draft must not be lost on the way out of a builder for a table that does not exist.
            if (r.name === 'builder' && draft.tableId !== r.id) { setAside(); draft = newDraft(null); }
            go('');
            return;
        }
        if (r.name === 'builder') renderBuilder(r.id);
        else if (r.name === 'table') renderTable(r.id);
        else renderTables();
    }

    function renderTables() {
        let html = '<div class="st-top"><h1>Tables</h1>' + connDot() + '</div>' + unsentHtml();
        if (!tables.length) html += '<p class="text-muted">No tables configured.</p>';
        html += '<div class="st-grid">';
        tables.forEach(function (t) {
            const open = Array.from(orders.values()).filter(function (o) { return o.tableId === t.id && isOpen(o); });
            let top = null;
            ['Ready', 'InProgress', 'New'].some(function (s) {
                if (open.some(function (o) { return o.status === s; })) { top = s; return true; }
                return false;
            });
            html += '<button class="st-table' + (top === 'Ready' ? ' has-Ready' : '') + '" data-act="open-table" data-id="' + t.id + '">' +
                '<span class="num">' + esc(t.number) + '</span><span class="seats">' + esc(t.seats) + ' seats</span>' +
                (open.length ? '<span class="badge rounded-pill st-badge-' + top + '">' + open.length + '</span>' : '') +
                '</button>';
        });
        html += '</div>';
        root.innerHTML = html;
    }

    function statusPill(s) { return '<span class="st-pill st-pill-' + esc(s) + '">' + esc(s === 'InProgress' ? 'In progress' : s) + '</span>'; }

    function renderTable(id) {
        const t = tableById(id);
        const list = Array.from(orders.values()).filter(function (o) { return o.tableId === id; })
            .sort(function (a, b) { return new Date(b.createdAt) - new Date(a.createdAt); });
        let html = '<div class="st-top"><button class="btn btn-outline-secondary st-back" data-act="home" aria-label="Back">&larr;</button>' +
            '<h1>Table ' + esc(t.number) + '</h1>' + connDot() + '</div>' + unsentHtml() +
            '<button class="btn btn-primary btn-lg w-100 my-3 py-3" data-act="new-order">+ New order</button>';
        if (!list.length) html += '<p class="text-muted text-center">No orders tonight.</p>';
        list.forEach(function (o) {
            html += '<div class="st-order ' + esc(o.status) + '"><div class="d-flex justify-content-between align-items-center mb-1">' +
                '<strong>' + fmtTime(o.createdAt) + '</strong>' + statusPill(o.status) + '</div>';
            o.lines.forEach(function (l) {
                html += '<div>' + esc(l.quantity) + ' &times; ' + esc(l.name) +
                    (l.note ? '<div class="st-note ms-3">' + esc(l.note) + '</div>' : '') + '</div>';
            });
            if (o.note) html += '<div class="st-note mt-1">Note: ' + esc(o.note) + '</div>';
            html += '<div class="d-flex justify-content-between align-items-center mt-2"><strong>' + esc(T.formatPrice(orderTotal(o))) + '</strong><div>';
            if (o.status === 'New') html += '<button class="btn btn-sm btn-outline-danger me-2" data-act="cancel" data-id="' + o.id + '">Cancel</button>';
            if (o.status === 'Ready') html += '<button class="btn btn-success btn-lg" data-act="serve" data-id="' + o.id + '">Mark served</button>';
            html += '</div></div></div>';
        });
        root.innerHTML = html;
    }

    const COURSES = ['Starters', 'Mains', 'Desserts', 'Drinks'];
    function sortCats(cats) {
        const rank = function (c) { const i = COURSES.findIndex(function (x) { return x.toLowerCase() === String(c).toLowerCase(); }); return i < 0 ? 99 : i; };
        return cats.slice().sort(function (a, b) { return rank(a) - rank(b) || String(a).localeCompare(String(b)); });
    }

    function renderBuilder(id) {
        switchDraft(id);
        const t = tableById(id);
        const avail = menu.filter(function (m) { return m.isAvailable; });
        const cats = [];
        avail.forEach(function (m) { if (cats.indexOf(m.category) < 0) cats.push(m.category); });
        const prevSheet = root.querySelector('.st-sheet-body');
        const sheetScroll = prevSheet ? prevSheet.scrollTop : 0;
        const qtyOf = function (mid) { return draft.lines.filter(function (l) { return l.menuItemId === mid; }).reduce(function (s, l) { return s + l.quantity; }, 0); };

        let html = '<div class="st-top"><button class="btn btn-outline-secondary st-back" data-act="builder-back" aria-label="Back">&larr;</button>' +
            '<h1>New order &middot; Table ' + esc(t.number) + '</h1>' + connDot() + '</div>' + unsentHtml();
        const locked = draft.sending ? ' disabled' : '';
        html += '<button class="btn btn-outline-primary st-notebtn" data-act="order-note"' + locked + '>' + PENCIL +
            '<span class="st-ellip" id="st-ordernote-lbl">' + esc(orderNoteLabel()) + '</span></button>';
        if (!avail.length) html += '<p class="text-muted">No items available.</p>';
        sortCats(cats).forEach(function (c) {
            html += '<h3 class="st-cat">' + esc(c) + '</h3>';
            avail.filter(function (m) { return m.category === c; }).forEach(function (m) {
                const q = qtyOf(m.id);
                // Badge and chip slots are always rendered (hidden when not in draft) so row height never changes on add.
                let last = null;
                draft.lines.forEach(function (l) { if (l.menuItemId === m.id) last = l; });
                const hid = q ? '' : ' st-hidden';
                html += '<div class="st-item' + (flashId === m.id ? ' flash' : '') + (draft.sending ? ' opacity-50' : '') + '" role="button" tabindex="0" data-act="add" data-id="' + m.id + '"' +
                    (draft.sending ? ' aria-disabled="true"' : '') + '>' +
                    '<span class="st-item-name">' + esc(m.name) + '</span>' +
                    '<span class="st-item-side"><span class="st-slot' + hid + '"><span class="badge rounded-pill bg-primary">&times;' + q + '</span>' +
                    '<button type="button" class="st-chip' + (last && last.note ? ' filled' : '') + '" data-act="item-note" data-id="' + m.id + '"' + (q ? '' : ' tabindex="-1"') + locked +
                    ' aria-label="Note for ' + esc(m.name) + '">' + PENCIL + 'Note</button></span>' +
                    '<strong class="st-price">' + esc(T.formatPrice(m.price)) + '</strong></span></div>';
            });
        });
        flashId = null;

        const count = draftCount();
        html += '<div class="st-bar">';
        if (sheetOpen) {
            html += '<div class="st-sheet-body">';
            if (!draft.lines.length) html += '<p class="text-muted my-2">No items yet. Tap menu items to add them.</p>';
            draft.lines.forEach(function (l) {
                const m = menuById(l.menuItemId) || { name: 'Unavailable item', price: 0 };
                html += '<div class="st-line"><div class="d-flex justify-content-between align-items-center gap-2">' +
                    '<div class="flex-grow-1"><div>' + esc(m.name) + '</div><small class="text-muted">' + esc(T.formatPrice(m.price * l.quantity)) + '</small></div>' +
                    '<div class="st-qty"><button class="btn btn-outline-secondary" data-act="dec" data-key="' + l.key + '"' + locked + ' aria-label="Less">&minus;</button>' +
                    '<strong>' + l.quantity + '</strong>' +
                    '<button class="btn btn-outline-secondary" data-act="inc" data-key="' + l.key + '"' + locked + ' aria-label="More">+</button></div></div>';
                if (l.noteOpen || l.note) {
                    html += '<input type="text" class="form-control mt-1" maxlength="200" placeholder="Line note (e.g. no onions)" data-line-note="' + l.key + '" value="' + esc(l.note) + '"' + locked + '>';
                } else {
                    html += '<button class="btn btn-outline-secondary btn-sm st-addnote" data-act="line-note" data-key="' + l.key + '"' + locked + '>' + PENCIL + 'Add note</button>';
                }
                html += '</div>';
            });
            html += '<label class="form-label fw-semibold mt-2 mb-1" for="st-order-note">Order note (for the kitchen)</label>' +
                '<textarea class="form-control" rows="2" maxlength="500" placeholder="Order note (optional)" id="st-order-note"' + locked + '>' + esc(draft.note) + '</textarea></div>';
        }
        if (draft.placed) html += '<div class="alert alert-warning py-2 mb-2">' + esc(placedText(draft)) + '</div>';
        html += '<div class="st-bar-in"><button class="btn btn-outline-primary st-toggle" data-act="toggle-sheet" aria-expanded="' + sheetOpen + '">' +
            (sheetOpen ? 'Hide order &#9662;' : 'Review order (' + count + ') &#9652;') + '</button>' +
            '<div class="sum"><strong>' + esc(T.formatPrice(draftTotal())) + '</strong>' +
            '<div class="st-notes-ind" id="st-notes-ind">' + noteIndHtml() + '</div></div>' +
            '<button class="btn btn-success" data-act="send"' + (count === 0 || draft.sending || draft.placed ? ' disabled' : '') + '>' +
            (draft.sending ? '<span class="spinner-border spinner-border-sm me-1"></span>Sending' : 'Send') + '</button></div></div>';
        root.innerHTML = html;
        const nb = root.querySelector('.st-sheet-body');
        if (nb) nb.scrollTop = sheetScroll;
    }


    // ---------- actions ----------
    function renderKeepScroll() { const y = window.scrollY; render(); window.scrollTo(0, y); }

    function addToDraft(menuItemId) {
        if (draft.sending) return;
        const l = draft.lines.find(function (x) { return x.menuItemId === menuItemId && !x.note; });
        // Adding the item again is the waiter's own decision about it.
        draft.removed = draft.removed.filter(function (x) { return x.menuItemId !== menuItemId; });
        if (l) l.quantity++; else draft.lines.push({ key: ++lineSeq, menuItemId: menuItemId, quantity: 1, note: '', noteOpen: false });
        flashId = menuItemId;
        renderKeepScroll();
    }

    async function setStatus(id, status) {
        try {
            const o = await T.api.patch('/api/orders/' + id + '/status', { status: status });
            if (o) receiveOrder(o);
        } catch (e) {
            toast(e.message || 'Failed', 'danger', 4000);
            // The order may have changed under us (409), so show its real status.
            try { receiveOrder(await T.api.get('/api/orders/' + id)); } catch (_) { /* the next reload catches up */ }
        }
        refresh();
    }

    async function send() {
        const sent = draft;
        // A placed draft keeps its request ID: sending it again would only return the first version.
        if (sent.sending || sent.placed || !sent.lines.length) return;
        sent.sending = true; render();
        let response = null, reason = 'Could not send order';
        try { response = await T.api.post('/api/orders', orderBody(sent)); }
        catch (e) { reason = e.message || reason; }
        // Everything below runs however the request ended. Still `sending` here, so receiveOrder leaves the draft alone.
        if (response) receiveOrder(response);
        sent.sending = false;
        // The order may be stored although the request failed, and its live event can arrive before the failure.
        const stored = response || Array.from(orders.values()).find(function (o) { return o.clientRequestId === sent.clientRequestId; });
        // If the waiter has moved on, `draft` is no longer `sent` and must be left alone.
        const stayed = draft === sent;
        if (!stayed) unsent.push(sent);
        if (stored) settle(sent, stored, true);
        else {
            toast(stayed ? reason : 'Order for ' + tableLabel(sent.tableId) + ' was not sent: ' + reason, 'danger', 5000);
            if (stayed && pruneDraft()) toast(REMOVED_MSG, 'warning', 4000);
        }
        if (draft === sent) render(); else refresh();
    }

    function findUnsent(requestId) { return unsent.find(function (d) { return d.clientRequestId === requestId; }); }

    function openUnsent(requestId) {
        const d = findUnsent(requestId);
        if (!d) return;
        if (!tableById(d.tableId)) { toast('That table no longer exists', 'warning', 4000); return; }
        unsent.splice(unsent.indexOf(d), 1);
        setAside();
        go('table/' + d.tableId + '/new');
        draft = d;
        sheetOpen = true;
        if (pruneDraft()) toast(REMOVED_MSG, 'warning', 4000);
        render();
    }

    function discardUnsent(requestId) {
        const d = findUnsent(requestId);
        if (!d || !confirm('Discard the unsent ' + (d.placed ? 'changes' : 'order') + ' for ' + tableLabel(d.tableId) + '?')) return;
        unsent.splice(unsent.indexOf(d), 1);
        render();
    }

    root.addEventListener('click', function (ev) {
        const b = ev.target.closest('[data-act]');
        if (!b) return;
        const act = b.dataset.act;
        const id = +b.dataset.id, i = +b.dataset.i, key = +b.dataset.key;
        const r = route();
        const line = lineByKey(key);
        if (draft.sending && ['add', 'inc', 'dec', 'line-note', 'order-note', 'item-note'].indexOf(act) >= 0) return;
        switch (act) {
            case 'reload': location.reload(); break;
            case 'open-table': go('table/' + id); break;
            case 'home': go(''); break;
            case 'new-order': setAside(); draft = newDraft(r.id); sheetOpen = false; go('table/' + r.id + '/new'); break;
            case 'serve': setStatus(id, 'Served'); break;
            case 'cancel': if (confirm('Cancel this order?')) setStatus(id, 'Cancelled'); break;
            case 'builder-back':
                // hashchange handler asks for confirmation if the draft is non-empty
                go('table/' + r.id);
                break;
            case 'add': addToDraft(id); break;
            case 'inc': if (line) line.quantity++; renderKeepScroll(); break;
            case 'dec':
                if (line && --line.quantity <= 0) draft.lines.splice(draft.lines.indexOf(line), 1);
                renderKeepScroll(); break;
            case 'line-note': {
                if (!line) break;
                line.noteOpen = true; render();
                const inp = root.querySelector('[data-line-note="' + key + '"]'); if (inp) inp.focus();
                break;
            }
            case 'order-note': {
                sheetOpen = true; renderKeepScroll();
                const ta = document.getElementById('st-order-note'); if (ta) ta.focus();
                break;
            }
            case 'item-note': {
                let last = null;
                draft.lines.forEach(function (l) { if (l.menuItemId === id) last = l; });
                if (!last) break;
                last.noteOpen = true; sheetOpen = true; renderKeepScroll();
                const inp = root.querySelector('[data-line-note="' + last.key + '"]'); if (inp) inp.focus();
                break;
            }
            case 'toggle-sheet': sheetOpen = !sheetOpen; renderKeepScroll(); break;
            case 'send': send(); break;
            case 'open-unsent': openUnsent(b.dataset.req); break;
            case 'discard-unsent': discardUnsent(b.dataset.req); break;
        }
    });

    root.addEventListener('input', function (ev) {
        const t = ev.target;
        if (draft.sending) return;
        if (t.id === 'st-order-note') draft.note = t.value;
        else if (t.dataset.lineNote !== undefined) {
            const l = lineByKey(+t.dataset.lineNote);
            if (l) l.note = t.value;
        }
        else return;
        updateNoteUi();
    });

    root.addEventListener('focusout', function () {
        // Delayed, so a re-render held back while typing does not swallow the tap that ended the typing.
        setTimeout(function () {
            orders.forEach(settlePlaced);
            if (renderPending) refresh();
        }, 250);
    });

    root.addEventListener('keydown', function (ev) {
        const t = ev.target;
        if ((ev.key === 'Enter' || ev.key === ' ') && t.classList && t.classList.contains('st-item')) {
            ev.preventDefault(); addToDraft(+t.dataset.id);
        }
    });

    window.addEventListener('hashchange', function () {
        const r = route();
        // Leaving the builder (back button or hash change) with a non-empty draft: confirm, else restore.
        if (r.name !== 'builder' && lastRoute && lastRoute.name === 'builder' && draft.lines.length && !draft.sending) {
            if (!confirm('Discard this draft order?')) { go('table/' + lastRoute.id + '/new'); return; }
        }
        if (r.name !== 'builder') draft = newDraft(null);
        lastRoute = r;
        render();
        window.scrollTo(0, 0);
    });

    // ---------- live updates ----------
    function announceReady(prev, o) {
        if (o.status !== 'Ready' || (prev && prev.status === 'Ready')) return;
        toast('Table ' + o.tableNumber + ': order ready', 'success', 5000);
        if (navigator.vibrate) { try { navigator.vibrate([200, 100, 200]); } catch (e) { } }
    }

    // Keeps whichever copy of an order is newest, so a slow response cannot overwrite a later change.
    function isOlder(o, than) { return !!than && Date.parse(o.updatedAt) < Date.parse(than.updatedAt); }

    function receiveOrder(o) {
        reloadEvents.forEach(function (since) { since.orders.push(o); });
        const prev = orders.get(o.id);
        if (!isOlder(o, prev)) {
            announceReady(prev, o);
            orders.set(o.id, o);
        }
        settlePlaced(o);
    }

    function onOrder(o) {
        receiveOrder(o);
        if (loaded && route().name !== 'builder') refresh();
    }

    function onTables(ts) {
        tables = ts || [];
        reloadEvents.forEach(function (since) { since.tables = tables; });
        if (loaded) refresh();
    }

    function onMenu(items) {
        menu = items || [];
        reloadEvents.forEach(function (since) { since.menu = menu; });
        const removed = pruneDraft();
        toast(removed ? REMOVED_MSG : 'Menu updated', removed ? 'warning' : 'info', 4000);
        if (loaded) refresh();
    }

    async function reload() {
        const seq = ++reloadSeq;
        const since = { orders: [], tables: null, menu: null };
        reloadEvents.add(since);
        try {
            const res = await Promise.all([T.api.get('/api/tables'), T.api.get('/api/menu'), T.api.get('/api/orders')]);
            if (seq < appliedSeq) return; // a later reload has already been applied
            appliedSeq = seq;
            // Whatever arrived while we were waiting goes on top of the response.
            tables = since.tables || res[0] || [];
            menu = since.menu || res[1] || [];
            const next = new Map((res[2] || []).map(function (o) { return [o.id, o]; }));
            since.orders.forEach(function (o) { if (!isOlder(o, next.get(o.id))) next.set(o.id, o); });
            if (loaded) next.forEach(function (o) { announceReady(orders.get(o.id), o); });
            orders = next;
            orders.forEach(settlePlaced);
            if (pruneDraft()) toast(REMOVED_MSG, 'warning', 4000);
            loaded = true; loadError = null;
        } catch (e) {
            if (!loaded) loadError = 'Could not load data: ' + e.message;
        } finally {
            reloadEvents.delete(since);
        }
        lastRoute = lastRoute || route();
        refresh();
    }

    T.connectHub({
        OrderCreated: onOrder,
        OrderUpdated: onOrder,
        TablesChanged: onTables,
        MenuChanged: onMenu,
        onStatus: function (s) {
            conn = s;
            // Events sent before this connection (including the very first one) were missed.
            if (s === 'connected') reload();
            const dot = root.querySelector('.st-conn');
            if (dot) { dot.className = 'st-conn ' + s; dot.title = s; }
        }
    });
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') reload();
    });
    setInterval(reload, 10 * 60 * 1000);

    reload();
})();
