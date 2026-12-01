/* Shared behaviour for the two short forms.
 *
 * Two jobs. The first is not losing what somebody already typed: the whole top
 * of the mobile page is a Call button, and tapping it hands the screen to the
 * dialler. iOS may evict the page while that happens, and Facebook's in-app
 * browser is more eager about it than Safari. Anybody who had typed their name
 * came back to an empty form and we would never have seen it happen. So every
 * keystroke is written down and put back on return.
 *
 * The second is actually sending the lead. /api/lead is the same endpoint the
 * long form posts to, so a lead from here lands in AccuLynx exactly like any
 * other, with its Facebook slug attached.
 */
(function () {
  var KEY = 'jagg_short_form';
  var MAX_AGE = 6 * 60 * 60 * 1000;   // a stale draft is worse than none

  var form    = document.getElementById('lead');
  if (!form) return;
  var tiles   = [].slice.call(form.querySelectorAll('.tile'));
  var name    = document.getElementById('f_name');
  var phone   = document.getElementById('f_phone');
  var town    = document.getElementById('f_town');      // desktop only
  var submit  = document.getElementById('f_submit');
  var err     = document.getElementById('f_err');
  var done    = document.getElementById('f_done');
  var service = '';
  var sent    = false;   // once it is away, stop remembering it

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

  function write() {
    // After a successful send the fields still hold the values, and pagehide
    // fires on the way out -- without this the draft of a lead already in
    // AccuLynx is written back and offered again on the next visit.
    if (sent) return;
    var n = name ? name.value : '', ph = phone ? phone.value : '',
        tw = town ? town.value : '';
    // Nothing typed and nothing picked is not a draft; writing it just leaves
    // an empty row behind on every visit.
    if (!n && !ph && !tw && !service) { forget(); return; }
    try {
      localStorage.setItem(KEY, JSON.stringify({
        t: Date.now(),
        name: name ? name.value : '',
        phone: phone ? phone.value : '',
        town: town ? town.value : '',
        service: service,
      }));
    } catch (e) { /* private mode, blocked storage: the form still works */ }
  }

  function forget() { try { localStorage.removeItem(KEY); } catch (e) {} }

  function restore() {
    if (sent) return;
    var d = read();
    if (!d) return;
    if (name && d.name && !name.value) name.value = d.name;
    if (phone && d.phone && !phone.value) phone.value = d.phone;
    if (town && d.town && !town.value) town.value = d.town;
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

  [name, phone, town].forEach(function (el) {
    if (!el) return;
    el.addEventListener('input', write);
    el.addEventListener('change', write);
  });

  restore();
  // Coming back from the dialler or Messages. pageshow fires on a restore from
  // the back/forward cache, where 'load' does not.
  window.addEventListener('pageshow', restore);
  window.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') restore(); else write();
  });
  window.addEventListener('pagehide', write);

  /* ------------------------------------------------------------ submitting */

  function clearErr() { if (err) { err.textContent = ''; err.hidden = true; } }
  function fail(msg, el) {
    if (err) { err.textContent = msg; err.hidden = false; }
    if (el) el.focus();
  }

  submit.addEventListener('click', function () {
    clearErr();
    var n = (name.value || '').trim();
    var digits = (phone.value || '').replace(/\D/g, '');
    var national = digits.length === 11 && digits.charAt(0) === '1' ? digits.slice(1) : digits;

    if (!service)            return fail('Pick what you need first.');
    if (n.length < 2)        return fail('Please add your name.', name);
    if (national.length !== 10)
      return fail('Please enter all 10 digits, including the area code.', phone);

    submit.disabled = true;
    var label = submit.textContent;
    submit.textContent = 'Sending…';

    fetch('/api/lead', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: n,
        phone: phone.value.trim(),
        phoneDigits: national,
        countryCode: 'US',
        dialCode: '1',
        email: '',
        street1: '',
        city: town ? town.value.trim() : '',
        state: '',
        zip: '',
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
        form.hidden = true;
        if (done) {
          done.querySelector('.who').textContent = n.split(/\s+/)[0];
          done.hidden = false;
          done.scrollIntoView({ block: 'center' });
        }
      })
      .catch(function (e) {
        submit.disabled = false;
        submit.textContent = label;
        fail('That did not send. Please call or text (631) 861-5428 and we will sort it.');
        console.error(e);
      });
  });
})();
