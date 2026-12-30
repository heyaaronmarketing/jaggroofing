#!/usr/bin/env python3
"""Build /review/lookup -- the worklist of groups whose rules we do not have.

Two weekend permissions turned up on 30 December in group About sections that
the harvest never read: one group advertises on Sundays and Wednesdays, another
on any day but Sunday. Both had sat on Mon-Fri because "no day rule on record"
is the planner's safe default.

About was captured for only 21 of 488 groups, and 3 of those 21 carried a day
rule. That is where the day rules live, and it is mostly unread -- so this page
links straight to each group's About tab, newest unknowns and biggest reach
first, for Jacob or Aaron to work through.

Usage:  tools/lookup-page.py
"""
import json, re, os, html, datetime

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')


def about_url(u):
    u = (u or '').rstrip('/')
    return u + '/about' if u else ''


def rows(gs):
    out = []
    for g in gs:
        u = about_url(g.get('u'))
        # a few registry records carry no URL; an <a href=""> just reloads this
        # page, so name them as something to find by hand instead.
        name = ('<a href="%s" target="_blank" rel="noopener">%s</a>'
                % (html.escape(u, quote=True), html.escape(g['n'])) if u
                else '%s <span class="nolink">search by name \u2014 no link on file</span>'
                % html.escape(g['n']))
        out.append(
            '<tr><td class="ck"><input type="checkbox"></td>'
            '<td class="nm">%s<span class="tw">%s</span></td>'
            '<td class="mm">%s</td><td class="st">%s</td></tr>'
            % (name, html.escape(g.get('town') or ''), format(g.get('m') or 0, ','),
               html.escape(g.get('status') or '')))
    return ''.join(out)


def main():
    src = open(os.path.join(REVIEW, 'rules.html')).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S) or re.search(r'(\[\s*\{.*\}\s*\])', src, re.S)
    G = json.loads(m.group(1))
    pool = [g for g in G if g.get('pool') and g.get('promo') != 'banned']
    never = sorted([g for g in pool if 'NOT CAPTURED' in str(g.get('rule', ''))],
                   key=lambda x: -(x.get('m') or 0))
    noday = sorted([g for g in pool if (g.get('days') or '—').strip() == '—'
                    and 'NOT CAPTURED' not in str(g.get('rule', ''))],
                   key=lambda x: -(x.get('m') or 0))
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
 h2{font-size:17px;margin:30px 0 4px}
 h2 .n{color:#64748B;font-weight:600;font-size:14px}
 .lede{color:#475569;font-size:14px;margin:0 0 12px;max-width:72ch}
 table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;
  overflow:hidden;box-shadow:0 1px 3px rgba(11,26,43,.10)}
 th,td{text-align:left;padding:9px 12px;border-bottom:1px solid #E6EAF0;font-size:14px}
 th{background:#F8FAFC;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#64748B}
 tr:last-child td{border-bottom:0}
 .ck{width:34px}.mm{width:92px;text-align:right;color:#475569;white-space:nowrap}
 .st{width:210px;color:#64748B;font-size:13px}
 .nm a{color:#0B1A2B;font-weight:700;text-decoration:none}
 .nm a:hover{text-decoration:underline}
 .tw{display:block;color:#94A3B8;font-size:12px}
 .nolink{font-weight:600;color:#B45309;font-size:12px}
 input:checked ~ *{opacity:.4}
 tr:has(input:checked){opacity:.45}
 .ask{background:#FEF3C7;border:1px solid #F59E0B;color:#78350F;border-radius:10px;
  padding:12px 14px;margin:16px 0 0;font-size:14px;line-height:1.55}
 @media(max-width:640px){.st{display:none}}
</style>
<div class="top"><div class="in">
 <h1>Groups we have no rules for</h1>
 <p>Each name links straight to that group&rsquo;s <b>About</b> tab, which is where
 Facebook groups put their posting-day rules. Two were found there on 30 December
 &mdash; one allows business posts on Sundays and Wednesdays, another on any day
 but Sunday &mdash; and both had been sitting on weekdays only.</p>
 <p>What to look for: <b>which days</b> business or advertising posts are allowed,
 and <b>how often</b>. Anything you find, send it over and it goes into the planner.</p>
</div></div>
<div class="wrap">
 <div class="ask"><b>Why this matters for Saturday and Sunday.</b> A group with no
 day rule on record is posted Monday to Friday only &mdash; that is the safe
 default and it is why Saturday is thin. Every weekend permission found here is a
 group that can be posted on the two days we have almost nothing for.</div>

 <h2>1. Never read at all <span class="n">&mdash; @NEV_N@ groups, @NEV_M@ members</span></h2>
 <p class="lede">The rules harvest hit a Facebook rate limit before reaching these.
 We hold nothing on them: not the days, not whether promotion is allowed.
 Highest value to check.</p>
 <table><tr><th></th><th>Group</th><th>Members</th><th>What we hold</th></tr>@NEV_R@</table>

 <h2>2. Read, but silent on days <span class="n">&mdash; @NOD_N@ groups, @NOD_M@ members</span></h2>
 <p class="lede">Their Rules section was read and says nothing about which days
 business posts are allowed. The answer is usually in About, which was captured
 for only 21 of the 488 groups.</p>
 <table><tr><th></th><th>Group</th><th>Members</th><th>What we hold</th></tr>@NOD_R@</table>
</div>
'''
    for k, v in (('@NEV_N@', str(len(never))), ('@NEV_M@', tot(never)),
                 ('@NEV_R@', rows(never)), ('@NOD_N@', str(len(noday))),
                 ('@NOD_M@', tot(noday)), ('@NOD_R@', rows(noday))):
        page = page.replace(k, v)
    open(os.path.join(REVIEW, 'lookup.html'), 'w').write(page)
    print('wrote lookup.html: %d never-read + %d no-day-rule = %d groups'
          % (len(never), len(noday), len(never) + len(noday)))


if __name__ == '__main__':
    main()
