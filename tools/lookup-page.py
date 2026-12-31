#!/usr/bin/env python3
"""Build /review/lookup -- the worklist of groups whose rules we do not have.

Rebuilt 31 December after searching the group archive in ~/GIT/jagg-fb-groups.
The first version of this page sent Aaron at all 217 groups equally. It should
not have: the archive already holds a captured About for about half of them, so
half the list was work already done. Four day rules were recovered from it
outright, and one of the page's own top targets turned out to be a group in
Perth, Western Australia.

So the list is ordered by what we HOLD, not by what we want:

  nothing on file   -- About never captured, or Facebook returned "none
                       returned". We know nothing. Read these.
  a line or two     -- a short About is on file and names no day. Weak:
                       a short About may simply have been truncated.
  read and silent   -- a full About is on file and says nothing about days.
                       Low value; listed last so it can be skipped.

The archive is a sibling checkout, not part of this repo. With it missing every
group falls to "nothing on file", which is the safe way to be wrong.

Usage:  tools/lookup-page.py
"""
import json, re, os, html, sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')
ARCH = os.path.expanduser('~/GIT/jagg-fb-groups')

DAY = (r'(mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|'
       r'sundays?|weekends?|weekdays?)')
AD = (r'(advertis\w*|promot\w*|business\w*|self.?promo\w*|\bads?\b|sell\w*|'
      r'\bsales?\b|vendor\w*|market\w*|shout.?out\w*|flyer\w*)')


def norm(s):
    """Copy of scripts_norm.norm -- the archive may not be present."""
    s = (s or '').lower()
    s = re.sub(r"['‘’ʼ`]", '', s)
    s = re.sub(r'[^a-z0-9]+', ' ', s).strip()
    prev = None
    while prev != s:
        prev, s = s, re.sub(r'\b([a-z]) ([a-z])\b', r'\1\2', s)
    return s


def archive_about():
    """{normalised name: captured About text} from the November rules harvest."""
    p = os.path.join(ARCH, 'data', 'jagg-group-rules.json')
    if not os.path.exists(p):
        print('NOTE: %s missing -- every group falls to "nothing on file"' % p,
              file=sys.stderr)
        return {}
    return {norm(g['name']): (g.get('about') or '').strip()
            for g in json.load(open(p))}


def weekend_reads(G):
    """Weekend-capable groups Jacob cannot post to, because he is not a member.

    Two sources, because they arrived two different ways: the November muse
    verdicts (archive), and rows that tools/ingest-rules-csv.py added from a
    hand-read CSV with status "Not joined". Both mean the same thing -- the rule
    permits a weekend post and the membership does not exist yet.
    """
    out = []
    for g in G:
        if str(g.get('status') or '').startswith('Not joined'):
            ds = (g.get('days') or '')
            if 'Sat' in ds or 'Sun' in ds:
                out.append({'n': g['n'], 'm': g.get('m') or 0, 'u': g.get('u') or '',
                            'read_on': '2026-12-31', 'verdict': 'NOT JOINED',
                            'why': '%s \u2014 %s' % (ds, (g.get('cap') or g.get('cond') or ''))})
    out += _muse_weekend_reads()
    return sorted(out, key=lambda g: -(g['m'] or 0))


def _muse_weekend_reads():
    """Groups a muse read found a weekend ad rule for, that we are NOT in."""
    p = os.path.join(ARCH, 'data', 'read_verdicts.json')
    if not os.path.exists(p):
        return []
    V = [x for x in json.load(open(p))['verdicts'] if isinstance(x, dict)]
    jl = os.path.join(ARCH, 'data', 'joinlist_v2.json')
    info = {norm(x['name']): x for x in json.load(open(jl))} if os.path.exists(jl) else {}
    out = []
    for x in V:
        why = x.get('why') or ''
        if re.search(r'(saturday|sunday|weekend)', why, re.I) and re.search(AD, why, re.I):
            j = info.get(norm(x['name'])) or {}
            out.append({'n': x['name'], 'why': why, 'verdict': x.get('verdict') or '',
                        'read_on': x.get('read_on') or '', 'm': j.get('members') or 0,
                        'u': j.get('url') or ''})
    return sorted(out, key=lambda g: -(g['m'] or 0))


def tier_of(g, about):
    """What we hold on this group's posting days."""
    t = about.get(norm(g['n']), '')
    if not t or t == 'none returned' or len(t) < 60:
        return 'none'
    if any(re.search(DAY, s, re.I) and re.search(AD, s, re.I)
           for s in re.split(r'(?<=[.!?])\s+|\n+', t)):
        return 'rule'                     # should already be in the registry
    return 'thin' if len(t) < 150 else 'silent'


