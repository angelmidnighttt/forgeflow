CREATE TABLE "approval_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"recommendation_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"required_approvals" integer NOT NULL,
	"approver_roles" text[] NOT NULL,
	"allow_self_approval" boolean NOT NULL,
	"requested_by" uuid,
	"approvals" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_requests_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "approval_requests_status_check" CHECK ("approval_requests"."status" IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
	CONSTRAINT "approval_requests_required_check" CHECK ("approval_requests"."required_approvals" BETWEEN 1 AND 5),
	CONSTRAINT "approval_requests_approvals_check" CHECK ("approval_requests"."approvals" >= 0),
	CONSTRAINT "approval_requests_roles_check" CHECK ("approval_requests"."approver_roles" <@ ARRAY['owner', 'admin', 'member', 'viewer']::text[])
);
--> statement-breakpoint
CREATE TABLE "approval_votes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"approval_request_id" uuid NOT NULL,
	"user_id" uuid,
	"decision" text NOT NULL,
	"role" text NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "approval_votes_decision_check" CHECK ("approval_votes"."decision" IN ('approve', 'reject')),
	CONSTRAINT "approval_votes_role_check" CHECK ("approval_votes"."role" IN ('owner', 'admin', 'member', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "automation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"recommendation_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"action_type" text NOT NULL,
	"adapter" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"result" jsonb,
	"external_id" text,
	"external_url" text,
	"external_status" text,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_runs_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "automation_runs_status_check" CHECK ("automation_runs"."status" IN ('executing', 'verifying', 'succeeded', 'failed')),
	CONSTRAINT "automation_runs_type_check" CHECK ("automation_runs"."action_type" IN ('rollback_deployment', 'call_webhook')),
	CONSTRAINT "automation_runs_adapter_check" CHECK ("automation_runs"."adapter" IN ('github_actions', 'webhook', 'simulated'))
);
--> statement-breakpoint
CREATE TABLE "automation_settings" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"kill_switch" boolean DEFAULT false NOT NULL,
	"kill_switch_reason" text,
	"kill_switch_changed_by" uuid,
	"kill_switch_changed_at" timestamp with time zone,
	"approvals" integer DEFAULT 1 NOT NULL,
	"protected_approvals" integer DEFAULT 2 NOT NULL,
	"approval_ttl_minutes" integer DEFAULT 60 NOT NULL,
	"allow_self_approval" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_settings_approvals_check" CHECK ("automation_settings"."approvals" BETWEEN 1 AND 5),
	CONSTRAINT "automation_settings_protected_approvals_check" CHECK ("automation_settings"."protected_approvals" BETWEEN 1 AND 5),
	CONSTRAINT "automation_settings_ttl_check" CHECK ("automation_settings"."approval_ttl_minutes" BETWEEN 5 AND 1440)
);
--> statement-breakpoint
CREATE TABLE "platform_flags" (
	"name" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"reason" text,
	"changed_by" text,
	"changed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "recommendations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"action_id" uuid,
	"action_type" text NOT NULL,
	"adapter" text NOT NULL,
	"action_name" text NOT NULL,
	"parameters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"plan" jsonb NOT NULL,
	"plan_hash" text NOT NULL,
	"title" text NOT NULL,
	"rationale" text,
	"source" text DEFAULT 'manual' NOT NULL,
	"status" text NOT NULL,
	"status_reason" text,
	"requested_by" uuid,
	"workflow_run_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "recommendations_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "recommendations_status_check" CHECK ("recommendations"."status" IN ('awaiting_approval', 'approved', 'rejected', 'expired', 'cancelled', 'blocked', 'executing', 'verifying', 'succeeded', 'failed')),
	CONSTRAINT "recommendations_source_check" CHECK ("recommendations"."source" IN ('manual', 'ai')),
	CONSTRAINT "recommendations_type_check" CHECK ("recommendations"."action_type" IN ('rollback_deployment', 'call_webhook')),
	CONSTRAINT "recommendations_adapter_check" CHECK ("recommendations"."adapter" IN ('github_actions', 'webhook', 'simulated'))
);
--> statement-breakpoint
CREATE TABLE "remediation_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"name" text NOT NULL,
	"action_type" text NOT NULL,
	"adapter" text NOT NULL,
	"integration_id" uuid,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"verification" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "remediation_actions_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "remediation_actions_type_check" CHECK ("remediation_actions"."action_type" IN ('rollback_deployment', 'call_webhook')),
	CONSTRAINT "remediation_actions_adapter_check" CHECK ("remediation_actions"."adapter" IN ('github_actions', 'webhook', 'simulated')),
	CONSTRAINT "remediation_actions_integration_check" CHECK (("remediation_actions"."adapter" = 'simulated') = ("remediation_actions"."integration_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "simulated_executions" (
	"organization_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"outcome" text NOT NULL,
	"calls" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"last_called_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "simulated_executions_organization_id_idempotency_key_pk" PRIMARY KEY("organization_id","idempotency_key"),
	CONSTRAINT "simulated_executions_outcome_check" CHECK ("simulated_executions"."outcome" IN ('success', 'failure'))
);
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_recommendation_fkey" FOREIGN KEY ("organization_id","recommendation_id") REFERENCES "public"."recommendations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_votes" ADD CONSTRAINT "approval_votes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_votes" ADD CONSTRAINT "approval_votes_approval_fkey" FOREIGN KEY ("organization_id","approval_request_id") REFERENCES "public"."approval_requests"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_recommendation_fkey" FOREIGN KEY ("organization_id","recommendation_id") REFERENCES "public"."recommendations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_settings" ADD CONSTRAINT "automation_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_settings" ADD CONSTRAINT "automation_settings_kill_switch_changed_by_users_id_fk" FOREIGN KEY ("kill_switch_changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_action_id_remediation_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."remediation_actions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_incident_fkey" FOREIGN KEY ("organization_id","incident_id") REFERENCES "public"."incidents"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_project_fkey" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_environment_fkey" FOREIGN KEY ("organization_id","environment_id") REFERENCES "public"."environments"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remediation_actions" ADD CONSTRAINT "remediation_actions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remediation_actions" ADD CONSTRAINT "remediation_actions_project_fkey" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remediation_actions" ADD CONSTRAINT "remediation_actions_environment_fkey" FOREIGN KEY ("organization_id","environment_id") REFERENCES "public"."environments"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remediation_actions" ADD CONSTRAINT "remediation_actions_integration_fkey" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "simulated_executions" ADD CONSTRAINT "simulated_executions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_requests_recommendation_key" ON "approval_requests" USING btree ("recommendation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "approval_votes_voter_key" ON "approval_votes" USING btree ("approval_request_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_runs_idempotency_key" ON "automation_runs" USING btree ("organization_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "automation_runs_recommendation_idx" ON "automation_runs" USING btree ("recommendation_id");--> statement-breakpoint
CREATE INDEX "recommendations_organization_created_idx" ON "recommendations" USING btree ("organization_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "recommendations_incident_idx" ON "recommendations" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "remediation_actions_environment_name_key" ON "remediation_actions" USING btree ("environment_id",lower("name"));--> statement-breakpoint
CREATE INDEX "remediation_actions_project_idx" ON "remediation_actions" USING btree ("organization_id","project_id");