CREATE TABLE "ai_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"investigation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"title" text NOT NULL,
	"query" text,
	"template_id" uuid,
	"integration_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "ai_evidence_kind_check" CHECK ("ai_evidence"."kind" IN ('metric', 'log', 'trace', 'deployment')),
	CONSTRAINT "ai_evidence_status_check" CHECK ("ai_evidence"."status" IN ('ok', 'truncated', 'empty', 'error'))
);
--> statement-breakpoint
CREATE TABLE "investigations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"status" text NOT NULL,
	"trigger" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"requested_by" uuid,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "investigations_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "investigations_status_check" CHECK ("investigations"."status" IN ('pending', 'running', 'done', 'failed')),
	CONSTRAINT "investigations_trigger_check" CHECK ("investigations"."trigger" IN ('incident_opened', 'manual')),
	CONSTRAINT "investigations_window_check" CHECK ("investigations"."window_start" < "investigations"."window_end")
);
--> statement-breakpoint
CREATE TABLE "query_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"query" text NOT NULL,
	"position" integer NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "query_templates_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "query_templates_kind_check" CHECK ("query_templates"."kind" IN ('metric', 'log', 'trace'))
);
--> statement-breakpoint
ALTER TABLE "ai_evidence" ADD CONSTRAINT "ai_evidence_template_id_query_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."query_templates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_evidence" ADD CONSTRAINT "ai_evidence_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_evidence" ADD CONSTRAINT "ai_evidence_investigation_fkey" FOREIGN KEY ("organization_id","investigation_id") REFERENCES "public"."investigations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_incident_fkey" FOREIGN KEY ("organization_id","incident_id") REFERENCES "public"."incidents"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_templates" ADD CONSTRAINT "query_templates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_templates" ADD CONSTRAINT "query_templates_project_fkey" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_templates" ADD CONSTRAINT "query_templates_integration_fkey" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_evidence_investigation_position_idx" ON "ai_evidence" USING btree ("investigation_id","position");--> statement-breakpoint
CREATE INDEX "investigations_incident_created_idx" ON "investigations" USING btree ("incident_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "query_templates_project_position_idx" ON "query_templates" USING btree ("project_id","position");