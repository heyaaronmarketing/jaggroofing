#!/usr/bin/env python3
"""Keep every week page's header honest: tab strip, date range, offer banner.

The strip was hand-copied into each page and had drifted badly: week 13 was
missing from it entirely, so the live plan could not be reached by clicking
anything, and week 13's own page highlighted week 12 as current. That is how
Jacob spent a morning working the wrong page.

Labels, order, which tab is current and which week is live are all derived from
the day sections that are actually on each page, so the strip cannot say one
thing while the calendar says another.

Usage:  tools/weeknav.py [--check]
"""
import re, os, datetime, argparse, sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')
MON = {m: i + 1 for i, m in enumerate(
    ['January','February','March','April','May','June','July','August',
     'September','October','November','December'])}
LIVE_FROM = 9           # weeks 1-8 are the retired parallel series

# The banner is page chrome, not a record of what was posted. An archive page
# showing a dead offer sends whoever opens it to a form that says something
# else, so every page carries the current one. Card copy is left as history.
OFFER = ('Replacing your roof this year? We\u2019ll pay the first $1,000 '
         '\u00b7 booked before February 15')
_WDAY = r'(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|Mon|Tue|Wed|Thu|Fri|Sat|Sun) '
WD = re.compile(r'(?:%s)?[A-Z][a-z]{2} \d{1,2} to (?:%s)?(?:[A-Z][a-z]{2} )?\d{1,2}'
                % (_WDAY, _WDAY))


def dates_on(path):
    s = open(path).read()
    out = [datetime.date.fromisoformat(d)
           for d in re.findall(r'<section class="day" data-date="([^"]+)"', s)]
    if out:
        return out
    for m in re.finditer(r'<section class="day"[^>]*>\s*<h2[^>]*>\s*\w+,?\s+(\d{1,2})\s+(\w+)', s):
        d, mo = int(m.group(1)), MON.get(m.group(2))
        if mo:
            out.append(datetime.date(2027 if mo == 1 else 2026, mo, d))
    return out


def label(ds, short):
    a, b = min(ds), max(ds)
    if short:
        return '%s' % a.strftime('%b %-d')
    if a == b:
        return a.strftime('%b %-d')
    if a.month == b.month:
        return '%s–%s' % (a.strftime('%b %-d'), b.strftime('%-d'))
    return '%s–%s' % (a.strftime('%b %-d'), b.strftime('%b %-d'))


def build(today):
    weeks = []
    for f in sorted(os.listdir(REVIEW)):
        m = re.match(r'week(\d+)\.html$', f)
        if not m:
            continue
        n = int(m.group(1))
        ds = dates_on(os.path.join(REVIEW, f))
        if not ds:
            continue
        weeks.append({'n': n, 'file': f, 'ds': ds,
                      'live': n >= LIVE_FROM,
                      # only the live series can be "now" -- the retired pages
                      # overlap these dates and saying two weeks are current is
                      # the exact confusion this strip is meant to end
                      'now': n >= LIVE_FROM and min(ds) <= today <= max(ds)})
    weeks.sort(key=lambda w: (not w['live'], min(w['ds'])))
    return weeks


def strip(weeks, current):
    out = ['<a class="wtab today" href="/review/today">Today</a>']
    for grp, title in ((True, 'Live plan'), (False, 'Old plan · do not post')):
        got = [w for w in weeks if w['live'] == grp]
        if not got:
            continue
        out.append('<span class="wsep">%s</span>' % title)
        for w in got:
            cls = ['wtab']
            if not grp:
                cls.append('old')
            if w['now']:
                cls.append('now')
            if w['n'] == current:
                cls.append('on')
            txt = label(w['ds'], not grp)
            if not grp:
                txt = 'W%d · %s' % (w['n'], txt)
            out.append('<a class="%s" href="/review/week%d">%s</a>'
                       % (' '.join(cls), w['n'], txt))
    # On a phone the strip is wider than the screen and the current week sits at
    # the right-hand end, off-screen. Scrolling it into view on load is the
    # difference between seeing today's plan and not knowing it exists.
    js = ('<script id="wnavjs">(function(){var n=document.querySelector(".wnav"),'
          'a=n&&n.querySelector(".wtab.on");if(a)n.scrollLeft=Math.max(0,'
          'a.offsetLeft-n.clientWidth/2+a.offsetWidth/2);})();</script>')
    return '<div class="wnav">%s</div>%s' % (''.join(out), js)


CSS = ('  .wtab.now{box-shadow:inset 0 0 0 2px #15803D}\n'
       '  .wtab.now::after{content:" \\2022 now";color:#4ADE80;font-weight:800}\n'
       '  .wtab.now.on::after{color:#15803D}\n')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true')
    a = ap.parse_args()
    today = datetime.date.today()
    weeks = build(today)
    if not any(w['now'] for w in weeks):
        print('warning: no week covers %s' % today, file=sys.stderr)
    changed = []
    for w in weeks:
        p = os.path.join(REVIEW, w['file'])
        s = open(p).read()
        new = strip(weeks, w['n'])
        # the wnav holds only <a> and <span>, so a non-greedy </div> is its own
        s2, n = re.subn(r'<div class="wnav">.*?</div>'
                        r'(?:<script id="wnavjs">.*?</script>)?',
                        new, s, count=1, flags=re.S)
        if not n:
            print('no wnav in %s -- skipped' % w['file'], file=sys.stderr)
            continue
        # the h1's own date range, from the days actually on the page
        h1 = re.search(r'<h1>(.*?)</h1>', s2, re.S)
        if h1 and WD.search(h1.group(1)):
            d0, d1 = min(w['ds']), max(w['ds'])
            rng = '%s %s to %s' % (d0.strftime('%a'), d0.strftime('%b %-d'),
                                   d1.strftime('%b %-d') if d1.month != d0.month
                                   else d1.strftime('%-d'))
            fixed = WD.sub(rng, h1.group(1), count=1)
            s2 = s2[:h1.start(1)] + fixed + s2[h1.end(1):]
        s2 = re.sub(r'<div class="offer">.*?</div>',
                    '<div class="offer">%s</div>' % OFFER, s2, count=1, flags=re.S)
        if '.wtab.now{' not in s2:
            i = s2.rfind('</style>')
            s2 = s2[:i] + CSS + s2[i:]
        if s2 != s:
            changed.append(w['file'])
            if not a.check:
                open(p, 'w').write(s2)
    print('%s: %d page(s) %s' % ('would change' if a.check else 'updated',
                                 len(changed), ', '.join(changed) or '-'))
    for w in weeks:
        print('   week%-3d %-14s %s%s' % (w['n'], label(w['ds'], not w['live']),
                                          'live ' if w['live'] else 'old  ',
                                          '<- today' if w['now'] else ''))


if __name__ == '__main__':
    main()
