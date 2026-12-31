#!/usr/bin/env python3
"""Create an empty week page for plan-week.py to splice into.

plan-week.py's splice() only REPLACES day sections that already exist, so a
week with no page at all dies in splice() -- and by then add_links() has already
written its link records, which is how week 14 left 18 orphan entries in
worker/index.js on 31 December. Build the shell first, then plan into it.

The shell is week 14's, with its day sections swapped for empty ones and the
week nav restated. Every other week page's nav strip is updated too, so the new
weeks are reachable from all of them.

Usage:  tools/new-week.py --week 15 --from 2027-01-13 [--days 7]
"""
import re, os, sys, datetime, argparse

REVIEW = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                      'public', 'review')
MODEL = 'week14.html'


def label(d0, d1):
    """'Jan 6-12', or 'Jan 27-Feb 2' when the week crosses a month."""
    a = d0.strftime('%b %-d')
    b = d1.strftime('%-d') if d0.month == d1.month else d1.strftime('%b %-d')
    return '%s–%s' % (a, b)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--from', dest='frm', required=True)
    ap.add_argument('--days', type=int, default=7)
    a = ap.parse_args()

    path = os.path.join(REVIEW, 'week%d.html' % a.week)
    if os.path.exists(path):
        sys.exit('%s already exists' % path)
    d0 = datetime.date.fromisoformat(a.frm)
    dates = [d0 + datetime.timedelta(days=i) for i in range(a.days)]
    d1 = dates[-1]

    # a day belongs to exactly one page -- plan-week refuses otherwise
    for f in sorted(os.listdir(REVIEW)):
        if not re.match(r'week\d+\.html$', f):
            continue
        have = set(re.findall(r'<section class="day" data-date="([^"]+)"',
                              open(os.path.join(REVIEW, f)).read()))
        clash = [d.isoformat() for d in dates if d.isoformat() in have]
        if clash:
            sys.exit('%s already carries %s' % (f, ', '.join(clash)))

    s = open(os.path.join(REVIEW, MODEL)).read()
    first = s.find('<section class="day"')
    end = s.find('</main>')
    empty = ''.join(
        '<section class="day" data-date="%s"><h2>%s, %s<span class="dcount">'
        '0 posts · 0 groups · 0 members</span></h2></section>'
        % (d.isoformat(), d.strftime('%A'), d.strftime('%B %-d').replace(' 0', ' '))
        for d in dates)
    s = s[:first] + empty + s[end:]

    s = re.sub(r'<title>[^<]*</title>', '<title>JAGG · Week %d</title>' % a.week, s)
    s = re.sub(r'(<h1[^>]*>).*?(</h1>)',
               lambda m: '%sWeek %d · %s to %s%s'
               % (m.group(1), a.week, d0.strftime('%a %b %-d'),
                  d1.strftime('%-d') if d0.month == d1.month else d1.strftime('%b %-d'),
                  m.group(2)), s, count=1, flags=re.S)
    s = re.sub(r'<p>\d+ posts to \d+ groups\.',
               '<p>0 posts to 0 groups.', s, count=1)

    newtab = '<a class="wtab" href="/review/week%d">%s</a>' % (a.week, label(d0, d1))
    for f in sorted(os.listdir(REVIEW)) + ['week%d.html' % a.week]:
        if not re.match(r'week\d+\.html$', f):
            continue
        p = os.path.join(REVIEW, f)
        t = s if f == 'week%d.html' % a.week else open(p).read()
        if 'href="/review/week%d"' % a.week not in t:
            t = t.replace('<span class="wsep">Old plan',
                          newtab + '<span class="wsep">Old plan', 1)
        # exactly one tab carries 'on', and it is this page's own
        t = re.sub(r'<a class="wtab on" href="/review/week(\d+)">',
                   r'<a class="wtab" href="/review/week\1">', t)
        t = t.replace('<a class="wtab" href="/review/week%d">'
                      % int(re.search(r'\d+', f).group()),
                      '<a class="wtab on" href="/review/week%d">'
                      % int(re.search(r'\d+', f).group()), 1)
        if f == 'week%d.html' % a.week:
            s = t
        else:
            open(p, 'w').write(t)
    open(path, 'w').write(s)
    print('wrote %s: %s to %s (%d empty days)'
          % (path, d0.isoformat(), d1.isoformat(), len(dates)))


if __name__ == '__main__':
    main()