def about_url(u):
    u = (u or '').rstrip('/')
    return u + '/about' if u else ''


def rows(gs, note=False):
    out = []
    for g in gs:
        u = about_url(g.get('u'))
        name = ('<a href="%s" target="_blank" rel="noopener">%s</a>'
                % (html.escape(u, quote=True), html.escape(g['n'])) if u
                else '%s <span class="nolink">search by name — no link on file</span>'
                % html.escape(g['n']))
        out.append(
            '<tr><td class="ck"><input type="checkbox"></td>'
            '<td class="nm">%s<span class="tw">%s</span></td>'
            '<td class="mm">%s</td><td class="st">%s</td></tr>'
            % (name, html.escape(g.get('town') or ''),
               format(g.get('m') or 0, ','),
               html.escape(g.get('status') or '')))
    return ''.join(out)


def jrows(gs):
    out = []
    for g in gs:
        u = (g.get('u') or '').rstrip('/')
        name = ('<a href="%s" target="_blank" rel="noopener">%s</a>'
                % (html.escape(u, quote=True), html.escape(g['n'])) if u
                else html.escape(g['n']))
        out.append('<tr><td class="nm">%s<span class="tw">read %s</span></td>'
                   '<td class="mm">%s</td><td class="wy">%s</td></tr>'
                   % (name, html.escape(g['read_on']),
                      format(g.get('m') or 0, ',') if g.get('m') else '—',
                      html.escape(g['why'][:190])))
    return ''.join(out)


