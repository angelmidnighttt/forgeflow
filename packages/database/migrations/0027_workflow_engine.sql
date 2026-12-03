CREATE SCHEMA "wf";
--> statement-breakpoint
CREATE TABLE "wf"."clock" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"offset" interval DEFAULT '0' NOT NULL,
	CONSTRAINT "clock_single_row" CHECK ("wf"."clock"."id")
);
--> statement-breakpoint
CREATE TABLE "wf"."events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"organization_id" uuid NOT NULL,
	"type" text NOT NULL,
	"data" jsonb,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wf"."runs" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"workflow_name" text NOT NULL,
	"workflow_version" integer NOT NULL,
	"queue" text DEFAULT 'default' NOT NULL,
	"status" text NOT NULL,
	"input" jsonb NOT NULL,
	"output" jsonb,
	"error" jsonb,
	"available_at" timestamp with time zone NOT NULL,
	"waiting_for" text,
	"lease_owner" text,
	"lease_token" bigint DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"concurrency_key" text,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"claim_count" integer DEFAULT 0 NOT NULL,
	"deadline_at" timestamp with time zone,
	"trace_context" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "runs_organization_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "runs_status_check" CHECK ("wf"."runs"."status" IN ('pending', 'running', 'sleeping', 'waiting', 'completed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "wf"."signals" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"payload" jsonb,
	"dedup_key" text NOT NULL,
	"consumed_by" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "signals_run_dedup_key" UNIQUE("run_id","dedup_key")
);
--> statement-breakpoint
CREATE TABLE "wf"."steps" (
	"run_id" text NOT NULL,
	"organization_id" uuid NOT NULL,
	"step_key" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"output" jsonb,
	"error" jsonb,
	"wake_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "steps_pkey" PRIMARY KEY("run_id","step_key"),
	CONSTRAINT "steps_run_seq_key" UNIQUE("run_id","seq"),
	CONSTRAINT "steps_kind_check" CHECK ("wf"."steps"."kind" IN ('step', 'sleep', 'signal', 'now', 'uuid', 'cancel')),
	CONSTRAINT "steps_status_check" CHECK ("wf"."steps"."status" IN ('scheduled', 'completed', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "wf"."events" ADD CONSTRAINT "events_run_fkey" FOREIGN KEY ("organization_id","run_id") REFERENCES "wf"."runs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wf"."runs" ADD CONSTRAINT "runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wf"."signals" ADD CONSTRAINT "signals_run_fkey" FOREIGN KEY ("organization_id","run_id") REFERENCES "wf"."runs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wf"."steps" ADD CONSTRAINT "steps_run_fkey" FOREIGN KEY ("organization_id","run_id") REFERENCES "wf"."runs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_run_idx" ON "wf"."events" USING btree ("run_id","id");--> statement-breakpoint
CREATE INDEX "events_type_at_idx" ON "wf"."events" USING btree ("type","at");--> statement-breakpoint
CREATE INDEX "runs_claimable_idx" ON "wf"."runs" USING btree ("queue","available_at") WHERE "wf"."runs"."status" IN ('pending', 'sleeping', 'waiting');--> statement-breakpoint
CREATE INDEX "runs_leased_idx" ON "wf"."runs" USING btree ("queue","lease_expires_at") WHERE "wf"."runs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "runs_concurrency_key" ON "wf"."runs" USING btree ("organization_id","concurrency_key") WHERE "wf"."runs"."concurrency_key" IS NOT NULL AND "wf"."runs"."status" NOT IN ('completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE INDEX "runs_organization_created_idx" ON "wf"."runs" USING btree ("organization_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "runs_finished_idx" ON "wf"."runs" USING btree ("finished_at") WHERE "wf"."runs"."finished_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "signals_pending_idx" ON "wf"."signals" USING btree ("run_id","name","id") WHERE "wf"."signals"."consumed_by" IS NULL;