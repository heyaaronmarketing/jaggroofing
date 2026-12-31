#!/usr/bin/env python3
"""Fold a hand-read rules CSV into public/review/rules.html.

Aaron reads group About tabs on muse and hands back a CSV. This puts it into the
registry rather than me retyping it, so the next batch is one command.

Expected columns (extra ones are ignored, missing ones are skipped):
  group_name, group_id, group_url, members_dec29 / members, visibility,
  allowed_days, eligibility_notes, promo_rule_verbatim

Matching is by group_id first and normalised name second, because two Perth
groups in this data have near-identical names and the IDs are what told them
apart. A row that matches nothing is added as a NOT-JOINED row: the rule goes on
record with pool:false, so joining later is a one-field change instead of
another read.

A row whose eligibility_notes say JAGG does not qualify takes the group OUT of
the pool. That is the point of the column -- Huntington Matters Community Forum
is 62,000 members, allows ads on exactly the two days we are short of, and
restricts them to Town of Huntington businesses. It had taken eight placements.

Usage:  tools/ingest-rules-csv.py FILE.csv [--dry-run]
"""
import csv, json, re, os, sys, argparse

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RULES = os.path.join(REPO, 'public', 'review', 'rules.html')
DAYS = [('mon', 'Mon'), ('tue', 'Tue'), ('wed', 'Wed'), ('thu', 'Thu'),
        ('fri', 'Fri'), ('sat', 'Sat'), ('sun', 'Sun')]
ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
# phrases that mean "this group is not available to JAGG", not "posting is limited"
DISQUALIFY = re.compile(r'(does not qualify|doesn.t qualify|out of scope|out of area)', re.I)

# A stated no-advertising rule is RECORDED, never acted on. Aaron's call on
# 31 December, and the numbers back him: of the 24 groups whose rules say no
# promo, 0% are still members, but that holds for the 17 never posted to as
# much as the 7 that were, so posting is not the variable; and every one of the
# 128 groups posted to twice or more is still a member. A rule text is not
# evidence that a post will be removed. Only a fact is: the post taken down, an
# admin refusing, or the account removed from the group. So this flags the
# group and leaves it in rotation.
BANNED = re.compile(r'\b(no (advertis|promot|solicit|business post|self.?promo|spam)'
                    r'|not? (advertis|promot|solicit)'
                    r'|advertis\w*,? ?(is|are)? ?(not|never) (allowed|permitted)'
                    r'|(prohibit|forbidden|banned)'
                    r'|zero tolerance for (ads|advertis|promo))', re.I)
UNREADABLE = ('not readable', 'unreadable', 'could not read', 'not read')


def banned(days_raw, verbatim, elig):
    """Did the read come back saying this group will not take a promo post?"""
    if (days_raw or '').strip().upper() in ('NONE', 'NO', 'NEVER'):
        return True
    return bool(BANNED.search(verbatim or '') or BANNED.search(elig or ''))


def norm(s):
    s = (s or '').lower()
    s = re.sub(r"['‘’ʼ`]", '', s)
    s = re.sub(r'[^a-z0-9]+', ' ', s).strip()
    prev = None
    while prev != s:
        prev, s = s, re.sub(r'\b([a-z]) ([a-z])\b', r'\1\2', s)
    return s


MONTHLY = re.compile(r'(\d+\w* of (each|the|every) month|each month|every month|monthly'
                     r'|once a month|first \w+ of the month)', re.I)


