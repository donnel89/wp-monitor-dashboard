/* AI Sales Rep widget: behavior sensors, proactive peek, chat panel. No dependencies. */
(function () {
	'use strict';

	var C = window.AISR_CONFIG;
	if (!C || window.__aisrLoaded) return;
	window.__aisrLoaded = true;

	/* ---------- storage (always guarded: private mode, blocked storage) ---------- */
	function store(kind) {
		try { var s = window[kind]; var k = '__aisr_t'; s.setItem(k, '1'); s.removeItem(k); return s; } catch (e) { return null; }
	}
	var SS = store('sessionStorage');
	// Remembering a visitor between visits needs consent: the WP Consent API in extended mode, or the site's cookie banner (Cookie Notice).
	var hasConsent = (C.privacyMode === 'extended' && typeof window.wp_has_consent === 'function' && window.wp_has_consent('preferences'))
		|| /(?:^|; )cookie_notice_accepted=true/.test(document.cookie);
	var LS = hasConsent ? store('localStorage') : null;
	// Test mode (only shop managers see the chat): forget the visit on every page load, so each
	// trigger can be tried again without opening a new tab. Live visitors keep the normal rules.
	if (C.testMode || /[?&]aisr_debug=1/.test(location.search)) { // Also when checking with ?aisr_debug=1: every load is a fresh visit.
		[SS, LS].forEach(function (s) {
			try { if (s) Object.keys(s).filter(function (k) { return k.indexOf('aisr_') === 0 && ['aisr_pages', 'aisr_viewed', 'aisr_policy_seen', 'aisr_added'].indexOf(k) === -1; }).forEach(function (k) { s.removeItem(k); }); } catch (e) { /* ignore */ }
		});
	}
	// 'Every page load is a new visitor' (a store setting for a testing period): forget the proactive message and its
	// dismissal on each load, but keep a conversation that already started.
	if (C.freshVisits && SS) { try { SS.removeItem('aisr_proactive'); SS.removeItem('aisr_dismissed'); } catch (e) { /* ignore */ } }
	function get(s, k, d) { try { var v = s && s.getItem('aisr_' + k); return v === null || v === undefined ? d : JSON.parse(v); } catch (e) { return d; } }
	function set(s, k, v) { try { s && s.setItem('aisr_' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } }

	function cookie(name) {
		var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
		return m ? decodeURIComponent(m[1]) : '';
	}
	function setCookie(name, value, days) {
		var c = name + '=' + encodeURIComponent(value) + '; path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
		if (days) c += '; max-age=' + days * 86400;
		document.cookie = c;
	}
	function rid() { return Math.random().toString(36).slice(2) + Date.now().toString(36); }

	/* ---------- visit state ---------- */
	var visitor = get(LS, 'visitor') || get(SS, 'visitor');
	if (!visitor) { visitor = rid(); set(SS, 'visitor', visitor); set(LS, 'visitor', visitor); }

	var grp = cookie('aisr_grp');
	// Managers, and anyone checking the bot with ?aisr_debug=1, are never put in the control group.
	if (C.testMode || C.isManager || C.freshVisits || /[?&]aisr_debug=1/.test(location.search)) grp = 'test';
	if (grp !== 'test' && grp !== 'control') {
		grp = Math.random() * 100 < (C.controlPct || 0) ? 'control' : 'test';
	}
	setCookie('aisr_grp', grp, hasConsent ? 30 : 0);

	var page = C.page || { type: 'other', product_id: 0 };

	// Diagnostics: add ?aisr_debug=1 to any page to see why a trigger did or did not show (works on phones).
	var DEBUG = /[?&]aisr_debug=1/.test(location.search);
	var dbgBox = null;
	function dbg(msg) {
		if (!DEBUG) return;
		if (!dbgBox) {
			dbgBox = document.createElement('div');
			dbgBox.style.cssText = 'position:fixed;top:8px;left:8px;z-index:2147483647;max-width:300px;max-height:45vh;overflow:auto;background:rgba(0,0,0,.82);color:#fff;font:12px/1.4 monospace;padding:8px;border-radius:8px;direction:ltr;text-align:left;white-space:pre-wrap';
			document.body.appendChild(dbgBox);
		}
		var t = new Date(); dbgBox.textContent += ('0' + t.getSeconds()).slice(-2) + 's ' + msg + '\n';
		dbgBox.scrollTop = dbgBox.scrollHeight;
	}
	var pages = (get(SS, 'pages', 0) || 0) + 1;
	set(SS, 'pages', pages);
	var viewed = get(SS, 'viewed', []);
	if (page.product_id && viewed.indexOf(page.product_id) === -1) { viewed.push(page.product_id); set(SS, 'viewed', viewed.slice(-6)); }

	var prevVisitProduct = get(LS, 'last_product', null);
	if (page.product_id && LS) set(LS, 'last_product', { id: page.product_id, name: C.productName, t: Date.now() });

	var convId = get(SS, 'conv', '');
	var history = get(SS, 'hist', []);
	var pendingOpener = null;

	/* ---------- API ---------- */
	function pageCtx() {
		return { type: page.type, product_id: page.product_id, title: page.title, order_items: page.order_items || '', category: page.category || '', workshop: !!page.workshop, viewed: viewed.filter(function (id) { return id !== page.product_id; }) };
	}
	function post(path, body) {
		var h = { 'Content-Type': 'application/json' };
		if (C.restNonce) h['X-WP-Nonce'] = C.restNonce;
		return fetch(C.rest + path, {
			method: 'POST', credentials: 'same-origin',
			headers: h,
			body: JSON.stringify(body)
		}).then(function (r) { if (!r.ok) throw r; return r.json(); });
	}
	function track(type, extra) {
		var body = { type: type, visitor: visitor, grp: grp, page: pageCtx(), conversation_id: convId };
		for (var k in extra || {}) body[k] = extra[k];
		post('/event', body).catch(function () { /* analytics only */ });
	}
	if (!get(SS, 'visit_logged', false)) { set(SS, 'visit_logged', true); track('visit'); }

	// Pages are often served from a full-page cache, so the nonce printed in the HTML can be stale.
	// Get a fresh one from the cart endpoint before the first cart action.
	var storeNonce = C.storeNonce, nonceReady = null;
	function freshNonce() {
		if (!nonceReady) {
			nonceReady = fetch(C.storeApi + '/cart', { credentials: 'same-origin' }).then(function (r) {
				var n = r.headers.get('Nonce'); if (n) storeNonce = n;
			}).catch(function () { /* keep the printed nonce */ });
		}
		return nonceReady;
	}
	function storeApi(path, body) {
		return freshNonce().then(function () { return fetch(C.storeApi + path, {
			method: 'POST', credentials: 'same-origin',
			headers: { 'Content-Type': 'application/json', 'Nonce': storeNonce },
			body: JSON.stringify(body)
		}); }).then(function (r) {
			var n = r.headers.get('Nonce'); if (n) storeNonce = n;
			return r.json().then(function (j) { if (!r.ok) throw j; return j; });
		});
	}
	// Adds through WooCommerce's own add-to-cart, with the product page's option fields, so required choices pass validation.
	function wcAjaxAdd(a) {
		var fd = new URLSearchParams();
		fd.append('product_id', a.id); fd.append('quantity', a.qty || 1);
		if (a.groups) fd.append('wapf_field_groups', a.groups);
		Object.keys(a.attrs || {}).forEach(function (k) { if (a.attrs[k]) fd.append(k, a.attrs[k]); });
		Object.keys(a.fields || {}).forEach(function (k) {
			var v = a.fields[k];
			if (Array.isArray(v)) v.forEach(function (x) { fd.append('wapf[field_' + k + '][]', x); });
			else fd.append('wapf[field_' + k + ']', v);
		});
		return fetch(C.wcAjax.replace('%%endpoint%%', 'add_to_cart'), {
			method: 'POST', credentials: 'same-origin',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: fd.toString()
		}).then(function (r) { return r.json(); }).then(function (j) {
			if (!j || j.error) throw j;
			try { if (window.jQuery && j.fragments) window.jQuery(document.body).trigger('added_to_cart', [j.fragments, j.cart_hash]); } catch (e) { /* ignore */ }
			return j;
		});
	}
	// The live cart (pages are cached, so totals never come from the HTML): cb(gap to free shipping, subtotal).
	function cartGap(cb) {
		if (!C.freeShipMin) return;
		fetch(C.storeApi + '/cart', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (cart) {
			var t = cart && cart.totals; if (!t) return;
			var unit = Math.pow(10, t.currency_minor_unit || 0);
			var sub = (parseInt(t.total_items, 10) + parseInt(t.total_items_tax || 0, 10)) / unit;
			cb(Math.ceil(C.freeShipMin - sub), sub);
		}).catch(function () { /* ignore */ });
	}
	// After something was added from the chat: say once how much is missing for free shipping (a template, no AI cost).
	function freeShipNudgeSoon() {
		if (!C.freeShipMin || !C.freeShipGap || get(SS, 'fs_nudged', false)) return;
		setTimeout(function () {
			if (busy) return;
			cartGap(function (gap, sub) {
				if (!(sub > 0 && gap > 0 && gap <= freeShipWindow()) || get(SS, 'fs_nudged', false)) return;
				set(SS, 'fs_nudged', true);
				bubble('bot', 'חסרים לכם עוד ' + gap + ' ₪ למשלוח חינם 🙂 רוצים שאציע משהו שמשתלב עם מה שבחרתם?');
				setChips(['מה להוסיף למשלוח חינם?', 'לא תודה']);
				track('shown', { trigger: 'freeship_gap' });
			});
		}, 1400);
	}
	function refreshMiniCart() {
		try { if (window.jQuery) window.jQuery(document.body).trigger('wc_fragment_refresh'); } catch (e) { /* ignore */ }
		try { document.body.dispatchEvent(new CustomEvent('wc-blocks_added_to_cart')); } catch (e) { /* ignore */ }
	}

	/* ---------- DOM ---------- */
	function el(tag, cls, text) {
		var e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text !== undefined && text !== null) e.textContent = text;
		return e;
	}
	var isMobile = window.matchMedia('(max-width: 640px)').matches;
	var root = el('div', 'aisr-root aisr-' + (C.position === 'right' ? 'right' : 'left'));
	root.setAttribute('dir', document.documentElement.getAttribute('dir') || 'rtl');
	root.style.setProperty('--aisr-color', C.color || '#2563eb');
	root.style.setProperty('--aisr-bottom', (C.bottomOffset || 20) + 'px');

	function avatar() {
		var a = el('span', 'aisr-avatar');
		if (C.persona.avatar) { var img = el('img'); img.src = C.persona.avatar; img.alt = ''; a.appendChild(img); }
		else a.textContent = (C.persona.name || '?').charAt(0);
		return a;
	}

	var launcher = el('button', 'aisr-launcher');
	launcher.type = 'button';
	launcher.setAttribute('aria-label', 'פתיחת צ\'אט עם ' + C.persona.name);
	launcher.appendChild(avatar());
	var dot = el('span', 'aisr-dot'); launcher.appendChild(dot);

	var peek = el('div', 'aisr-peek'); peek.hidden = true;
	var peekText = el('div', 'aisr-peek-text');
	var peekClose = el('button', 'aisr-peek-close', '×'); peekClose.type = 'button'; peekClose.setAttribute('aria-label', 'סגירה');
	peek.appendChild(peekClose); peek.appendChild(peekText);

	var panel = el('div', 'aisr-panel'); panel.hidden = true;
	panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'צ\'אט עם ' + C.persona.name);
	var head = el('div', 'aisr-head');
	var who = el('div', 'aisr-who');
	who.appendChild(el('strong', null, C.persona.name));
	who.appendChild(el('span', null, (C.persona.role || 'עוזר דיגיטלי') + ' · מבוסס AI'));
	var close = el('button', 'aisr-close', '×'); close.type = 'button'; close.setAttribute('aria-label', 'סגירת הצ\'אט');
	var UI = C.ui || {}, W = C.welcome || {};
	var menuBtn = el('button', 'aisr-hbtn'); menuBtn.type = 'button';
	menuBtn.setAttribute('aria-label', 'תפריט'); menuBtn.setAttribute('aria-haspopup', 'true'); menuBtn.setAttribute('aria-expanded', 'false');
	menuBtn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="5" cy="12" r="2" fill="currentColor"/><circle cx="12" cy="12" r="2" fill="currentColor"/><circle cx="19" cy="12" r="2" fill="currentColor"/></svg>';
	var dockBtn = el('button', 'aisr-hbtn'); dockBtn.type = 'button'; dockBtn.setAttribute('aria-label', 'פתיחה כפאנל בצד המסך');
	dockBtn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M4 5h16v14H4zM15 5v14"/></svg>';
	head.appendChild(avatar()); head.appendChild(who); head.appendChild(menuBtn);
	if (!isMobile) head.appendChild(dockBtn);
	head.appendChild(close);
	var menu = el('div', 'aisr-menu'); menu.hidden = true; menu.setAttribute('role', 'menu');
	var log = el('div', 'aisr-log'); log.setAttribute('aria-live', 'polite');
	var chips = el('div', 'aisr-chips');
	var form = el('form', 'aisr-form');
	var input = el('input', 'aisr-input');
	input.type = 'text'; input.maxLength = 600; input.placeholder = 'כתבו הודעה…'; input.setAttribute('aria-label', 'הודעה');
	input.setAttribute('enterkeyhint', 'send');
	var send = el('button', 'aisr-send'); send.type = 'submit'; send.setAttribute('aria-label', 'שליחה');
	send.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3 10l12 2-12 2z"/></svg>';
	// A photo of the shopper's table or kitchen: resized here, then the bot recommends matching pieces.
	var attach = el('button', 'aisr-attach'); attach.type = 'button'; attach.setAttribute('aria-label', 'שליחת תמונה');
	attach.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M9 3 7.2 5H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3.2L15 3H9zm3 5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9z"/></svg>';
	var fileIn = el('input'); fileIn.type = 'file'; fileIn.accept = 'image/*'; fileIn.hidden = true;
	attach.addEventListener('click', function () { fileIn.click(); });
	fileIn.addEventListener('change', function () {
		var f = fileIn.files && fileIn.files[0]; fileIn.value = '';
		if (!f || busy) return;
		var img = new Image(), url = URL.createObjectURL(f);
		img.onload = function () {
			var max = 1024, w = img.width, h = img.height, k = Math.min(1, max / Math.max(w, h));
			var cv = document.createElement('canvas'); cv.width = Math.round(w * k); cv.height = Math.round(h * k);
			cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(url);
			sendMessage(input.value.trim() || (history.length ? 'הנה תמונה' : 'מה יתאים לזה?'), cv.toDataURL('image/jpeg', 0.8)); // Mid-conversation the photo answers the open question.
		};
		img.src = url;
	});
	form.appendChild(attach); form.appendChild(fileIn);
	// Speaking instead of typing. With a transcription key (UI.record) the button records a voice message and the
	// server turns it into text: that works in every phone browser, iPhone included. Without one, the browser's own
	// speech recognition (Chrome on Android/desktop); on iPhone that never works in a page, so there is no button.
	var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
	var ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
	var canRecord = !!(UI.record && window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.isSecureContext);
	if (UI.voice && (canRecord || (SR && !ios))) {
		var mic = el('button', 'aisr-attach aisr-mic'); mic.type = 'button'; mic.setAttribute('aria-label', 'הקלטת הודעה קולית'); mic.setAttribute('aria-pressed', 'false');
		mic.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-2.1A7 7 0 0 0 19 12h-2z"/></svg>';
		var PH = 'כתבו הודעה…';
		var MIC_SVG = mic.innerHTML, STOP_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>';
		// While recording the button turns into a stop square: tapping it ends the recording and sends it.
		var micOn = function (on) { mic.classList.toggle('on', on); mic.setAttribute('aria-pressed', on ? 'true' : 'false'); mic.setAttribute('aria-label', on ? 'עצירה ושליחה' : 'הקלטת הודעה קולית'); if (canRecord) mic.innerHTML = on ? STOP_SVG : MIC_SVG; };
		var micMsg = function (t) { input.value = ''; input.placeholder = t; setTimeout(function () { if (input.placeholder === t) input.placeholder = PH; }, 4000); };
		if (canRecord) {
			var mr = null, stream = null, chunks = [], t0 = 0, tick = null, cancelled = false;
			var mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].filter(function (m) { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } })[0] || '';
			var release = function () { clearInterval(tick); tick = null; if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; micOn(false); };
			var stopRec = function (cancel) { cancelled = !!cancel; if (mr && mr.state !== 'inactive') { try { mr.stop(); } catch (e) { release(); } } else release(); };
			var upload = function (blob) {
				input.value = ''; input.placeholder = 'מתמללת את ההקלטה…'; mic.disabled = true;
				var h = { 'Content-Type': blob.type || mime || 'audio/webm' };
				if (C.restNonce) h['X-WP-Nonce'] = C.restNonce;
				fetch(C.rest + '/voice', { method: 'POST', credentials: 'same-origin', headers: h, body: blob })
					.then(function (r) { if (!r.ok) throw r; return r.json(); })
					.then(function (d) {
						mic.disabled = false; input.placeholder = PH;
						var t = (d && d.text || '').trim();
						if (!t) { micMsg('לא שמעתי. נסו שוב או כתבו'); return; }
						input.value = t; track('clicked', { trigger: 'voice' }); sendMessage(t);
					})
					.catch(function (r) { mic.disabled = false; micMsg(r && r.status === 429 ? 'הרבה הקלטות. אפשר להקליד' : 'ההקלטה לא נשלחה. נסו שוב או כתבו'); });
			};
			mic.addEventListener('click', function () {
				if (mr && mr.state === 'recording') { stopRec(false); return; }
				if (busy || mic.disabled) return;
				cancelled = false;
				navigator.mediaDevices.getUserMedia({ audio: true }).then(function (st) {
					stream = st; chunks = [];
					try { mr = mime ? new MediaRecorder(st, { mimeType: mime }) : new MediaRecorder(st); } catch (e) { release(); micMsg('אין גישה למיקרופון. אפשר להקליד'); return; }
					mr.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
					mr.onstop = function () {
						var dur = Date.now() - t0, type = (mr && mr.mimeType) || mime || 'audio/webm';
						release(); mr = null;
						if (cancelled) { input.placeholder = PH; return; }
						if (dur < 700 || !chunks.length) { micMsg('ההקלטה קצרה מדי'); return; }
						upload(new Blob(chunks, { type: type }));
					};
					mr.start(); t0 = Date.now(); micOn(true);
					var show = function () { var sec = Math.floor((Date.now() - t0) / 1000); input.value = ''; input.placeholder = 'מקליטה… 0:' + (sec < 10 ? '0' : '') + sec + ' ■ לשליחה'; if (sec >= 60) stopRec(false); };
					show(); tick = setInterval(show, 500);
				}).catch(function () { release(); micMsg('אין גישה למיקרופון. אפשר להקליד'); });
			});
			// Closing the chat or leaving the page mid-recording throws the recording away and frees the microphone.
			document.addEventListener('visibilitychange', function () { if (document.hidden && mr) stopRec(true); });
			root.addEventListener('aisr:closed', function () { if (mr) stopRec(true); });
		} else {
			var rec = null, heard = '';
			mic.addEventListener('click', function () {
				if (rec) { rec.stop(); return; }
				if (busy) return;
				try { rec = new SR(); } catch (e) { rec = null; return; }
				var before = input.value.trim(); heard = '';
				rec.lang = 'he-IL'; rec.interimResults = true; rec.continuous = false;
				rec.onresult = function (ev) { var t = ''; for (var i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript; heard = t; input.value = (before ? before + ' ' : '') + t; };
				rec.onerror = function (ev) { if (ev.error !== 'no-speech' && ev.error !== 'aborted') { heard = ''; micMsg('אין גישה למיקרופון. אפשר להקליד'); } };
				rec.onend = function () {
					rec = null; micOn(false);
					if (input.placeholder === 'דברו עכשיו…') input.placeholder = PH;
					if (heard.trim()) { track('clicked', { trigger: 'voice' }); sendMessage(input.value); }
				};
				micOn(true); input.placeholder = 'דברו עכשיו…';
				try { rec.start(); } catch (e) { rec = null; micOn(false); input.placeholder = PH; }
			});
		}
		form.appendChild(mic);
	}
	form.appendChild(input); form.appendChild(send);
	var foot = el('div', 'aisr-foot');
	if (C.privacyUrl) { var pl = el('a', null, 'פרטיות'); pl.href = C.privacyUrl; pl.target = '_blank'; pl.rel = 'noopener'; foot.appendChild(pl); }
	if (C.credit) {
		var cr = C.creditUrl ? el('a', null, C.credit) : el('span', null, C.credit);
		if (C.creditUrl) { cr.href = C.creditUrl; cr.target = '_blank'; cr.rel = 'noopener'; }
		foot.appendChild(cr);
	}
	panel.appendChild(head); panel.appendChild(menu); panel.appendChild(log); panel.appendChild(chips); panel.appendChild(form); panel.appendChild(foot);

	// "What are you looking for today?": a question box next to the button that opens the chat with the answer.
	// Not for the control group (it is a nudge too), on phones only on the home and category pages.
	var sbar = null, sbarOk = !!UI.searchbar && grp !== 'control' && (!isMobile || page.type === 'home' || page.type === 'category') && !get(SS, 'sbar_x', false), sbarReady = false;
	if (sbarOk) {
		sbar = el('form', 'aisr-sbar'); sbar.hidden = true;
		if (W.promo && W.promo.text) {
			var tag = el('button', 'aisr-sbar-tag'); tag.type = 'button';
			tag.appendChild(el('small', null, 'מבצע')); tag.appendChild(el('span', null, W.promo.text));
			tag.addEventListener('click', function () { promoGo(); });
			sbar.appendChild(tag);
		}
		var sx = el('button', 'aisr-sbar-x', '×'); sx.type = 'button'; sx.setAttribute('aria-label', 'הסתרת שורת החיפוש');
		var si = el('input', 'aisr-sbar-in'); si.type = 'text'; si.maxLength = 200; si.placeholder = 'מה אתם מחפשים היום?';
		si.setAttribute('aria-label', 'שאלה ל' + C.persona.name); si.setAttribute('enterkeyhint', 'send');
		var sg = el('button', 'aisr-sbar-go'); sg.type = 'submit'; sg.setAttribute('aria-label', 'שליחה'); sg.innerHTML = send.innerHTML;
		var srow = el('div', 'aisr-sbar-row'); srow.appendChild(si); srow.appendChild(sg);
		sbar.appendChild(sx); sbar.appendChild(srow);
		sx.addEventListener('click', function () { set(SS, 'sbar_x', true); sbarOk = false; updateBar(); track('dismissed', { trigger: 'searchbar' }); });
		sbar.addEventListener('submit', function (e) {
			e.preventDefault();
			var q = si.value.trim(); if (!q) { si.focus(); return; }
			si.value = ''; track('clicked', { trigger: 'searchbar' });
			openPanel(false); sendMessage(q);
		});
		setTimeout(function () { sbarReady = true; updateBar(); }, 2500);
	}
	function updateBar() { if (sbar) sbar.hidden = !sbarOk || !sbarReady || !panel.hidden || !peek.hidden || !!get(SS, 'muted', false); }
	// The sale: a link when the store set one, otherwise the bot shows what is on sale.
	function promoGo() {
		track('clicked', { trigger: 'promo' });
		if (W.promo.url) { location.href = W.promo.url; return; }
		if (panel.hidden) openPanel(false);
		sendMessage('הראו לי את המבצע: ' + W.promo.text);
	}

	root.appendChild(panel); root.appendChild(peek); if (sbar) root.appendChild(sbar); root.appendChild(launcher);
	document.body.appendChild(root);

	/* ---------- rendering ---------- */
	function cleanText(t) { return String(t || '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#+\s*/gm, ''); }
	function renderText(node, text) {
		var parts = cleanText(text).split(/(https?:\/\/[^\s]+)/g);
		parts.forEach(function (p) {
			if (/^https?:\/\//.test(p)) { var a = el('a', null, p); a.href = p; a.target = '_blank'; a.rel = 'noopener nofollow'; node.appendChild(a); }
			else node.appendChild(document.createTextNode(p));
		});
	}
	function scrollDown() { log.scrollTop = log.scrollHeight; }
	function bubble(role, text, save) {
		var b = el('div', 'aisr-msg aisr-' + role);
		renderText(b, text);
		log.appendChild(b); scrollDown();
		if (save !== false) { history.push({ r: role, t: text }); set(SS, 'hist', history.slice(-40)); }
		return b;
	}
	function typing() { var t = el('div', 'aisr-msg aisr-bot aisr-typing'); t.innerHTML = '<i></i><i></i><i></i>'; t.setAttribute('aria-label', C.persona.name + ' מקלידה'); log.appendChild(t); scrollDown(); return t; }
	function setChips(list) {
		chips.innerHTML = '';
		(list || []).forEach(function (txt) {
			var c = el('button', 'aisr-chip', txt); c.type = 'button';
			c.addEventListener('click', function () { if (/^📷/.test(txt)) { fileIn.click(); return; } sendMessage(txt); }); // The photo chip opens the camera.
			chips.appendChild(c);
		});
	}
	function card(p) {
		var c = el('div', 'aisr-card');
		var img = el('img'); img.src = p.image; img.alt = ''; img.loading = 'lazy'; c.appendChild(img);
		var body = el('div', 'aisr-card-body');
		var name = el('a', 'aisr-card-name', p.name); name.href = p.url;
		name.addEventListener('click', function () { track('clicked', { trigger: 'card' }); });
		body.appendChild(name);
		body.appendChild(el('div', 'aisr-card-price', p.made_to_order ? p.price + ' · בהזמנה מראש' : p.price));
		if (holidayOn() && p.in_stock && !p.made_to_order && !p.workshop) body.appendChild(el('div', 'aisr-card-note', 'מגיע לפני ' + C.holiday.name + ' · בהזמנה עד ' + C.holiday.deadlineText));
		var btn = el('button', 'aisr-card-btn'); btn.type = 'button';
		if (p.simple && p.in_stock) {
			btn.textContent = 'הוספה לסל';
			btn.addEventListener('click', function () {
				btn.disabled = true; btn.textContent = 'מוסיף…';
				storeApi('/cart/add-item', { id: p.id, quantity: 1 }).then(function () {
					btn.textContent = 'נוסף לסל ✓'; refreshMiniCart(); freeShipNudgeSoon(); track('add_to_cart', { trigger: 'card' }); setChips(['מה מתאים לזה?']);
				}).catch(function () { btn.disabled = false; btn.textContent = 'לעמוד המוצר'; btn.onclick = function () { location.href = p.url; }; });
			});
		} else {
			btn.textContent = p.in_stock && !p.workshop ? 'לבחירת צבע ואפשרויות' : 'לעמוד המוצר';
			btn.addEventListener('click', function () {
				track('clicked', { trigger: 'card' });
				if (p.in_stock && !p.workshop && !busy) { sendMessage('אני רוצה לבחור צבע ואפשרויות ל' + p.name); return; }
				location.href = p.url;
			});
		}
		body.appendChild(btn);
		c.appendChild(body);
		return c;
	}
	// A recommended product, as a card in a row the shopper swipes: photos, sale badge, add or choose options, similar items.
	var isTouch = window.matchMedia('(hover: none)').matches;
	function pcard(p) {
		var c = el('div', 'aisr-pcard');
		var media = el('div', 'aisr-pc-media'), strip = el('div', 'aisr-pc-strip');
		strip.setAttribute('dir', 'ltr');
		var imgs = (p.images && p.images.length ? p.images : [p.image]).slice(0, 4);
		imgs.forEach(function (src) { var i = el('img'); i.src = src; i.alt = ''; i.loading = 'lazy'; strip.appendChild(i); });
		media.appendChild(strip);
		if (imgs.length > 1) {
			var dots = el('div', 'aisr-pc-dots');
			imgs.forEach(function (x, ix) { dots.appendChild(el('i', ix ? '' : 'on')); });
			media.appendChild(dots);
			strip.addEventListener('scroll', function () {
				var ix = Math.round(strip.scrollLeft / Math.max(1, strip.clientWidth));
				[].forEach.call(dots.children, function (d, j) { d.className = j === ix ? 'on' : ''; });
			}, { passive: true });
		}
		// A mouse cannot swipe: a click shows the next photo. On a phone a tap opens the product.
		strip.addEventListener('click', function () {
			if (isTouch || imgs.length < 2) { track('clicked', { trigger: 'card' }); location.href = p.url; return; }
			var ix = Math.round(strip.scrollLeft / strip.clientWidth) + 1;
			strip.scrollTo({ left: (ix >= imgs.length ? 0 : ix) * strip.clientWidth, behavior: 'smooth' });
		});
		if (p.pct) media.appendChild(el('span', 'aisr-pc-badge', p.pct + '% הנחה'));
		c.appendChild(media);
		var body = el('div', 'aisr-pc-body');
		var name = el('a', 'aisr-pc-name', p.name); name.href = p.url;
		name.addEventListener('click', function () { track('clicked', { trigger: 'card' }); });
		body.appendChild(name);
		var pr = el('div', 'aisr-pc-price');
		if (p.now) {
			pr.appendChild(el('span', 'aisr-pc-now', (p.from ? 'החל מ-' : '') + p.now));
			if (p.was) pr.appendChild(el('s', 'aisr-pc-was', p.was));
		} else pr.textContent = p.price;
		body.appendChild(pr);
		if (p.made_to_order) body.appendChild(el('div', 'aisr-card-note', 'בהזמנה מראש'));
		if (holidayOn() && p.in_stock && !p.made_to_order && !p.workshop) body.appendChild(el('div', 'aisr-card-note', 'מגיע לפני ' + C.holiday.name + ' · בהזמנה עד ' + C.holiday.deadlineText));
		var btn = el('button', 'aisr-btn aisr-pc-go'); btn.type = 'button';
		if (p.simple && p.in_stock) {
			btn.textContent = 'הוספה לסל';
			btn.addEventListener('click', function () {
				btn.disabled = true; btn.textContent = 'מוסיף…';
				storeApi('/cart/add-item', { id: p.id, quantity: 1 }).then(function () {
					btn.textContent = 'נוסף לסל ✓'; refreshMiniCart(); freeShipNudgeSoon(); track('add_to_cart', { trigger: 'card' }); set(SS, 'added', true); setChips(['מה מתאים לזה?']);
				}).catch(function () { btn.disabled = false; btn.textContent = 'לעמוד המוצר'; btn.onclick = function () { location.href = p.url; }; });
			});
		} else if (p.options || (p.in_stock && !p.workshop)) {
			btn.textContent = 'בחירת אפשרויות';
			btn.addEventListener('click', function () { openSheet(p, btn); });
		} else {
			btn.textContent = p.workshop ? 'לפרטי הסדנה' : 'לעמוד המוצר';
			btn.addEventListener('click', function () { track('clicked', { trigger: 'card' }); location.href = p.url; });
		}
		body.appendChild(btn);
		if (!p.workshop) {
			var sim = el('button', 'aisr-pc-sim', 'פריטים דומים'); sim.type = 'button';
			sim.addEventListener('click', function () { if (!busy) { track('clicked', { trigger: 'similar' }); sendMessage('תראו לי פריטים דומים ל' + p.name); } });
			body.appendChild(sim);
		}
		c.appendChild(body);
		return c;
	}
	function cardRow(list) {
		var row = el('div', 'aisr-cards' + (list.length === 1 ? ' aisr-one' : ''));
		list.forEach(function (p) { row.appendChild(pcard(p)); });
		return row;
	}
	// Choosing options from a card: a sheet over the chat with the choices, quantity and add to cart.
	var sheetOpen = false;
	function openSheet(p, btn) {
		if (sheetOpen) return;
		btn.disabled = true;
		track('clicked', { trigger: 'sheet' });
		post('/sheet', { product_id: p.id }).then(function (s) {
			btn.disabled = false;
			if (!(s.attrs || []).length && !(s.fields || []).length) { location.href = p.url; return; }
			showSheet(s, p);
		}).catch(function () { btn.disabled = false; if (!busy) sendMessage('אני רוצה לבחור צבע ואפשרויות ל' + p.name); });
	}
	function showSheet(s, p) {
		var back = el('div', 'aisr-sheet-back'), sh = el('div', 'aisr-sheet');
		sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-label', 'בחירת אפשרויות ל' + s.name);
		var x = el('button', 'aisr-sheet-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'סגירה');
		function done() { back.remove(); sheetOpen = false; }
		x.addEventListener('click', done);
		back.addEventListener('click', function (e) { if (e.target === back) done(); });
		sh.appendChild(x);
		sh.appendChild(picker(s, { cart: true, url: s.url || p.url, onAdded: function (summary) {
			done();
			var w = el('div', 'aisr-action');
			w.appendChild(el('div', 'aisr-added', '✓ נוסף לסל: ' + s.name + (summary ? ' · ' + summary : '')));
			if (C.cartUrl) { var g = el('a', 'aisr-btn', 'למעבר לתשלום'); g.href = C.cartUrl; w.appendChild(g); }
			log.appendChild(w); scrollDown(); setChips(['מה מתאים לזה?']);
		} }));
		back.appendChild(sh); panel.appendChild(back); sheetOpen = true;
	}
	// Days from today (the shopper's clock) to the holiday's order-by date; cached pages may be a day old.
	function todayStr() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
	function holidayOn() { var h = C.holiday; return !!(h && h.deadline && todayStr() <= h.deadline); }
	function deadlineSoon() { return holidayOn() && (Date.parse(C.holiday.deadline) - Date.parse(todayStr())) / 864e5 <= 4; }
	// One tap sends the recommendation to the studio's WhatsApp: the shopper keeps it in their chat, the studio sees the lead.
	function saveWa(items) {
		var lines = (items || []).filter(function (p) { return p && p.url; }).map(function (p) { var u = p.url; try { u = decodeURI(u); } catch (e) { /* keep encoded */ } return '• ' + p.name + ' – ' + u; });
		if (!C.whatsapp || !lines.length) return null;
		var a = el('a', 'aisr-save-wa', 'לשמור בוואטסאפ');
		a.href = 'https://wa.me/' + C.whatsapp + '?text=' + encodeURIComponent('היי, שמרתי מהצ׳אט באתר:\n' + lines.join('\n'));
		a.target = '_blank'; a.rel = 'noopener';
		a.addEventListener('click', function () { track('clicked', { trigger: 'save_whatsapp' }); });
		return a;
	}
	// Phone for something the shopper wants, with an unchecked marketing consent box.
	function phoneCard(a) {
		var wrap = el('div', 'aisr-action'), box = el('form', 'aisr-phone');
		box.appendChild(el('div', 'aisr-phone-title', a.title));
		var name = el('input', 'aisr-pk-text'); name.type = 'text'; name.placeholder = 'שם (לא חובה)'; name.autocomplete = 'given-name'; name.maxLength = 40;
		var tel = el('input', 'aisr-pk-text'); tel.type = 'tel'; tel.inputMode = 'tel'; tel.placeholder = 'מספר טלפון'; tel.autocomplete = 'tel'; tel.required = true; tel.maxLength = 16; tel.dir = 'ltr';
		box.appendChild(name); box.appendChild(tel);
		var lab = el('label', 'aisr-phone-consent'), cb = el('input'); cb.type = 'checkbox';
		lab.appendChild(cb); lab.appendChild(el('span', null, a.consent)); box.appendChild(lab);
		var err = el('div', 'aisr-phone-err', ''); box.appendChild(err);
		var b = el('button', 'aisr-btn aisr-pk-go', 'שליחה'); b.type = 'submit'; box.appendChild(b);
		box.addEventListener('submit', function (e) {
			e.preventDefault();
			var digits = tel.value.replace(/\D/g, '');
			if (!/^(05\d{8}|0[2-9]\d{7}|9725\d{8}|972[2-9]\d{7})$/.test(digits)) { err.textContent = 'נראה שהמספר לא מלא. אפשר לבדוק?'; return; }
			b.disabled = true; b.textContent = 'שולח…'; err.textContent = '';
			post('/lead', { conversation_id: convId, visitor: visitor, phone: tel.value, name: name.value, marketing: cb.checked ? 1 : 0, reason: a.reason, product_ids: a.product_ids || [], occasion: a.occasion || '', date: a.date || '', url: location.href }).then(function (r) {
				box.innerHTML = ''; box.appendChild(el('div', 'aisr-phone-done', '✓ ' + (r.message || 'נשמר.')));
				track('clicked', { trigger: 'phone_' + a.reason });
			}).catch(function () { b.disabled = false; b.textContent = 'שליחה'; err.textContent = 'לא הצלחנו לשמור. אפשר לנסות שוב.'; });
		});
		wrap.appendChild(box);
		return wrap;
	}
	// One smart add-on under the add-to-cart confirmation, added in one tap.
	function addonCard(p, onAdded, onTouch) {
		var box = el('div', 'aisr-addon');
		box.appendChild(el('div', 'aisr-addon-title', 'מתאים לזה'));
		var row = el('div', 'aisr-addon-row');
		var img = el('img'); img.src = p.image; img.alt = ''; img.loading = 'lazy'; row.appendChild(img);
		var info = el('div', 'aisr-addon-info');
		var nm = el('a', 'aisr-addon-name', p.name); nm.href = p.url; info.appendChild(nm);
		info.appendChild(el('div', 'aisr-addon-why', p.reason + (p.made_to_order ? ' · בהזמנה מראש' : '')));
		row.appendChild(info); box.appendChild(row);
		var b = el('button', 'aisr-btn aisr-addon-btn', 'להוסיף גם · ' + p.price); b.type = 'button';
		b.addEventListener('click', function () {
			b.disabled = true; b.textContent = 'מוסיף…';
			storeApi('/cart/add-item', { id: p.id, quantity: 1 }).then(function () {
				b.textContent = 'נוסף לסל ✓'; refreshMiniCart(); freeShipNudgeSoon(); track('add_to_cart', { trigger: 'addon' }); onAdded();
			}).catch(function () { b.disabled = false; b.textContent = 'לעמוד המוצר'; b.onclick = function () { location.href = p.url; }; });
		});
		box.appendChild(b);
		box.addEventListener('pointerdown', function (e) { if (e.target !== b) onTouch(); });
		return box;
	}
	// Choose color, size and option fields in the chat; the choice goes back to the bot as a message.
	function picker(s, mode) {
		mode = mode || {};
		var qty = 1;
		var wrap = el('div', 'aisr-action'), box = el('div', 'aisr-picker');
		var top = el('div', 'aisr-pk-top'), im = el('img'); im.src = s.image; im.alt = ''; top.appendChild(im);
		var tt = el('div', 'aisr-pk-title'); tt.appendChild(el('div', 'aisr-pk-name', s.name));
		var pr = el('div', 'aisr-pk-price', s.price + (s.mto ? ' · בהזמנה מראש' : '')); tt.appendChild(pr);
		top.appendChild(tt); box.appendChild(top);
		var pre = s.pre || {}, sel = {}, fsel = {};
		(s.attrs || []).forEach(function (at) { sel[at.key] = pre[at.key] || (at.options.length === 1 ? at.options[0].value : ''); });
		(s.fields || []).forEach(function (f) { var v = pre[f.id]; fsel[f.id] = f.choices ? (v ? [].concat(v) : []) : (v || ''); });
		function matches(v, skip) { return Object.keys(sel).every(function (k) { var x = v.attrs[k]; return k === skip || !sel[k] || !x || x === sel[k]; }); }
		function variation() { if (!(s.attrs || []).length) return null; return (s.variations || []).filter(function (v) { return Object.keys(sel).every(function (k) { var x = v.attrs[k]; return sel[k] && (!x || x === sel[k]); }); })[0] || null; }
		function avail(key, val) { return (s.variations || []).some(function (v) { var x = v.attrs[key]; return v.ok && (!x || x === val) && matches(v, key); }); }
		function clean(l) { return String(l || '').replace(/[:*]/g, '').trim(); }
		var rows = el('div', 'aisr-pk-rows'); box.appendChild(rows);
		var go = el('button', 'aisr-btn aisr-pk-go', mode.cart ? 'הוספה לסל' : 'זה מה שאני רוצה'); go.type = 'button';
		// One option list whose variations cost differently: each option shows its price.
		var single = (s.attrs || []).length === 1, prices = {};
		if (single) (s.variations || []).forEach(function (v) { var x = v.attrs[s.attrs[0].key]; if (x && !prices[x]) prices[x] = v.price_text; });
		var showPrices = single && Object.keys(prices).map(function (k) { return prices[k]; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).length > 1;
		function opt(label, image, on, off, onClick, sub) {
			var b = el('button', 'aisr-pk-opt' + (on ? ' on' : '') + (off ? ' off' : '') + (sub ? ' aisr-pk-has-sub' : '')); b.type = 'button';
			if (image) { var i = el('img'); i.src = image; i.alt = ''; i.loading = 'lazy'; b.appendChild(i); }
			b.appendChild(el('span', null, label));
			if (sub) b.appendChild(el('small', 'aisr-pk-sub', sub));
			if (off) b.setAttribute('aria-disabled', 'true');
			b.setAttribute('aria-pressed', on ? 'true' : 'false');
			b.addEventListener('click', function () { if (!off && !box.classList.contains('done')) onClick(); });
			return b;
		}
		function check() {
			var ok = true, v = variation();
			(s.attrs || []).forEach(function (at) { if (!sel[at.key]) ok = false; });
			if ((s.attrs || []).length) {
				if (!v || !v.ok) ok = false;
				if (v) { pr.textContent = (v.price_text || s.price) + (v.mto ? ' · בהזמנה מראש' : '') + (v.ok ? '' : ' · לא זמין כרגע'); if (v.image) im.src = v.image; }
			}
			(s.fields || []).forEach(function (f) {
				if (f.choices) { var n = fsel[f.id].length, mn = f.min != null ? f.min : (f.required ? 1 : 0); if (n < mn || (f.max && n > f.max)) ok = false; }
				else if (f.required && !String(fsel[f.id]).trim()) ok = false;
			});
			go.disabled = !ok || box.classList.contains('done');
		}
		function render() {
			rows.innerHTML = '';
			(s.attrs || []).forEach(function (at) {
				var r = el('div', 'aisr-pk-row'); r.appendChild(el('div', 'aisr-pk-label', clean(at.label)));
				var os = el('div', 'aisr-pk-opts');
				at.options.forEach(function (o) {
					os.appendChild(opt(o.label, o.image, sel[at.key] === o.value, !avail(at.key, o.value), function () { sel[at.key] = o.value; render(); }, showPrices ? prices[o.value] : ''));
				});
				r.appendChild(os); rows.appendChild(r);
			});
			(s.fields || []).forEach(function (f) {
				var r = el('div', 'aisr-pk-row');
				var hint = '';
				if (f.choices && f.max > 1) hint = (f.min === f.max ? ' · לבחור ' + f.min : ' · עד ' + f.max) + ' (נבחרו ' + fsel[f.id].length + ')';
				r.appendChild(el('div', 'aisr-pk-label', clean(f.label) + (f.required ? ' *' : '') + hint));
				if (f.choices) {
					var os = el('div', 'aisr-pk-opts');
					f.choices.forEach(function (c) {
						var on = fsel[f.id].indexOf(c.value) > -1;
						os.appendChild(opt(c.label + (c.price ? ' (+' + c.price + ' ₪)' : ''), c.image, on, false, function () {
							var arr = fsel[f.id], ix = arr.indexOf(c.value);
							if (!f.multi) fsel[f.id] = ix > -1 && !f.required ? [] : [c.value];
							else if (ix > -1) arr.splice(ix, 1);
							else { if (f.max && arr.length >= f.max) arr.shift(); arr.push(c.value); }
							render();
						}));
					});
					r.appendChild(os);
				} else {
					var inp = el('input', 'aisr-pk-text'); inp.type = 'text'; inp.maxLength = 60; inp.value = fsel[f.id] || '';
					inp.placeholder = clean(f.label); inp.setAttribute('aria-label', clean(f.label));
					inp.addEventListener('input', function () { fsel[f.id] = inp.value; check(); });
					r.appendChild(inp);
				}
				rows.appendChild(r);
			});
			check();
		}
		if (mode.cart) {
			var qr = el('div', 'aisr-pk-row aisr-pk-qty'); qr.appendChild(el('div', 'aisr-pk-label', 'כמות'));
			var minus = el('button', 'aisr-qty-b', '−'), qn = el('span', 'aisr-qty-n', '1'), plus = el('button', 'aisr-qty-b', '+');
			minus.type = plus.type = 'button'; minus.setAttribute('aria-label', 'פחות'); plus.setAttribute('aria-label', 'עוד');
			minus.addEventListener('click', function () { qty = Math.max(1, qty - 1); qn.textContent = qty; });
			plus.addEventListener('click', function () { qty = Math.min(20, qty + 1); qn.textContent = qty; });
			var qs = el('div', 'aisr-qty'); qs.appendChild(minus); qs.appendChild(qn); qs.appendChild(plus);
			qr.appendChild(qs); box.appendChild(qr);
		}
		go.addEventListener('click', function () {
			if (mode.cart && go.dataset.failed) { location.href = mode.url; return; }
			if (go.disabled || (busy && !mode.cart)) return;
			var parts = [];
			(s.attrs || []).forEach(function (at) { var o = at.options.filter(function (x) { return x.value === sel[at.key]; })[0]; if (o) parts.push(clean(at.label) + ': ' + o.label); });
			(s.fields || []).forEach(function (f) {
				if (f.choices) { var labs = f.choices.filter(function (c) { return fsel[f.id].indexOf(c.value) > -1; }).map(function (c) { return c.label; }); if (labs.length) parts.push(clean(f.label) + ': ' + labs.join(', ')); }
				else if (String(fsel[f.id]).trim()) parts.push(clean(f.label) + ': ' + String(fsel[f.id]).trim());
			});
			if (mode.cart) {
				var v = variation(), fields = {};
				Object.keys(fsel).forEach(function (k) { var val = fsel[k]; if (Array.isArray(val) ? val.length : String(val).trim()) fields[k] = val; });
				go.disabled = true; go.textContent = 'מוסיף…';
				wcAjaxAdd({ id: v ? v.id : s.id, qty: qty, groups: s.groups, fields: fields, attrs: sel }).then(function () {
					refreshMiniCart(); freeShipNudgeSoon(); track('add_to_cart', { trigger: 'sheet' }); set(SS, 'added', true);
					mode.onAdded(parts.join(' · ') + (qty > 1 ? ' · ' + qty + ' יח׳' : ''));
				}).catch(function () {
					go.disabled = false; go.textContent = 'לא הצלחתי להוסיף. לעמוד המוצר'; go.dataset.failed = '1';
				});
				return;
			}
			box.classList.add('done'); go.disabled = true; go.textContent = 'נבחר ✓';
			track('clicked', { trigger: 'picker' });
			sendMessage('בחרתי ב' + s.name + ': ' + parts.join(' · '));
		});
		box.appendChild(go);
		render();
		wrap.appendChild(box);
		return wrap;
	}
	function action(a) {
		var wrap = el('div', 'aisr-action');
		if (a.type === 'bundle') {
			var box = el('div', 'aisr-bundle');
			box.appendChild(el('div', 'aisr-bundle-title', a.title));
			(a.items || []).forEach(function (p) { var c = card(p); if (p.simple) c.classList.add('aisr-in-set'); box.appendChild(c); });
			var addable = (a.items || []).filter(function (p) { return p.simple; });
			var choose = (a.items || []).filter(function (p) { return !p.simple; });
			var all = el('button', 'aisr-btn', choose.length ? (addable.length === 1 ? 'הוספת הפריט המוכן לסל' : 'הוספת ' + addable.length + ' הפריטים המוכנים לסל') : 'הוספת כל הסט לסל · ' + a.total); all.type = 'button';
			all.addEventListener('click', function () {
				all.disabled = true; all.textContent = 'מוסיף…';
				var chain = Promise.resolve();
				addable.forEach(function (p) { chain = chain.then(function () { return storeApi('/cart/add-item', { id: p.id, quantity: 1 }); }); });
				chain.then(function () {
					all.textContent = choose.length ? 'נוסף לסל ✓ · את ' + choose.map(function (p) { return p.name; }).join(', ') + ' בוחרים בעמוד המוצר' : 'הסט נוסף לסל ✓'; refreshMiniCart(); freeShipNudgeSoon(); track('add_to_cart', { trigger: 'bundle' }); set(SS, 'added', true);
				}).catch(function () { all.disabled = false; all.textContent = 'לא הצלחנו להוסיף. נסו שוב'; });
			});
			box.appendChild(all);
			var sw = saveWa(a.items); if (sw) box.appendChild(sw);
			wrap.appendChild(box);
			return wrap;
		}
		if (a.type === 'reviews') {
			var rv = el('div', 'aisr-reviews');
			(a.items || []).forEach(function (r) {
				var q = el('div', 'aisr-review');
				var st = el('div', 'aisr-stars', '★★★★★'.slice(0, Math.max(1, Math.min(5, r.rating || 5))));
				st.setAttribute('aria-label', (r.rating || 5) + ' מתוך 5 כוכבים');
				q.appendChild(st);
				q.appendChild(el('div', 'aisr-review-text', '"' + r.text + '"'));
				q.appendChild(el('div', 'aisr-review-who', (r.name ? r.name + ' · ' : '') + 'על ' + r.product));
				rv.appendChild(q);
			});
			if (a.google) {
				var gl = el(a.google.url ? 'a' : 'div', 'aisr-google', '★ ' + a.google.rating + ' בגוגל' + (a.google.count ? ' · ' + a.google.count + ' ביקורות' : '') + (a.google.url ? ' ←' : ''));
				if (a.google.url) { gl.href = a.google.url; gl.target = '_blank'; gl.rel = 'noopener'; gl.addEventListener('click', function () { track('clicked', { trigger: 'google_reviews' }); }); }
				rv.appendChild(gl);
			}
			wrap.appendChild(rv);
			return wrap;
		}
		if (a.type === 'options') { return picker(a.sheet); }
		if (a.type === 'phone') { return phoneCard(a); }
		if (a.type === 'gift') {
			var g = el('div', 'aisr-gift');
			g.appendChild(el('div', 'aisr-gift-title', '💌 הברכה תיכנס להזמנה'));
			g.appendChild(el('div', 'aisr-gift-text', a.text));
			wrap.appendChild(g);
			return wrap;
		}
		if (a.type === 'add_to_cart') {
			var box2 = el('div', 'aisr-added', 'מוסיף לסל…');
			wrap.appendChild(box2);
			wcAjaxAdd(a).then(function () {
				var done = '✓ נוסף לסל: ' + a.name + (a.summary ? ' · ' + a.summary : '') + (a.gift ? ' · עם הברכה' : '');
				box2.textContent = done;
				refreshMiniCart(); freeShipNudgeSoon(); track('add_to_cart', { trigger: 'chat' }); set(SS, 'added', true);
				if (!C.cartUrl) return;
				var go = el('a', 'aisr-btn', 'למעבר לתשלום'); go.href = C.cartUrl;
				var timer = null, tick = null;
				function stopTimer() { if (timer) { clearTimeout(timer); clearInterval(tick); timer = null; box2.textContent = done; if (stay) stay.remove(); if (!go.parentNode) wrap.appendChild(go); } }
				var stay = null;
				if (a.addon) {
					wrap.appendChild(addonCard(a.addon, function () { // Added the add-on: straight on to checkout.
						if (a.checkout) { if (timer) { clearTimeout(timer); clearInterval(tick); } setTimeout(function () { location.href = C.cartUrl; }, 1200); }
					}, stopTimer));
					track('shown', { trigger: 'addon' });
				}
				if (a.checkout) {
					var left = a.addon ? 8 : 3;
					box2.textContent = done + ' · עוברים לתשלום בעוד ' + left + '…';
					stay = el('button', 'aisr-pk-stay', 'להישאר באתר'); stay.type = 'button';
					timer = setTimeout(function () { location.href = C.cartUrl; }, left * 1000);
					tick = setInterval(function () { left = Math.max(0, left - 1); if (timer) box2.textContent = done + ' · עוברים לתשלום בעוד ' + left + '…'; }, 1000);
					stay.addEventListener('click', stopTimer);
					wrap.appendChild(stay);
				} else { wrap.appendChild(go); }
			}).catch(function () {
				box2.textContent = 'לא הצלחתי להוסיף מכאן. אפשר להוסיף בעמוד המוצר.';
				var pg = el('a', 'aisr-btn', 'לעמוד המוצר'); pg.href = a.url; wrap.appendChild(pg);
			});
			return wrap;
		}
		if (a.type === 'whatsapp') {
			var w = el('a', 'aisr-btn', a.label || 'המשך בוואטסאפ'); w.href = a.url; w.target = '_blank'; w.rel = 'noopener';
			w.addEventListener('click', function () { track('clicked', { trigger: 'whatsapp' }); });
			wrap.appendChild(w);
		} else if (a.type === 'coupon') {
			wrap.appendChild(el('div', 'aisr-coupon', a.code));
			var b = el('button', 'aisr-btn', 'החלת הקופון על הסל'); b.type = 'button';
			b.addEventListener('click', function () {
				b.disabled = true;
				storeApi('/cart/apply-coupon', { code: a.code }).then(function () {
					b.textContent = 'הקופון הוחל ✓'; refreshMiniCart(); track('coupon_applied');
				}).catch(function (err) {
					b.disabled = false;
					b.textContent = (err && err.message) ? 'אפשר להזין את הקוד בתשלום' : 'נסו שוב';
				});
			});
			wrap.appendChild(b);
		}
		return wrap;
	}
	// The opening screen: the sale, category tiles, and questions about the product on this page.
	function welcomeBlock(qs) {
		var box = el('div', 'aisr-welcome'), any = false;
		if (W.promo && W.promo.text) {
			any = true;
			var pb = el('div', 'aisr-promo'), pt = el('div', 'aisr-promo-text');
			pt.appendChild(el('small', null, 'מבצע')); pt.appendChild(el('span', null, W.promo.text));
			var pg = el('button', 'aisr-promo-go', 'הראו לי'); pg.type = 'button';
			pg.addEventListener('click', promoGo);
			pb.appendChild(pt); pb.appendChild(pg); box.appendChild(pb);
		}
		if ((W.tiles || []).length) {
			any = true;
			var tl = el('div', 'aisr-tiles');
			W.tiles.forEach(function (t) {
				var b = el('button', 'aisr-tile'); b.type = 'button';
				var im = el('img'); im.src = t.image; im.alt = ''; im.loading = 'lazy'; b.appendChild(im);
				b.appendChild(el('span', null, t.name));
				b.addEventListener('click', function () { track('clicked', { trigger: 'tile' }); sendMessage('תראו לי ' + t.name); });
				tl.appendChild(b);
			});
			box.appendChild(tl);
		}
		if (qs.length) {
			any = true;
			var ql = el('div', 'aisr-wq');
			qs.forEach(function (q) {
				var b = el('button', 'aisr-wq-b', q); b.type = 'button';
				b.addEventListener('click', function () { track('clicked', { trigger: 'starter' }); sendMessage(q); });
				ql.appendChild(b);
			});
			box.appendChild(ql);
		}
		return any ? box : null;
	}
	function greet() {
		// Opened by the shopper: a short hello with the three things people come for most.
		var o = (C.openers && (C.openers[page.workshop ? 'welcome_workshop' : (page.type === 'product' ? 'welcome_product' : 'welcome')] || C.openers[page.type === 'product' ? 'product_dwell' : (page.type === 'category' ? 'category' : 'home')])) || { text: 'היי, איך אפשר לעזור?', replies: [] };
		bubble('bot', o.text, false);
		var qs = page.workshop ? [] : (W.questions || []);
		var wb = welcomeBlock(qs);
		if (wb) log.appendChild(wb);
		setChips(qs.length ? [] : o.replies); // On a product page its own questions replace the general buttons.
		log.scrollTop = 0;
	}
	// After the second answer: was this conversation good? A thumbs down can say what was missing.
	function feedback(kind, text) {
		return post('/feedback', { kind: kind, text: text || '', conversation_id: convId, visitor: visitor, url: location.href });
	}
	function maybeRate() {
		var turns = (get(SS, 'turns', 0) || 0) + 1; set(SS, 'turns', turns);
		if (!UI.rating || turns < 2 || !convId || get(SS, 'rated', '') === convId) return;
		set(SS, 'rated', convId);
		var r = el('div', 'aisr-rate'); r.appendChild(el('span', null, 'מה דעתכם על השיחה?'));
		var up = el('button', 'aisr-rate-b', '👍'), dn = el('button', 'aisr-rate-b', '👎'), x = el('button', 'aisr-rate-x', '×');
		up.type = dn.type = x.type = 'button';
		up.setAttribute('aria-label', 'השיחה עזרה'); dn.setAttribute('aria-label', 'השיחה לא עזרה'); x.setAttribute('aria-label', 'סגירה');
		function thanks(t) { r.innerHTML = ''; r.appendChild(el('span', null, t)); }
		up.addEventListener('click', function () { feedback('up').catch(function () {}); thanks('תודה! 🙂'); });
		dn.addEventListener('click', function () {
			feedback('down').catch(function () {});
			r.innerHTML = '';
			var f = el('form', 'aisr-rate-form'), t = el('input', 'aisr-pk-text'); t.type = 'text'; t.maxLength = 300; t.placeholder = 'מה היה חסר? (לא חובה)'; t.setAttribute('aria-label', 'מה היה חסר');
			var b = el('button', 'aisr-btn', 'שליחה'); b.type = 'submit';
			f.appendChild(t); f.appendChild(b); r.appendChild(f); scrollDown();
			f.addEventListener('submit', function (e) { e.preventDefault(); if (t.value.trim()) feedback('down', t.value.trim()).catch(function () {}); thanks('תודה, זה עוזר לנו להשתפר.'); });
		});
		x.addEventListener('click', function () { r.remove(); });
		r.appendChild(up); r.appendChild(dn); r.appendChild(x);
		log.appendChild(r);
	}
	function reportForm() {
		closeMenu();
		var w = el('div', 'aisr-action'), f = el('form', 'aisr-phone');
		f.appendChild(el('div', 'aisr-phone-title', 'מה לא עבד? הדיווח יגיע לצוות.'));
		var t = el('textarea', 'aisr-pk-text'); t.rows = 3; t.maxLength = 500; t.setAttribute('aria-label', 'תיאור התקלה');
		var b = el('button', 'aisr-btn aisr-pk-go', 'שליחה'); b.type = 'submit';
		f.appendChild(t); f.appendChild(b); w.appendChild(f); log.appendChild(w); scrollDown(); t.focus();
		f.addEventListener('submit', function (e) {
			e.preventDefault(); if (!t.value.trim() || b.disabled) return;
			b.disabled = true; b.textContent = 'שולח…';
			feedback('report', t.value.trim()).then(function () {
				f.innerHTML = ''; f.appendChild(el('div', 'aisr-phone-done', '✓ תודה, הדיווח הועבר לצוות.'));
			}).catch(function () { b.disabled = false; b.textContent = 'לא נשלח. נסו שוב'; });
		});
	}
	function newChat() {
		closeMenu();
		if (busy) return;
		history = []; convId = ''; pendingOpener = null;
		set(SS, 'hist', []); set(SS, 'conv', ''); set(SS, 'turns', 0);
		log.innerHTML = ''; greet();
		track('clicked', { trigger: 'new_chat' });
	}
	function toggleA11y(k) { root.classList.toggle('aisr-' + k); set(SS, 'a11y_' + k, root.classList.contains('aisr-' + k)); buildMenu(); }
	['big', 'contrast'].forEach(function (k) { if (get(SS, 'a11y_' + k, false)) root.classList.add('aisr-' + k); });
	function buildMenu() {
		menu.innerHTML = '';
		function item(label, fn, on) {
			var b = el('button', 'aisr-mi', label); b.type = 'button';
			b.setAttribute('role', on === undefined ? 'menuitem' : 'menuitemcheckbox');
			if (on !== undefined) b.setAttribute('aria-checked', on ? 'true' : 'false');
			b.addEventListener('click', fn); menu.appendChild(b);
		}
		item('שיחה חדשה', newChat);
		var muted = !!get(SS, 'muted', false);
		item('בלי הודעות קופצות בביקור הזה', function () { set(SS, 'muted', !muted); if (!muted) hidePeek(false); updateBar(); closeMenu(); }, muted);
		if (UI.report !== false) item('דיווח על תקלה בצ\'אט', reportForm);
		menu.appendChild(el('div', 'aisr-mh', 'נגישות'));
		item('טקסט גדול', function () { toggleA11y('big'); }, root.classList.contains('aisr-big'));
		item('ניגודיות גבוהה', function () { toggleA11y('contrast'); }, root.classList.contains('aisr-contrast'));
	}
	function openMenu() { buildMenu(); menu.hidden = false; menuBtn.setAttribute('aria-expanded', 'true'); var f = menu.querySelector('button'); if (f) f.focus(); }
	function closeMenu() { if (menu.hidden) return; menu.hidden = true; menuBtn.setAttribute('aria-expanded', 'false'); }
	menuBtn.addEventListener('click', function (e) { e.stopPropagation(); if (menu.hidden) openMenu(); else closeMenu(); });
	panel.addEventListener('click', function (e) { if (!menu.hidden && !menu.contains(e.target) && !menuBtn.contains(e.target)) closeMenu(); });
	// Side panel on a computer: the chat runs the full height of the screen, also on the next pages of the visit.
	function setDock(on) {
		root.classList.toggle('aisr-docked', on); set(SS, 'docked', on);
		dockBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
		dockBtn.setAttribute('aria-label', on ? 'חזרה לחלון רגיל' : 'פתיחה כפאנל בצד המסך');
	}
	dockBtn.addEventListener('click', function () { setDock(!root.classList.contains('aisr-docked')); scrollDown(); });
	if (!isMobile && get(SS, 'docked', false)) setDock(true);

	function renderHistory() {
		log.innerHTML = '';
		history.forEach(function (m) { bubble(m.r, m.t, false); });
	}

	/* ---------- chat ---------- */
	var busy = false;
	function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
	function sendMessage(text, image) {
		text = String(text || '').trim();
		if (!text || busy) return;
		busy = true; setChips([]); input.value = '';
		var wb = log.querySelector('.aisr-welcome'); if (wb) wb.remove();
		// Keep the opening message in the visit history, so the chat reads the same on the next page.
		if (!history.length) {
			var first = log.querySelector('.aisr-bot');
			if (first) { history.push({ r: 'bot', t: first.textContent }); }
		}
		bubble('user', text);
		if (image) { var th = el('img', 'aisr-photo'); th.src = image; th.alt = ''; log.appendChild(th); }
		var t = typing();
		var body = { message: text, conversation_id: convId, visitor: visitor, grp: grp, page: pageCtx() };
		if (image) body.image = image;
		if (pendingOpener) { body.opener = pendingOpener.text; body.trigger = pendingOpener.trigger; }
		post('/chat', body).then(function (res) {
			convId = res.conversation_id || convId; set(SS, 'conv', convId);
			pendingOpener = null;
			var seq = Promise.resolve();
			(res.bubbles || []).forEach(function (txt, i) {
				seq = seq.then(function () {
					if (i > 0) { log.appendChild(t); scrollDown(); return wait(Math.min(1600, 450 + txt.length * 12)); }
				}).then(function () {
					if (t.parentNode) t.remove(); bubble('bot', txt);
					// Reviews come right after the lead-in sentence, before the rest of the reply.
					if (i === 0) { (res.actions || []).forEach(function (a) { if (a.type === 'reviews') { log.appendChild(action(a)); scrollDown(); } }); }
				});
			});
			return seq.then(function () {
				if (t.parentNode) t.remove();
				if (!(res.bubbles || []).length) { (res.actions || []).forEach(function (a) { if (a.type === 'reviews') log.appendChild(action(a)); }); }
				if ((res.cards || []).length) log.appendChild(cardRow(res.cards));
				// One WhatsApp button at a time: when the reply already offers one, the save link is left out.
				var hasWa = (res.actions || []).some(function (a) { return a.type === 'whatsapp'; });
				var shop = (res.cards || []).filter(function (p) { return !p.workshop; });
				var sw = shop.length && !hasWa ? saveWa(shop) : null; if (sw) log.appendChild(sw);
				(res.actions || []).forEach(function (a) { if (a.type !== 'reviews') log.appendChild(action(a)); });
				setChips(res.replies);
				maybeRate();
				scrollDown();
			});
		}).catch(function () {
			if (t.parentNode) t.remove();
			bubble('bot', 'משהו השתבש בחיבור. אפשר לנסות שוב.', false);
		}).then(function () { busy = false; });
	}
	form.addEventListener('submit', function (e) { e.preventDefault(); sendMessage(input.value); });

	function openPanel(fromPeek, auto) {
		hidePeek(false);
		fired = true; // No proactive message once the shopper opened the chat.
		panel.hidden = false; root.classList.add('aisr-open');
		dot.hidden = true;

		renderHistory();
		if (pendingOpener && history.length) {
			bubble('bot', pendingOpener.text, true); // A new proactive message joins the existing conversation.
			setChips(pendingOpener.replies);
		} else if (pendingOpener && !history.length) {
			bubble('bot', pendingOpener.text, false);
			setChips(pendingOpener.replies);
		} else if (!history.length) {
			greet();
		}
		if (!isMobile && !auto) input.focus(); // Opened by itself: do not take the keyboard from the page.
		if (!auto) track('opened', { trigger: pendingOpener ? pendingOpener.trigger : 'manual' });
		fitViewport(); updateBar();
	}
	function closePanel() { closeMenu(); panel.hidden = true; root.classList.remove('aisr-open'); updateBar(); try { root.dispatchEvent(new Event('aisr:closed')); } catch (e) {} }
	launcher.addEventListener('click', function () { panel.hidden ? openPanel(false) : closePanel(); });
	close.addEventListener('click', closePanel);
	document.addEventListener('keydown', function (e) {
		if (e.key !== 'Escape' || panel.hidden) return;
		if (!menu.hidden) { closeMenu(); menuBtn.focus(); return; }
		var sb = panel.querySelector('.aisr-sheet-back'); if (sb) { sb.remove(); sheetOpen = false; return; }
		closePanel();
	});
	/* ---------- stay above sticky bottom bars (e.g. a floating add-to-cart bar on phones) ---------- */
	var baseBottom = C.bottomOffset || 20;
	function liftAboveBars() {
		if (root.classList.contains('aisr-open')) return;
		var lift = 0, w = window.innerWidth, h = window.innerHeight;
		var probes = [h - 2, h - 20];
		probes.forEach(function (y) {
			var els = document.elementsFromPoint ? document.elementsFromPoint(w / 2, y) : [];
			for (var i = 0; i < els.length; i++) {
				var e = els[i];
				if (root.contains(e) || e === document.body || e === document.documentElement) continue;
				var cs = getComputedStyle(e);
				if ((cs.position === 'fixed' || cs.position === 'sticky') && cs.visibility !== 'hidden') {
					var r = e.getBoundingClientRect();
					if (r.width >= w * 0.5 && r.bottom >= h - 4 && r.height < h * 0.4) lift = Math.max(lift, h - r.top);
				}
			}
		});
		root.style.setProperty('--aisr-bottom', (lift ? lift + 12 : baseBottom) + 'px');
	}
	var liftTimer = null;
	function scheduleLift() { if (!liftTimer) liftTimer = setTimeout(function () { liftTimer = null; liftAboveBars(); }, 250); }
	window.addEventListener('scroll', scheduleLift, { passive: true });
	window.addEventListener('resize', scheduleLift);
	setTimeout(liftAboveBars, 800);

	peekText.addEventListener('click', function () { openPanel(true); });

	// Keep the last message visible above the phone keyboard.
	function fitViewport() {
		if (!isMobile || !window.visualViewport || panel.hidden) return;
		var vv = window.visualViewport;
		panel.style.height = Math.round(vv.height * 0.85) + 'px';
		panel.style.bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop) + 'px';
		scrollDown();
	}
	if (window.visualViewport) window.visualViewport.addEventListener('resize', fitViewport);

	/* ---------- proactive ---------- */
	var fired = false;
	var CHECKOUT_TRIGGERS = ['checkout_help', 'shipping_cost', 'cart_made', 'rage_click'];
	function proactiveAllowed(trigger) {
		if (get(SS, 'muted', false)) return false;
		var on = page.type === 'checkout' ? (C.checkoutProactive && CHECKOUT_TRIGGERS.indexOf(trigger) !== -1) : C.proactive;
		if (C.proactiveMode === 'all') {
			// Every trigger may speak: once per page load each, with a pause between messages, never over an open chat.
			// Urgent signals (copying the product name, an error) skip the pause: the moment matters.
			return on && grp !== 'control' && panel.hidden && peek.hidden && !firedSet[trigger] && (prio(trigger) >= 3 || Date.now() - lastShownAt >= (C.proactiveCooldown || 0) * 1000);
		}
		return on && grp !== 'control' && !fired && !get(SS, 'proactive', false) && !get(SS, 'dismissed', false) && panel.hidden && !history.length;
	}
	var firedSet = {}, lastShownAt = 0;
	var PRIORITY = { copy_name: 3, save_image: 3, screenshot: 3, add_error: 3, shipping_cost: 3, checkout_help: 3, rage_click: 2, search_empty: 3,
		cart_made: 2, holiday_made: 2, holiday_deadline: 2, freeship_gap: 2, gallery: 2, tab_return: 2, exit_scroll: 2, made_lead: 2, compare_many: 2, policy_return: 2 };
	var currentTrigger = '';
	function prio(t) { return PRIORITY[t] || 1; }
	function upgradeable(trigger) {
		return currentTrigger && trigger !== currentTrigger && prio(trigger) > prio(currentTrigger) && pendingOpener && panel.hidden
			&& (C.proactiveMode === 'all' || (!history.length && !get(SS, 'dismissed', false))) && (page.type !== 'checkout' || CHECKOUT_TRIGGERS.indexOf(trigger) !== -1);
	}
	function enabled(trigger) { return (C.triggers || []).indexOf(trigger) !== -1; }
	function eligible() { return pages >= (C.minPages || 1) || (page.type === 'product' && (Date.now() - startedAt) / 1000 >= (C.productDwell || 8)); }

	function fire(trigger, strong, vars) {
		// A made-to-order product changes what is worth saying: the lead time before a holiday, or an offer to be updated.
		if (page.made_to_order && trigger === 'product_dwell' && C.holiday && !C.holiday.madeOk && enabled('holiday_made')) trigger = 'holiday_made';
		if (page.made_to_order && trigger === 'exit_scroll' && enabled('made_lead')) trigger = 'made_lead';
		// A workshop page sells an experience with the artist: its own words for dwelling, looking and leaving.
		if (page.workshop) {
			if (['product_dwell', 'gallery', 'reread', 'footer_reached', 'size_switch', 'category', 'idle'].indexOf(trigger) !== -1 && enabled(trigger)) trigger = 'workshop';
			else if ((trigger === 'exit_scroll' || trigger === 'tab_return') && enabled(trigger)) trigger = 'workshop_exit';
		}
		// The last days to order before the holiday: a browsing or dwelling shopper hears the order-by date first.
		if (!page.workshop && ((trigger === 'product_dwell' && page.in_stock && !page.made_to_order) || trigger === 'home' || trigger === 'category') && deadlineSoon() && enabled('holiday_deadline') && !firedSet.holiday_deadline) trigger = 'holiday_deadline';
		// On checkout, leaving or stalling becomes one gentle offer of help, and only after 40 seconds there.
		if (page.type === 'checkout' && (trigger === 'exit_scroll' || trigger === 'tab_return' || trigger === 'idle')) {
			if ((Date.now() - startedAt) / 1000 < 20) return;
			trigger = 'checkout_help';
		}
		dbg('trigger: ' + trigger);
		if (!enabled(trigger) && trigger !== 'workshop' && trigger !== 'workshop_exit') { dbg('  blocked: not enabled in settings'); return; }
		// One proactive message per visit, but a stronger signal may replace the text of a bubble
		// the shopper has not reacted to yet (e.g. copying the product name after a 'your cart is waiting').
		if (upgradeable(trigger)) { dbg('  replaces the bubble of ' + currentTrigger); var u = C.openers && C.openers[trigger]; if (u) { var ut = u.text; for (var uv in vars || {}) ut = ut.split('{' + uv + '}').join(vars[uv]); currentTrigger = trigger; pendingOpener = { trigger: trigger, text: ut, replies: u.replies }; if (!peek.hidden && !peekText.querySelector('.aisr-typing')) { peekText.textContent = ut; track('shown', { trigger: trigger }); } } return; }
		if (!proactiveAllowed(trigger)) {
			dbg('  blocked: ' + (C.proactiveMode === 'all' && grp !== 'control' ? (!panel.hidden ? 'chat is open' : !peek.hidden ? 'a bubble is showing' : firedSet[trigger] ? 'this trigger already spoke on this page' : 'pause between messages (' + (C.proactiveCooldown || 0) + 's)') : grp === 'control' ? 'control group (10% see no proactive messages)' : fired || get(SS, 'proactive', false) ? 'already had one proactive message this visit' : get(SS, 'dismissed', false) ? 'a bubble was closed this visit' : !panel.hidden ? 'chat is open' : history.length ? 'already chatted this visit' : 'proactive off (checkout or budget)'));
			return;
		}
		if (!strong && !eligible()) { dbg('  waiting: needs 2 pages or the dwell time'); return; }
		var o = C.openers && C.openers[trigger === 'holiday_deadline' && page.type !== 'product' ? 'holiday_deadline_browse' : trigger];
		if (!o) return;
		var text = o.text;
		for (var v in vars || {}) text = text.split('{' + v + '}').join(vars[v]);
		if (trigger === 'returning') {
			if (!prevVisitProduct || !prevVisitProduct.name) return;
			text = text.replace('{prev}', prevVisitProduct.name);
		}
		text = text.replace(/\{[a-z_]+\}/g, '').replace(/\s{2,}/g, ' ').trim(); // Never show a placeholder that had no value.
		fired = true; set(SS, 'proactive', true); currentTrigger = trigger; firedSet[trigger] = true; lastShownAt = Date.now(); dbg('  SHOWN');
		pendingOpener = { trigger: trigger, text: text, replies: o.replies };
		if (trigger === 'gallery') {
			// The shopper is looking at a large image: open the full chat next to it, not a small bubble.
			setTimeout(function () {
				if (!panel.hidden) return;
				track('shown', { trigger: trigger });
				openPanel(true, true);
			}, 1500);
			return;
		}
		var urgent = prio(trigger) >= 3; // The shopper is about to look elsewhere: answer almost at once.
		setTimeout(function () { if (pendingOpener) showPeek(pendingOpener.text, pendingOpener.trigger, urgent); }, urgent ? 250 : 700 + Math.random() * 500);
	}
	function showPeek(text, trigger, urgent) {
		if (!panel.hidden) return;
		peekText.innerHTML = '<span class="aisr-typing aisr-inline"><i></i><i></i><i></i></span>';
		peek.hidden = false; root.classList.add('aisr-peeking'); updateBar();
		setTimeout(function () {
			var latest = pendingOpener || { text: text, trigger: trigger }; // A stronger trigger may have replaced it meanwhile.
			peekText.textContent = latest.text;
			dot.hidden = false;
			track('shown', { trigger: latest.trigger });
		}, urgent ? 600 : 800);
	}
	function hidePeek(dismissed) {
		if (peek.hidden) return;
		peek.hidden = true; root.classList.remove('aisr-peeking'); updateBar();
		if (dismissed) { lastShownAt = Date.now(); set(SS, 'dismissed', true); track('dismissed', { trigger: pendingOpener ? pendingOpener.trigger : '' }); pendingOpener = null; dot.hidden = true; }
	}
	peekClose.addEventListener('click', function (e) { e.stopPropagation(); hidePeek(true); });

	/* ---------- behavior sensors (phone-first) ---------- */
	var startedAt = Date.now();
	var lastActivity = Date.now();
	function activity() { lastActivity = Date.now(); }
	['touchstart', 'scroll', 'keydown', 'mousemove'].forEach(function (ev) { window.addEventListener(ev, activity, { passive: true }); });

	// Dwell on product / category / home / blog.
	var dwellMap = { product: ['product_dwell', C.productDwell || 8], category: ['category', 8], home: ['home', 8], blog: ['blog', 20] };
	if (dwellMap[page.type]) {
		setTimeout(function () { fire(dwellMap[page.type][0], page.type === 'product'); }, dwellMap[page.type][1] * 1000);
	}

	// Copying text on a product page: probably comparing prices elsewhere.
	setTimeout(function () { dbg('v' + (C.version || '') + ' page=' + page.type + ' grp=' + grp + ' proactive=' + !!C.proactive + ' test=' + !!C.testMode + ' triggers=' + (C.triggers || []).length + ' mobile=' + isMobile + ' history=' + history.length + ' hadProactive=' + !!get(SS, 'proactive', false) + ' dismissed=' + !!get(SS, 'dismissed', false)); }, 300);
	document.addEventListener('copy', function () { dbg('event: copy'); if (page.type === 'product') fire('copy_name', true); });
	// Phones: a long press selects the text and the system menu copies it. Some browsers (notably in-app
	// browsers of Instagram and Facebook) never send the copy event to the page, so selecting part of the
	// product name counts as copying it.
	if (page.type === 'product') {
		var selTimer = null;
		document.addEventListener('selectionchange', function () {
			clearTimeout(selTimer);
			selTimer = setTimeout(function () {
				var sel = (window.getSelection ? String(window.getSelection()) : '').replace(/\s+/g, ' ').trim();
				if (sel) dbg('event: selection "' + sel.slice(0, 30) + '"');
				if (sel.length < 3 || sel.length > 120) return;
				var h = document.querySelector('h1.product_title, .product_title, h1');
				var name = ((h && h.textContent) || page.title || '').replace(/\s+/g, ' ').trim();
				if (name && (name.indexOf(sel) !== -1 || sel.indexOf(name) !== -1)) fire('copy_name', true);
			}, 350);
		});
	}

	// Saving what they see. A web page cannot know that a phone took a screenshot (no browser reports it),
	// so these are the signals it can see: a long press or right click on a product image (save image),
	// and the Print Screen key on a computer.
	if (page.type === 'product') {
		var IMG = '.woocommerce-product-gallery, .wc-block-product-gallery, #commercegurus-pdp-gallery, .cg-psp-gallery, .pswp, .dialog-lightbox-widget, .elementor-lightbox';
		var onImage = function (t) { return t && t.closest && !root.contains(t) && (t.tagName === 'IMG' || t.closest('img')) && t.closest(IMG); };
		document.addEventListener('contextmenu', function (e) { if (onImage(e.target)) { dbg('event: image menu'); fire('save_image', true); } }, true);
		var lp = null;
		document.addEventListener('touchstart', function (e) {
			clearTimeout(lp && lp.timer); lp = null;
			if (!e.touches || e.touches.length !== 1 || !onImage(e.target)) return;
			var t0 = e.touches[0];
			lp = { x: t0.clientX, y: t0.clientY, timer: setTimeout(function () { dbg('event: image long press'); fire('save_image', true); }, 650) };
		}, { passive: true });
		var lpCancel = function (e) {
			if (!lp) return;
			if (e.type === 'touchmove' && e.touches && e.touches[0] && Math.abs(e.touches[0].clientX - lp.x) < 12 && Math.abs(e.touches[0].clientY - lp.y) < 12) return;
			clearTimeout(lp.timer); lp = null;
		};
		document.addEventListener('touchmove', lpCancel, { passive: true });
		document.addEventListener('touchend', lpCancel, { passive: true });
		document.addEventListener('touchcancel', lpCancel, { passive: true });
		var shotKey = function (e) {
			var k = e.key || '', c = e.code || '';
			if (k === 'PrintScreen' || c === 'PrintScreen' || (e.metaKey && e.shiftKey && /^Digit[345]$/.test(c)) || (e.metaKey && e.shiftKey && k === 's')) { dbg('event: screenshot key'); fire('screenshot', true); }
		};
		document.addEventListener('keyup', shotKey, true);
		document.addEventListener('keydown', function (e) { if (e.metaKey && e.shiftKey) shotKey(e); }, true);
	}

	// Left to another app/tab and came back.
	var hiddenAt = 0;
	document.addEventListener('visibilitychange', function () {
		if (document.hidden) { hiddenAt = Date.now(); return; }
		var away = (Date.now() - hiddenAt) / 1000;
		if (hiddenAt && away >= 4 && away <= 1800 && (page.type === 'product' || page.type === 'checkout')) fire('tab_return', true);
	});

	// Scroll: fast upward flick near the top (mobile exit intent) and back-and-forth re-reading.
	var lastY = window.scrollY, lastT = Date.now(), maxY = 0, dir = 0, flips = [];
	window.addEventListener('scroll', function () {
		var y = window.scrollY, now = Date.now(), dy = y - lastY, dt = Math.max(1, now - lastT);
		maxY = Math.max(maxY, y);
		if (dy < 0 && -dy / dt > 2.5 && y < 300 && maxY > 800) fire('exit_scroll', true);
		var d = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
		if (d && d !== dir && Math.abs(dy) > 30) { flips.push({ t: now, y: y }); dir = d; }
		flips = flips.filter(function (f) { return now - f.t < 10000; });
		if (flips.length >= 4 && page.type === 'product') {
			var ys = flips.map(function (f) { return f.y; });
			if (Math.max.apply(null, ys) - Math.min.apply(null, ys) < 900) fire('reread', false);
		}
		lastY = y; lastT = now;
	}, { passive: true });

	// Gallery: opening an image in large view, paging through images, or pinch zoom.
	// Covers WooCommerce's gallery, CommerceKit (Shoptimizer) and the Elementor lightbox.
	var GALLERY = '.woocommerce-product-gallery, .flex-control-nav, .wc-block-product-gallery, #commercegurus-pdp-gallery, .cg-psp-gallery, .dialog-lightbox-widget, .elementor-lightbox, .pswp';
	var ZOOM = '.woocommerce-product-gallery__trigger, .woocommerce-product-gallery__image a, a.swiper-slide-imglink, .wc-block-product-gallery-large-image, .zoomImg';
	var galleryHits = 0;
	function galleryHit(n) {
		if (page.type !== 'product') return;
		galleryHits += n;
		if (galleryHits >= 2) fire('gallery', true);
	}
	document.addEventListener('click', function (e) {
		if (!e.target.closest || !e.target.closest(GALLERY)) return;
		galleryHit(e.target.closest(ZOOM) ? 3 : 1); // Opening the large view is enough on its own.
	}, true);
	var swipeX = null;
	document.addEventListener('touchstart', function (e) {
		if (e.touches && e.touches.length > 1 && page.type === 'product') { fire('gallery', true); return; }
		swipeX = e.touches && e.touches.length === 1 && e.target.closest && e.target.closest(GALLERY) ? e.touches[0].clientX : null;
	}, { passive: true });
	document.addEventListener('touchend', function (e) {
		if (swipeX === null || !e.changedTouches || !e.changedTouches.length) return;
		if (Math.abs(e.changedTouches[0].clientX - swipeX) > 40) galleryHit(1);
		swipeX = null;
	}, { passive: true });

	// Switching size/color several times.
	var switches = 0;
	document.addEventListener('change', function (e) {
		if (e.target.closest && e.target.closest('form.variations_form, .wc-block-add-to-cart-form')) {
			if (++switches >= 2) fire('size_switch', true);
		}
	}, true);

	// Added to cart and stopped.
	/* ---------- saving the visit before the shopper leaves ---------- */

	// Shipping cost that appears at checkout (classic checkout refresh, or the blocks totals).
	function shippingCharged() {
		// Classic checkout, CheckoutWC (tr.shipping in its totals table), and the blocks checkout.
		var cfw = document.querySelector('tr.shipping td');
		if (cfw) { var a = cfw.querySelector('.woocommerce-Price-amount, .amount'); var mm = a ? a.textContent.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/) : null; return !!(mm && parseFloat(mm[1]) > 0); }
		var el1 = document.querySelector('.woocommerce-shipping-totals input:checked') || document.querySelector('.woocommerce-shipping-totals li, .wc-block-components-totals-shipping .wc-block-components-totals-item__value');
		var row = el1 && (el1.closest ? el1.closest('li, .wc-block-components-totals-item') : null) || el1;
		// Read only the price element: method names can hold digits (an address, a street number).
		var price = row && row.querySelector ? row.querySelector('.woocommerce-Price-amount, .amount') : null;
		if (!price && row && /wc-block-components-totals-item__value/.test(row.className || '')) price = row;
		var m = price ? price.textContent.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/) : null;
		return !!(m && parseFloat(m[1]) > 0);
	}
	if (page.type === 'checkout') {
		var shipCheck = function () {
			if (!shippingCharged()) return;
			if (!C.freeShipMin) { fire('shipping_cost', true, { freeship_hint: '' }); return; }
			cartGap(function (gap) {
				fire('shipping_cost', true, { freeship_hint: gap > 0 ? 'חסרים לכם עוד ' + gap + ' ₪ למשלוח חינם (מעל ' + Math.round(C.freeShipMin) + ' ₪). ' : '' });
			});
		};
		if (window.jQuery) window.jQuery(document.body).on('updated_checkout', function () { setTimeout(shipCheck, 500); });
		setTimeout(shipCheck, 5000);
		// Opened the coupon field and did not apply a coupon within 20 seconds.
		document.addEventListener('click', function (e) {
			if (!e.target.closest || !e.target.closest('.showcoupon, .wc-block-components-totals-coupon-link, .wc-block-components-panel__button')) return;
			setTimeout(function () { if (!document.querySelector('.cart-discount, .wc-block-components-totals-discount')) fire('checkout_help', true); }, 10000);
		}, true);
	}

	// Add to cart that did not go through: a disabled button (no option chosen) or a WooCommerce error notice.
	document.addEventListener('click', function (e) {
		var b = e.target.closest && e.target.closest('.single_add_to_cart_button');
		if (b && (b.disabled || /disabled|wc-variation-selection-needed/.test(b.className))) fire('add_error', true);
	}, true);
	if (window.MutationObserver && page.type !== 'checkout') { // Checkout errors are payment errors, not add-to-cart ones.
		new MutationObserver(function (list) {
			list.forEach(function (m) { m.addedNodes.forEach(function (n) {
				if (n.nodeType === 1 && (n.matches && n.matches('.woocommerce-error, .wc-block-components-notice-banner.is-error') || (n.querySelector && n.querySelector('.woocommerce-error, .wc-block-components-notice-banner.is-error')))) fire('add_error', true);
			}); });
		}).observe(document.body, { childList: true, subtree: true });
	}
	if (document.querySelector('.woocommerce-error, .wc-block-components-notice-banner.is-error') && page.type !== 'checkout') setTimeout(function () { fire('add_error', true); }, 600);

	// Right after an order: thanks, delivery questions, one idea that completes it.
	if (page.type === 'thankyou') setTimeout(function () { fire('thankyou', true); }, 2000);

	// A site search that found nothing.
	if (page.type === 'search' && page.search_empty) setTimeout(function () { fire('search_empty', true); }, 1000);

	// Rage clicks: three fast clicks in the same spot usually mean something on the page does not work.
	var clicks = [];
	document.addEventListener('click', function (e) {
		if (root.contains(e.target)) return;
		// Selecting text on a phone (long press, adjusting the handles) produces taps that are not frustration.
		if (window.getSelection && String(window.getSelection()).trim()) { clicks = []; return; }
		var now = Date.now();
		clicks = clicks.filter(function (c) { return now - c.t < 900; });
		clicks.push({ t: now, x: e.clientX, y: e.clientY });
		var near = clicks.filter(function (c) { return Math.abs(c.x - e.clientX) < 30 && Math.abs(c.y - e.clientY) < 30; });
		if (near.length >= (isMobile ? 4 : 3)) { clicks = []; fire('rage_click', true); }
	}, true);

	// Several products viewed in this visit and nothing added yet.
	if (page.type === 'product' && viewed.length >= 3 && !get(SS, 'added', false)) setTimeout(function () { fire('compare_many', true); }, 2500);
	if (window.jQuery) window.jQuery(document.body).on('added_to_cart', function () { set(SS, 'added', true); });

	// A made-to-order item in the cart: say the lead time before paying, not after.
	if ((page.type === 'cart' || page.type === 'checkout') && page.cart_made) setTimeout(function () { fire('cart_made', true); }, 2000);

	// Came back from a policy page (returns, shipping) to a product: something worries them.
	if (page.type === 'policy') set(SS, 'policy_seen', true);
	else if (page.type === 'product' && get(SS, 'policy_seen', false)) { set(SS, 'policy_seen', false); setTimeout(function () { fire('policy_return', true); }, 1500); }

	// First page of a visit, and a cart from an earlier visit is still there.
	if (pages === 1 && page.type !== 'cart' && page.type !== 'checkout') {
		setTimeout(function () {
			fetch(C.storeApi + '/cart', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (cart) {
				if (cart && cart.items && cart.items.length) fire('cart_waiting', true, { item: cart.items[0].name });
			}).catch(function () { /* ignore */ });
		}, 2000);
	}

	// Scrolled to the bottom of a product page without doing anything.
	if (page.type === 'product') {
		window.addEventListener('scroll', function () {
			if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 150) fire('footer_reached', false);
		}, { passive: true });
	}

	// Close to the free-shipping threshold: offer one small item that completes the cart.
	// A gap up to the store setting, or up to half the threshold, is worth an offer (e.g. 130 ₪ of 299 ₪).
	function freeShipWindow() { return Math.max(C.freeShipGap || 0, (C.freeShipMin || 0) * 0.5); }
	function checkFreeShip() {
		if (!C.freeShipMin || !C.freeShipGap) return;
		cartGap(function (gap, sub) {
			if (sub > 0 && gap > 0 && gap <= freeShipWindow()) fire('freeship_gap', true, { gap: gap });
		});
	}
	if (window.jQuery) window.jQuery(document.body).on('added_to_cart', function () { setTimeout(checkFreeShip, 1500); });
	if (page.type === 'cart') setTimeout(checkFreeShip, 2500);

	function cartIdle() { setTimeout(function () { if (Date.now() - lastActivity > 6000 || page.type === 'cart') fire('cart_idle', true); }, 10000); }
	if (window.jQuery) window.jQuery(document.body).on('added_to_cart', cartIdle);
	document.body.addEventListener('wc-blocks_added_to_cart', cartIdle);
	if (page.type === 'cart') cartIdle();

	// Arrived from social apps (in-app browsers) or price-comparison sites.
	var ua = navigator.userAgent || '', ref = document.referrer || '';
	if (pages === 1) {
		if (/Instagram|FBAN|FBAV|TikTok|musical_ly|BytedanceWebview/i.test(ua) || /instagram\.|facebook\.|tiktok\./i.test(ref)) {
			setTimeout(function () { fire('social_visitor', true); }, 3000);
		} else if (/zap\.co\.il|wisebuy|google\.[^/]+\/shopping|shopping\.google/i.test(ref)) {
			setTimeout(function () { fire('comparison_visitor', true); }, 3000);
		}
	}

	// Stuck: no scrolling or touching for a while.
	setInterval(function () {
		if ((Date.now() - lastActivity) / 1000 >= (C.idleSeconds || 12) && !document.hidden) fire('idle', false);
	}, 2000);

	// Returning visitor (extended privacy mode with consent only).
	if (LS && prevVisitProduct && pages === 1 && prevVisitProduct.id !== page.product_id && Date.now() - prevVisitProduct.t > 3600000) {
		setTimeout(function () { fire('returning', true); }, 2500);
	}

	dot.hidden = true;
})();
