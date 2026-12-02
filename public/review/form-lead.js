/* Shared behaviour for the two short forms.
 *
 * Three jobs.
 *
 * 1. Submit at the end of step 1. Trade, first and last name, phone and
 *    email are enough to
 *    ring somebody back, so that is where the lead is captured. Everything
 *    after it is a bonus we can afford to lose.
 *
 * 2. Ask for the address on step 2, optional. It makes quoting quicker, but
 *    it is the field people abandon on, so it is never allowed to stand
 *    between us and a lead. If they close the tab here, we already have them.
 *
 * 3. Never lose what somebody typed. The top of the mobile page is a Call
 *    button, and tapping it hands the screen to the dialler; iOS can evict
 *    the page while that happens and Facebook's in-app browser is keener on
 *    it than Safari. Anyone who had started typing came back to an empty form
 *    and nothing on our side would have reported it.
 */
(function () {
  var KEY = 'jagg_short_form';
  var MAX_AGE = 6 * 60 * 60 * 1000;   // a stale draft is worse than none

  var step1  = document.getElementById('lead');
  if (!step1) return;
  var step2  = document.getElementById('lead2');
  var thanks = document.getElementById('f_done');

  var tiles  = [].slice.call(step1.querySelectorAll('.tile'));
  var fname  = document.getElementById('f_first');
  var lname  = document.getElementById('f_last');
  var phone  = document.getElementById('f_phone');
  var email  = document.getElementById('f_email');
  var submit = document.getElementById('f_submit');
  var err    = document.getElementById('f_err');

  var street = document.getElementById('f_street');
  var city   = document.getElementById('f_city');
  var state  = document.getElementById('f_state');
  var zip    = document.getElementById('f_zip');
  var send2  = document.getElementById('f_send2');
  var skip2  = document.getElementById('f_skip2');
  var err2   = document.getElementById('f_err2');

  var service = '';
  var sent    = false;     // once it is away, stop remembering it
  var jobId   = null;

  /* ---------------------------------------------------------- remembering */

  function read() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return null;
      var d = JSON.parse(raw);
      if (!d || !d.t || Date.now() - d.t > MAX_AGE) { localStorage.removeItem(KEY); return null; }
      return d;
    } catch (e) { return null; }
  }

  function val(el) { return el ? el.value : ''; }

  function write() {
    // After a successful send the fields still hold their values and pagehide
    // fires on the way out. Without this the draft of a lead already in
    // AccuLynx is written back and offered again on the next visit.
    if (sent) return;
    var fn = val(fname), ln = val(lname), ph = val(phone), em = val(email);
    // Nothing typed and nothing picked is not a draft; writing it would leave
    // an empty row behind on every visit.
    if (!fn && !ln && !ph && !em && !service) { forget(); return; }
    try {
      localStorage.setItem(KEY, JSON.stringify({
        t: Date.now(), first: fn, last: ln, phone: ph, email: em, service: service,
      }));
    } catch (e) { /* private mode, blocked storage: the form still works */ }
  }

  function forget() { try { localStorage.removeItem(KEY); } catch (e) {} }

  function restore() {
    if (sent) return;
    var d = read();
    if (!d) return;
    // A draft saved before the name was split into two fields holds one
    // string. Put the first word in First and the rest in Last rather than
    // dropping what they typed.
    var dFirst = d.first, dLast = d.last;
    if (dFirst === undefined && dLast === undefined && d.name) {
      var parts = String(d.name).trim().split(/\s+/);
      dFirst = parts.shift() || '';
      dLast  = parts.join(' ');
    }
    if (fname && dFirst && !fname.value) fname.value = dFirst;
    if (lname && dLast  && !lname.value) lname.value = dLast;
    if (phone && d.phone && !phone.value) phone.value = d.phone;
    if (email && d.email && !email.value) email.value = d.email;
    if (d.service) pick(d.service, true);
  }

  /* ------------------------------------------------------------- the tiles */

  function pick(value, quiet) {
    service = value;
    tiles.forEach(function (t) {
      var on = t.textContent.trim() === value;
      t.classList.toggle('on', on);
      t.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (!quiet) write();
  }

  tiles.forEach(function (t) {
    t.setAttribute('aria-pressed', 'false');
    t.addEventListener('click', function () { pick(t.textContent.trim()); clearErr(); });
  });

  [fname, lname, phone, email].forEach(function (el) {
    if (!el) return;
    el.addEventListener('input', write);
    el.addEventListener('change', write);
  });

  restore();
  // Coming back from the dialler or Messages. pageshow fires on a restore from
  // the back/forward cache, where 'load' does not.
  window.addEventListener('pageshow', restore);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') restore(); else write();
  });
  window.addEventListener('pagehide', write);

  /* ------------------------------------------------------- step 1: the lead */

  function clearErr() { if (err) { err.textContent = ''; err.hidden = true; } }
  function fail(msg, el) {
    if (err) { err.textContent = msg; err.hidden = false; }
    if (el) el.focus();
  }

  function looksLikeEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v); }

  submit.addEventListener('click', function () {
    clearErr();
    var fn = (val(fname) || '').trim().replace(/\s+/g, ' ');
    var ln = (val(lname) || '').trim().replace(/\s+/g, ' ');
    var em = (val(email) || '').trim();
    var digits = (val(phone) || '').replace(/\D/g, '');
    var national = digits.length === 11 && digits.charAt(0) === '1' ? digits.slice(1) : digits;

    if (!service) return fail('Pick what you need first.');
    if (!fn)      return fail('Please add your first name.', fname);
    if (!ln)      return fail('Please add your last name.', lname);
    if (national.length !== 10)
      return fail('Please enter all 10 digits, including the area code.', phone);
    if (em && !looksLikeEmail(em))
      return fail('That email address does not look right.', email);

    submit.disabled = true;
    var label = submit.textContent;
    submit.textContent = 'Sending…';

    fetch('/api/lead', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        firstName: fn,
        lastName: ln,
        name: fn + ' ' + ln,
        phone: (val(phone) || '').trim(),
        phoneDigits: national,
        countryCode: 'US',
        dialCode: '1',
        email: em,
        street1: '', city: '', state: '', zip: '',
        service: service,
        pageUrl: location.href,
        referrer: document.referrer || '',
        utm: location.search || '',
      }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
      .then(function (res) {
        if (!res.ok || !res.body.ok) throw new Error((res.body && res.body.error) || 'failed');
        sent = true;
        forget();
        jobId = res.body.jobId || null;
        step1.hidden = true;
        document.querySelectorAll('.s1only').forEach(function (el) { el.hidden = true; });
        document.querySelectorAll('.who').forEach(function (el) { el.textContent = fn; });
        // The lead is safe. Step 2 is a bonus, and it says so.
        if (step2) { step2.hidden = false; step2.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
        else if (thanks) thanks.hidden = false;
      })
      .catch(function (e) {
        submit.disabled = false;
        submit.textContent = label;
        fail('That did not send. Please call or text (631) 861-5428 and we will sort it.');
        console.error(e);
      });
  });

  /* --------------------------------------------- step 2: the address, maybe */

  function finish() {
    if (step2) step2.hidden = true;
    if (thanks) { thanks.hidden = false; thanks.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
  }

  if (skip2) skip2.addEventListener('click', finish);

  if (send2) send2.addEventListener('click', function () {
    if (err2) { err2.textContent = ''; err2.hidden = true; }
    var st = (val(street) || '').trim(), ct = (val(city) || '').trim(),
        sv = (val(state) || '').trim(), zp = (val(zip) || '').trim();

    if (!st && !ct && !zp) return finish();   // nothing given is the same as skipping

    send2.disabled = true;
    var label = send2.textContent;
    send2.textContent = 'Sending…';

    fetch('/api/lead-address', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: jobId, street1: st, city: ct, state: sv, zip: zp }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
      .then(function (res) {
        if (!res.ok || !res.body.ok) throw new Error((res.body && res.body.error) || 'failed');
        finish();
      })
      .catch(function (e) {
        // Their lead is already in. Losing the address is not worth a scary
        // message, so say it plainly and let them move on.
        console.error(e);
        send2.disabled = false;
        send2.textContent = label;
        if (err2) {
          err2.textContent = 'We could not save that, but we already have your details — ' +
            'we will ask for the address on the call.';
          err2.hidden = false;
        }
      });
  });
})();