def parse_days(s):
    """'Saturday & Sunday' -> 'Sat/Sun'.  'Weekends' -> 'Sat/Sun'.

    Ranges matter: "Fri midnight-Sun midnight" names Friday and Sunday and means
    the whole weekend. Reading only the day words turned East Islip 11730 into
    Fri/Sun and would have dropped a Saturday it is allowed to post on.

    Two traps the 31 December read walked into:
      - "15th of each month" came back as Mon, because 'mon' sits inside
        'month'. Holbrook Moms would have been posted to every Monday on the
        strength of a rule that allows one day a month. Day words are matched
        on a word boundary now, and a monthly rule returns no day at all --
        the caller sets a 30-day gap and puts the wording on the card instead.
      - "Any day" came back empty, which allowed_weekdays() reads as "no rule
        on record" and holds to Mon-Fri. Three groups that say in writing they
        take a post any day were losing their weekends to that.
    """
    t = (s or '').lower().strip()
    if not t:
        return ''
    if MONTHLY.search(t):
        return ''                      # not a weekday rule; the caller handles it
    if re.fullmatch(r'any( ?day| ?time)?s?', t) or 'any day' in t or 'any time' in t:
        return 'Any day'
    found = {full for key, full in DAYS if re.search(r'\b' + key, t)}
    if 'weekend' in t:
        found |= {'Sat', 'Sun'}
    if 'weekday' in t:
        found |= {'Mon', 'Tue', 'Wed', 'Thu', 'Fri'}
    # a dash or "to"/"until" between two day words spans every day between them
    if re.search(r'[-\u2013\u2014]|\bto\b|\buntil\b', t) and len(found) >= 2:
        seen = [full for key, full in DAYS if re.search(r'\b' + key, t)]
        pos = [ORDER.index(d) for d in seen]
        found |= set(ORDER[min(pos):max(pos) + 1])
    return '/'.join(d for d in ORDER if d in found)


