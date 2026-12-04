-- Remediation rows are tenant rows (docs/adr/ADR-0002, ADR-0008).
ALTER TABLE remediation_actions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE remediation_actions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY remediation_actions_tenant ON remediation_actions
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE automation_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE automation_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY automation_settings_tenant ON automation_settings
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE recommendations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE recommendations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY recommendations_tenant ON recommendations
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE approval_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE approval_requests FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY approval_requests_tenant ON approval_requests
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE approval_votes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE approval_votes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY approval_votes_tenant ON approval_votes
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
-- A vote is a record: cast once, never changed or taken back (the unique index keeps it to one
-- per person). Cascades still apply, as the owner's: a deleted recommendation takes its votes,
-- a deleted account leaves its votes without a voter.
REVOKE UPDATE, DELETE, TRUNCATE ON approval_votes FROM forgeflow_app;
--> statement-breakpoint
ALTER TABLE automation_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE automation_runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY automation_runs_tenant ON automation_runs
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE simulated_executions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE simulated_executions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY simulated_executions_tenant ON simulated_executions
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
-- Switches of the whole installation: the api reads them, only the operators change them (the
-- kill-switch script, as the owner). No row-level security: they belong to no organization.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON platform_flags FROM forgeflow_app;
--> statement-breakpoint
GRANT SELECT ON platform_flags TO forgeflow_app;
--> statement-breakpoint
INSERT INTO platform_flags (name, enabled) VALUES ('automation_kill_switch', false)
  ON CONFLICT (name) DO NOTHING;
