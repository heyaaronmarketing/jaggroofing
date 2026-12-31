#!/usr/bin/env python3
"""Reconcile the registry against Jacob's actual Facebook group membership.

Aaron exports his group list ("group collections") and hands it over. Until
31 December nothing checked the registry against it, and the answer was ugly:
106 of 285 pool groups -- 37% -- were groups he is not a member of, taking 22%
of every future placement. The 8:00 AM card on 1 January was eight groups and
NOT ONE of them was a group he is in, which is how Aaron found it.

GPP marks a CARD done, not a group, so a group he is not in fails quietly while
the card still gets ticked. 32 of the 106 look "posted" for exactly that reason,
once each, which is what a single failed deal looks like. Membership is the
authority here, not the done marks.

Matching is by group ID out of the URL first -- names drift, IDs do not -- and
falls back to the normalised name for the handful of registry rows with no URL.

Usage:  tools/sync-membership.py FILE.csv [--dry-run]
       The export is git-ignored and lives outside this public repo, in
       ~/GIT/jagg-fb-groups/data/membership_<date>.csv -- it is his whole
       membership, not just the posting pool.
Columns: "group link" (carries /groups/<id>/), name, size
"""
import csv, json, re, os, sys, argparse

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RULES = os.path.join(REPO, 'public', 'review', 'rules.html')
NOT_MEMBER = 'Not a member — off the membership export'


def norm(s):
    s = (s or '').lower()
    s = re.sub(r"['‘’ʼ`]", '', s)
    s = re.sub(r'[^a-z0-9]+', ' ', s).strip()
    prev = None
    while prev != s:
        prev, s = s, re.sub(r'\b([a-z]) ([a-z])\b', r'\1\2', s)
    return s


def gid(u):
    m = re.search(r'/groups/(\d+)', u or '')
    return m.group(1) if m else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('csvfile')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    # utf-8-sig: the export carries a BOM, which otherwise names the first
    # column "﻿group link" and every lookup of it raises KeyError.
    rows = [r for r in csv.DictReader(open(a.csvfile, encoding='utf-8-sig'))
            if (r.get('name') or '').strip()]
    mids = {gid(r['group link']) for r in rows if gid(r['group link'])}
    mnames = {norm(r['name']) for r in rows}
    print('membership export: %d groups, %d ids' % (len(rows), len(mids)))

    src = open(RULES).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S)
    G = json.loads(m.group(1))
    if json.dumps(G, ensure_ascii=False, separators=(',', ':')) != m.group(1):
        sys.exit('rules.html JSON does not round-trip -- refusing to write')

    member = lambda g: (gid(g.get('u')) in mids) if gid(g.get('u')) \
        else (norm(g['n']) in mnames)

    out, back = [], []
    for g in G:
        inpool = g.get('pool') and g.get('promo') != 'banned'
        if inpool and not member(g):
            out.append(g)
            g['pool'] = False
            g['status'] = NOT_MEMBER
            g['why'] = ('not on the membership export of %s; a group he is not in '
                        'fails silently while the card is still marked done'
                        % os.path.basename(a.csvfile))
        elif g.get('status') == NOT_MEMBER and member(g):
            back.append(g)                 # he joined it since the last export
            g['pool'] = True
            g['status'] = 'Untested'
            g['why'] = 'back on the membership export of %s' % os.path.basename(a.csvfile)

    print('\ntaken OUT of the pool (not a member): %d  (%s members)'
          % (len(out), format(sum(g.get('m') or 0 for g in out), ',')))
    for g in sorted(out, key=lambda x: -(x.get('m') or 0))[:15]:
        print('   %7s  %s' % (format(g.get('m') or 0, ','), g['n'][:62]))
    if len(out) > 15:
        print('   ...and %d more' % (len(out) - 15))
    print('put BACK in the pool (joined since last export): %d' % len(back))
    for g in back:
        print('   %7s  %s' % (format(g.get('m') or 0, ','), g['n'][:62]))

    pool = [g for g in G if g.get('pool') and g.get('promo') != 'banned']
    print('\npool is now %d groups (%s members)'
          % (len(pool), format(sum(g.get('m') or 0 for g in pool), ',')))

    rid = {gid(g.get('u')) for g in G} | {norm(g['n']) for g in G}
    unknown = [r for r in rows
               if gid(r['group link']) not in rid and norm(r['name']) not in rid]
    print('groups he is IN that the registry has never heard of: %d (%s members)'
          % (len(unknown), format(sum(int(r['size'] or 0) for r in unknown), ',')))

    if a.dry_run:
        print('\n--dry-run: nothing written')
        return
    open(RULES, 'w').write(src[:m.start(1)]
                           + json.dumps(G, ensure_ascii=False, separators=(',', ':'))
                           + src[m.end(1):])
    print('\nwrote rules.html')


if __name__ == '__main__':
    main()