def load():
    src = open(RULES).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S)
    G = json.loads(m.group(1))
    if json.dumps(G, ensure_ascii=False, separators=(',', ':')) != m.group(1):
        sys.exit('rules.html JSON does not round-trip -- refusing to write')
    return src, m, G


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('csvfile')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    src, m, G = load()
    # Match on the group ID out of the URL. This used to read the 'g' field,
    # which is a GRADE letter (T, F, C...) and only ever held an ID on two rows
    # by accident, so every match really fell through to the name -- and a group
    # that had renamed itself quietly became a second registry row.
    def url_id(g):
        m = re.search(r'/groups/(\d+)', g.get('u') or '')
        return m.group(1) if m else None
    by_id = {url_id(g): g for g in G if url_id(g)}
    by_name = {norm(g['n']): g for g in G}

    changes, added, unchanged = [], [], 0
    bans, unreadable, monthly = [], [], []
    for r in csv.DictReader(open(a.csvfile)):
        name = (r.get('group_name') or '').strip()
        if not name:
            continue
        gid = (r.get('group_id') or '').strip()
        mem = (r.get('members_dec29') or r.get('members') or '').strip()
        mem = int(re.sub(r'[^0-9]', '', mem) or 0)
        days = parse_days(r.get('allowed_days'))
        elig = (r.get('eligibility_notes') or '').strip()
        verb = (r.get('promo_rule_verbatim') or '').strip()
        url = (r.get('group_url') or '').strip()
        vis = (r.get('visibility') or '').strip().lower()
        bad = bool(DISQUALIFY.search(elig))

        g = by_id.get(gid) or by_name.get(norm(name))
        if not g:
            g = {'n': name, 'g': gid, 'u': url, 'm': mem, 'days': days,
                 'promo': 'allowed', 'pool': False, 'gap': None,
                 'status': 'Not joined — rule on record',
                 'rule': verb, 'cond': elig, 'cap': '', 'notes': '',
                 'all': '', 'asks': None, 'band': '', 'county': '', 'mi': None,
                 'pw': '', 'sched': 0, 'town': '',
                 'vis': (r.get('visibility') or '').strip().lower(),
                 'why': 'read %s: rule allows posting, Jacob is not a member'
                        % os.path.basename(a.csvfile)}
            G.append(g)
            added.append((name, mem, days))
            continue

        d = []
        narrowed = []
        def setf(k, v):
            if v not in (None, '') and g.get(k) != v:
                if k == 'days':
                    was = set((g.get(k) or '').split('/'))
                    now = set(v.split('/'))
                    if was - now and was != {''}:
                        narrowed.append('DAYS NARROWED %r -> %r (loses %s)'
                                        % (g.get(k), v, '/'.join(sorted(was - now))))
                d.append('%s %r -> %r' % (k, g.get(k), v))
                g[k] = v

        setf('days', days)
        setf('m', mem)
        if MONTHLY.search(r.get('allowed_days') or '') or \
           MONTHLY.search((r.get('eligibility_notes') or '')[:200]):
            # No weekday model can say "the 15th". A 30-day gap at least keeps
            # the cadence the group asked for, and the wording goes on the card.
            if (g.get('gap') or 0) < 30:
                d.append('gap %r -> 30 (monthly rule)' % g.get('gap'))
                g['gap'] = 30
            monthly.append(name)
        # 'rule' holds the group's FULL rules as harvested -- every clause, not
        # just the advertising one. The CSV carries the advertising clause only,
        # so writing it into 'rule' would throw away the rest (Huntington
        # Matters' Tuesday pet-adoption rule, Mom Life's Saturday sellers
        # thread). The operative line goes in 'cap', where the planner and the
        # card both read it, and 'rule' is left alone.
        setf('cap', verb)
        if elig and elig not in (g.get('cond') or ''):
            merged = ' | '.join(x for x in [(g.get('cond') or '').strip(), elig] if x)
            d.append('cond += %r' % elig)
            g['cond'] = merged
        stamp = 'read %s' % os.path.basename(a.csvfile)
        if stamp not in (g.get('notes') or ''):
            g['notes'] = ' | '.join(x for x in [(g.get('notes') or '').strip(), stamp] if x)
        if not g.get('u') and url:
            setf('u', url)
        if vis in UNREADABLE:
            # Nothing was read, so claim nothing. Left as it stands the group
            # keeps its 'Untested' status and its weekday-only default, instead
            # of being promoted to "Allowed with limits" on a blank row.
            unreadable.append(name)
        elif bad:
            if g.get('pool') is not False:
                d.append('pool %r -> False' % g.get('pool'))
                g['pool'] = False
            setf('status', 'Not eligible \u2014 see cond')
            setf('why', elig)
        elif banned(r.get('allowed_days'), verb, elig):
            # Flagged, NOT pulled: pool and promo are left exactly as they are.
            setf('status', 'Rules say no promo \u2014 testing anyway')
            setf('why', 'rule on record says no advertising (%s); kept in '
                        'rotation at Aaron\'s call 2026-12-31, to be pulled '
                        'only on a fact: post removed, admin refusal, or '
                        'removal from the group'
                        % (verb or elig or 'wording not captured')[:90])
            bans.append((name, mem))
        else:
            setf('status', 'Allowed with limits')
            setf('promo', 'allowed')
        if d:
            changes.append((name, mem, narrowed + d))
        else:
            unchanged += 1

    for name, mem, d in changes:
        print('%s  (%s members)' % (name, format(mem, ',')))
        for line in d:
            print('    ' + line)
    print('\nadded as NOT JOINED: %d' % len(added))
    for name, mem, days in added:
        print('    %-52s %-9s %s' % (name[:52], format(mem, ','), days))
    print('\nFLAGGED, still in rotation, rules say no advertising: %d' % len(bans))
    for name, mem in bans:
        print('    %-52s %s members' % (name[:52], format(mem, ',')))
    print('monthly-only rule, gap set to 30 days: %d' % len(monthly))
    for name in monthly:
        print('    %s' % name[:60])
    print('could not be read, left untouched: %d' % len(unreadable))
    for name in unreadable:
        print('    %s' % name[:60])
    print('changed: %d   already correct: %d   registry now: %d'
          % (len(changes), unchanged, len(G)))

    if a.dry_run:
        print('\n--dry-run: nothing written')
        return
    out = json.dumps(G, ensure_ascii=False, separators=(',', ':'))
    open(RULES, 'w').write(src[:m.start(1)] + out + src[m.end(1):])
    print('\nwrote rules.html')


if __name__ == '__main__':
    main()
