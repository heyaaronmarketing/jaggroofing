#!/usr/bin/env python3
"""Swap the post a single card carries, keeping its slug, groups and time.

Needed whenever two cards on one day end up with the same copy -- which is what
happens when two separately-planned pages are merged, or when a card has to
change after Jacob has already queued its neighbours. Re-running the weekly
planner would renumber every slug on the page and throw away the marks he has
made, so this edits one card in place instead.

Usage:
  tools/reskin-card.py --week 13 --slug d1875 --post "Once the crew leaves"
  tools/reskin-card.py --week 13 --slug d1875 --list
"""
import re, html, argparse, os, sys, importlib.util

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')
spec = importlib.util.spec_from_file_location('pw', os.path.join(REPO, 'tools', 'plan-week.py'))
pw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pw)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--slug', required=True)
    ap.add_argument('--post')
    ap.add_argument('--list', action='store_true')
    a = ap.parse_args()

    lib = pw.post_library()
    pool = sorted(t for t in lib if t not in pw.SEASONAL and t not in pw.RETIRED)
    if a.list or not a.post:
        print('\n'.join('  ' + t for t in pool))
        return
    if a.post not in lib:
        sys.exit('no such post: %r\nAvailable:\n%s' % (a.post, '\n'.join('  '+t for t in pool)))
    v = lib[a.post]

    path = os.path.join(REVIEW, 'week%d.html' % a.week)
    s = open(path).read()
    m = re.search(r'<article class="card[^"]*">(?:(?!</article>).)*?data-slug="%s"'
                  r'(?:(?!</article>).)*?</article>' % re.escape(a.slug), s, re.S)
    if not m:
        sys.exit('week%d.html has no card for %s' % (a.week, a.slug))
    card = m.group(0)
    was = html.unescape(re.search(r'<span class="pt">([^<]*)</span>', card).group(1))
    url = 'https://go.jagg-roofing.com/' + a.slug
    esc = lambda x: html.escape(x, quote=True)

    hp = [pw.GREETING.sub('Hey Long Island,', p) for p in v['html']]
    pl = [pw.GREETING.sub('Hey Long Island,', p) for p in v['plain']]
    copy = ''.join('<p>%s</p>' % p for p in hp) + \
        '<p>%s<br><a class="lnk nosel" href="%s">%s</a></p>' % (esc(v['cta']), url, url)
    dcopy = '&#10;&#10;'.join(esc(p) for p in pl + [v['cta']]) + '&#10;' + esc(url)

    new = re.sub(r'<span class="pt">[^<]*</span>',
                 '<span class="pt">%s</span>' % esc(a.post), card, count=1)
    new = re.sub(r'<div class="copy">.*?</div><div class="grid">',
                 '<div class="copy">%s</div><div class="grid">' % copy, new, count=1, flags=re.S)
    new = re.sub(r'data-copy="[^"]*"', 'data-copy="%s"' % dcopy, new, count=1)
    new = re.sub(r'(class="cell (?:c-ov )?)p\d+(-\d")', r'\1%s\2' % v['photo'], new)
    new = re.sub(r'images/post\d+-photos', 'images/%s-photos' % v['zip'], new)

    open(path, 'w').write(s[:m.start()] + new + s[m.end():])
    print('%s: %r -> %r  (photos %s)' % (a.slug, was, a.post, v['zip']))


if __name__ == '__main__':
    main()