def main():
    src = open(os.path.join(REVIEW, 'rules.html')).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S) or \
        re.search(r'(\[\s*\{.*\}\s*\])', src, re.S)
    G = json.loads(m.group(1))
    about = archive_about()

    pool = [g for g in G if g.get('pool') and g.get('promo') != 'banned']
    work = [g for g in pool
            if (g.get('days') or '—').strip() == '—'
            or 'NOT CAPTURED' in str(g.get('rule', ''))]
    for g in work:
        g['_t'] = tier_of(g, about)
    by = lambda t: sorted([g for g in work if g['_t'] == t], key=lambda x: -(x.get('m') or 0))
    none, thin, silent = by('none'), by('thin'), by('silent')
    wk = weekend_reads(G)
    tot = lambda L: format(sum(g.get('m') or 0 for g in L), ',')

    page = '''<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>JAGG — groups we have no rules for</title>
<style>
 :root{--ground:#F3F5F8;--ink:#0B1A2B}
 *{box-sizing:border-box}
 body{margin:0;background:var(--ground);color:var(--ink);
  font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
 .top{background:#0B1A2B;color:#fff;padding:26px 18px}
 .in{max-width:900px;margin:0 auto}
 h1{margin:0 0 6px;font-size:26px}
 .top p{margin:6px 0 0;color:#C3CCDA;font-size:14px;max-width:70ch}
 .wrap{max-width:900px;margin:0 auto;padding:22px 18px 70px}
 h2{font-size:17px;margin:34px 0 4px}
 h2 .n{color:#64748B;font-weight:600;font-size:14px}
 .lede{color:#475569;font-size:14px;margin:0 0 12px;max-width:72ch}
 table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;
  overflow:hidden;box-shadow:0 1px 3px rgba(11,26,43,.10)}
 th,td{text-align:left;padding:9px 12px;border-bottom:1px solid #E6EAF0;font-size:14px}
 th{background:#F8FAFC;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#64748B}
 tr:last-child td{border-bottom:0}
 .ck{width:34px}.mm{width:92px;text-align:right;color:#475569;white-space:nowrap}
 .st{width:210px;color:#64748B;font-size:13px}
 .wy{color:#334155;font-size:13px}
 .nm a{color:#0B1A2B;font-weight:700;text-decoration:none}
 .nm a:hover{text-decoration:underline}
 .tw{display:block;color:#94A3B8;font-size:12px}
 .nolink{font-weight:600;color:#B45309;font-size:12px}
 tr:has(input:checked){opacity:.45}
 .ask{background:#FEF3C7;border:1px solid #F59E0B;color:#78350F;border-radius:10px;
  padding:12px 14px;margin:16px 0 0;font-size:14px;line-height:1.55}
 .win{background:#DCFCE7;border:1px solid #16A34A;color:#14532D;border-radius:10px;
  padding:12px 14px;margin:16px 0 0;font-size:14px;line-height:1.55}
 .skip{opacity:.62}
 details summary{cursor:pointer;font-weight:700;padding:8px 0}
 @media(max-width:640px){.st{display:none}}
</style>
<div class="top"><div class="in">
 <h1>Groups we have no rules for</h1>
 <p>Each name links straight to that group&rsquo;s <b>About</b> tab, which is where
 Facebook groups put their posting-day rules &mdash; not the Rules tab.
 What to look for: <b>which days</b> business or advertising posts are allowed,
 and <b>how often</b>. Send over anything you find and it goes into the planner.</p>
 <p>Ordered by what we already hold. <b>Start at the top</b> &mdash; the last
 section is groups whose About we have already read, and can be skipped.</p>
</div></div>
<div class="wrap">
 <div class="win"><b>Searched the archive first, 31 December.</b> The November
 harvest had saved About text for 323 groups, which was never mined for day
 rules. Four came out of it (Long Island Community &amp; Neighbors &mdash;
 Fridays; Sayville Community NY and Bayport Blue Point &mdash; Mondays;
 Amityville NY &mdash; Monday and Wednesday) and are now in the planner. None of
 them were weekends, and every weekend rule the archive holds was already on
 record &mdash; so the saved data is mined out.</div>

 <div class="ask"><b>Why Saturday and Sunday stay thin.</b> A group with no day
 rule on record is posted Monday to Friday only &mdash; the safe default, and the
 reason the weekend is light. But the archive search found the remaining weekend
 capacity is mostly in groups Jacob has <b>not joined</b>, not in groups we have
 failed to read. See the last section.</div>

 <h2>1. Nothing on file <span class="n">&mdash; @NONE_N@ groups, @NONE_M@ members</span></h2>
 <p class="lede">About was never captured for these, or Facebook returned nothing
 when it was asked. We hold no day rule and no evidence there isn&rsquo;t one.
 <b>These are the whole job</b> &mdash; everything below is lower value.</p>
 <table><tr><th></th><th>Group</th><th>Members</th><th>What we hold</th></tr>@NONE_R@</table>

 <h2>2. A line or two on file <span class="n">&mdash; @THIN_N@ groups, @THIN_M@ members</span></h2>
 <p class="lede">A short About is on file and names no day &mdash; but short may
 just mean truncated, so it is not proof. Worth a look after section 1.</p>
 <table><tr><th></th><th>Group</th><th>Members</th><th>What we hold</th></tr>@THIN_R@</table>

 <h2 class="skip">3. Read already, and silent on days <span class="n">&mdash; @SIL_N@ groups, @SIL_M@ members</span></h2>
 <p class="lede skip">A full About is on file for each of these and none of it
 mentions posting days. Reading them again is unlikely to turn anything up.
 Listed for completeness.</p>
 <details class="skip"><summary>Show @SIL_N@ already-read groups</summary>
 <table><tr><th></th><th>Group</th><th>Members</th><th>What we hold</th></tr>@SIL_R@</table>
 </details>

 <h2>Weekend groups already read &mdash; but not joined <span class="n">&mdash; @WK_N@</span></h2>
 <p class="lede">Each of these permits a weekend advertising post and
 <b>Jacob is not a member</b>, so none of them can be posted to. Joining is what
 turns these into Saturday and Sunday slots &mdash; no amount of further reading
 will. Every weekend group he IS in is already on this week&rsquo;s plan.</p>
 <table><tr><th>Group</th><th>Members</th><th>What the read found</th></tr>@WK_R@</table>
</div>
'''
    for k, v in (('@NONE_N@', str(len(none))), ('@NONE_M@', tot(none)), ('@NONE_R@', rows(none)),
                 ('@THIN_N@', str(len(thin))), ('@THIN_M@', tot(thin)), ('@THIN_R@', rows(thin)),
                 ('@SIL_N@', str(len(silent))), ('@SIL_M@', tot(silent)), ('@SIL_R@', rows(silent)),
                 ('@WK_N@', '%d groups' % len(wk)), ('@WK_R@', jrows(wk))):
        page = page.replace(k, v)
    open(os.path.join(REVIEW, 'lookup.html'), 'w').write(page)
    print('wrote lookup.html')
    print('  nothing on file : %3d  (%s members)' % (len(none), tot(none)))
    print('  a line or two   : %3d  (%s members)' % (len(thin), tot(thin)))
    print('  read and silent : %3d  (%s members)' % (len(silent), tot(silent)))
    print('  weekend reads not joined: %d' % len(wk))
    print('  TOTAL worklist  : %3d' % len(work))


if __name__ == '__main__':
    main()
