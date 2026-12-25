-- Indexes for faster lead listing and note counting.
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);

-- Prevent duplicate enquiries with the same submission_id across concurrent requests and instances.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;
