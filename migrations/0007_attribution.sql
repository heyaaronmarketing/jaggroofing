-- Dec 16 2026: a form submission arrived with no rtw_pid and there was no way
-- to trace it. Two gaps caused that. The click handler only wrote a row when
-- the slug was in LINKS, so a post made from a superseded week page left no
-- record at all; and nothing stored anything that could join a submission back
-- to the click that produced it.

-- Everything a click can tell us, plus whether the slug was one we know.
ALTER TABLE clicks ADD COLUMN ip    TEXT;
ALTER TABLE clicks ADD COLUMN ref   TEXT;
ALTER TABLE clicks ADD COLUMN lang  TEXT;
ALTER TABLE clicks ADD COLUMN asn   TEXT;
ALTER TABLE clicks ADD COLUMN colo  TEXT;
ALTER TABLE clicks ADD COLUMN known INTEGER NOT NULL DEFAULT 1;

-- The same identifying fields on the visit, so a submission with no slug can
-- still be matched to a click by ip + user agent within a sensible window.
ALTER TABLE funnel ADD COLUMN ip      TEXT;
ALTER TABLE funnel ADD COLUMN ua      TEXT;
ALTER TABLE funnel ADD COLUMN ref     TEXT;
ALTER TABLE funnel ADD COLUMN city    TEXT;
ALTER TABLE funnel ADD COLUMN region  TEXT;
ALTER TABLE funnel ADD COLUMN country TEXT;

CREATE INDEX IF NOT EXISTS idx_clicks_ip ON clicks (ip, ts);
CREATE INDEX IF NOT EXISTS idx_funnel_ip ON funnel (ip, ts);
