DROP INDEX "audit_logs_organization_created_idx";--> statement-breakpoint
DROP INDEX "deployments_project_created_idx";--> statement-breakpoint
DROP INDEX "webhook_deliveries_integration_received_idx";--> statement-breakpoint
CREATE INDEX "audit_logs_organization_created_idx" ON "audit_logs" USING btree ("organization_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "deployments_project_created_idx" ON "deployments" USING btree ("project_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "webhook_deliveries_integration_received_idx" ON "webhook_deliveries" USING btree ("integration_id","received_at" DESC NULLS FIRST);