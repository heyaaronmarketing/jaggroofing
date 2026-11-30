-- The one lead we had was a job id, a town and a trade. When its phone number
-- did not reach AccuLynx there was nowhere else to look, because we stored
-- none of the submission. These columns mean a CRM hiccup, a dropped phone or
-- a wrong field mapping costs an evening's reconciliation, not the lead.
ALTER TABLE leads ADD COLUMN name TEXT;
ALTER TABLE leads ADD COLUMN phone TEXT;
ALTER TABLE leads ADD COLUMN email TEXT;
ALTER TABLE leads ADD COLUMN street1 TEXT;
ALTER TABLE leads ADD COLUMN state TEXT;
ALTER TABLE leads ADD COLUMN zip TEXT;
-- 1 when the number was attached to the AccuLynx contact as a real phone
-- entry, 0 when it only survived as free text in the note.
ALTER TABLE leads ADD COLUMN phone_to_crm INTEGER;
