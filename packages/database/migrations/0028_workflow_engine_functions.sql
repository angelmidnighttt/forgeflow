-- The workflow engine's access rules (docs/adr/ADR-0004, docs/architecture/workflow-engine.md).
--
-- The api's role only READS wf.* under row-level security (its organization's runs, for the
-- workflow pages). Every change goes through the SECURITY DEFINER functions below:
-- - tenant functions (start, signal, cancel, retry) act on the organization of the transaction
--   context, inside the caller's transaction;
-- - worker functions (claim, heartbeat, checkpoint, suspend, finish) serve every organization
--   and change a run only while the caller holds its lease: the fencing token (lease_token) must
--   match and the run must be running, or nothing changes and false comes back.
-- Every time comes from wf.now(): the database clock plus wf.clock.offset (tests move it).

INSERT INTO wf.clock DEFAULT VALUES;
--> statement-breakpoint
GRANT USAGE ON SCHEMA wf TO forgeflow_app;
--> statement-breakpoint
GRANT SELECT ON wf.runs, wf.steps, wf.signals, wf.events TO forgeflow_app;
--> statement-breakpoint
ALTER TABLE wf.runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE wf.runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY runs_tenant_read ON wf.runs FOR SELECT
  USING (organization_id = public.forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE wf.steps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE wf.steps FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY steps_tenant_read ON wf.steps FOR SELECT
  USING (organization_id = public.forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE wf.signals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE wf.signals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY signals_tenant_read ON wf.signals FOR SELECT
  USING (organization_id = public.forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE wf.events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE wf.events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY events_tenant_read ON wf.events FOR SELECT
  USING (organization_id = public.forgeflow_current_organization_id());
--> statement-breakpoint

-- ------------------------------------------------------------------------------------- clock
CREATE FUNCTION wf.now() RETURNS timestamptz
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$ SELECT clock_timestamp() + COALESCE((SELECT c."offset" FROM wf.clock c), interval '0') $$;
--> statement-breakpoint

-- ------------------------------------------------------------------- tenant functions (api)

-- Starts a run in the caller's transaction, for the organization of its context. Starting an id
-- that exists gives that run back (created = false). With a concurrency key another unfinished
-- run of the organization holds, nothing is created: busy_with names that run.
CREATE FUNCTION wf.start_run(
  p_id text,
  p_workflow text,
  p_version integer,
  p_queue text,
  p_input jsonb,
  p_concurrency_key text,
  p_delay_ms bigint,
  p_deadline_ms bigint,
  p_trace jsonb
) RETURNS TABLE (run_id text, created boolean, busy_with text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := public.forgeflow_current_organization_id();
  v_now timestamptz := wf.now();
  v_owner uuid;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'wf.start_run needs an organization in the transaction context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO wf.runs AS r (id, organization_id, workflow_name, workflow_version, queue, status,
                            input, available_at, concurrency_key, deadline_at, trace_context,
                            created_at, updated_at)
    VALUES (p_id, v_org, p_workflow, p_version, p_queue, 'pending', p_input,
            v_now + make_interval(secs => GREATEST(COALESCE(p_delay_ms, 0), 0) / 1000.0),
            p_concurrency_key,
            CASE WHEN p_deadline_ms IS NULL THEN NULL
                 ELSE v_now + make_interval(secs => p_deadline_ms / 1000.0) END,
            p_trace, v_now, v_now)
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO wf.events (run_id, organization_id, type, data, at)
      VALUES (p_id, v_org, 'started',
              jsonb_build_object('workflow', p_workflow, 'version', p_version, 'queue', p_queue), v_now);
    PERFORM pg_notify('forgeflow_wf', p_queue);
    RETURN QUERY SELECT p_id, true, NULL::text;
    RETURN;
  END IF;

  SELECT r.organization_id INTO v_owner FROM wf.runs r WHERE r.id = p_id;
  IF v_owner = v_org THEN
    RETURN QUERY SELECT p_id, false, NULL::text;
    RETURN;
  ELSIF v_owner IS NOT NULL THEN
    RAISE EXCEPTION 'workflow run id % is taken', p_id USING ERRCODE = 'unique_violation';
  END IF;
  RETURN QUERY
    SELECT NULL::text, false, r.id FROM wf.runs r
     WHERE r.organization_id = v_org AND r.concurrency_key = p_concurrency_key
       AND r.status NOT IN ('completed', 'failed', 'cancelled')
     LIMIT 1;
  IF NOT FOUND THEN
    -- The run holding the key finished in between: say busy without a name; the caller retries.
    RETURN QUERY SELECT NULL::text, false, ''::text;
  END IF;
END
$$;
--> statement-breakpoint

-- Sends a signal in the caller's transaction. It is kept until a waitForSignal of that name takes
-- it (also when it comes before the run waits); a second signal with the same dedup key is
-- ignored. The run's row is locked first, so a worker putting the run to wait at the same moment
-- either sees this signal or is seen waiting by it (never neither).
-- Returns sent | duplicate | not_found | finished.
CREATE FUNCTION wf.signal_run(p_run_id text, p_name text, p_payload jsonb, p_dedup_key text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := public.forgeflow_current_organization_id();
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
BEGIN
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.organization_id = v_org
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_run.status IN ('completed', 'failed', 'cancelled') THEN RETURN 'finished'; END IF;
  INSERT INTO wf.signals (run_id, organization_id, name, payload, dedup_key, created_at)
    VALUES (p_run_id, v_org, p_name, p_payload, p_dedup_key, v_now)
    ON CONFLICT (run_id, dedup_key) DO NOTHING;
  IF NOT FOUND THEN RETURN 'duplicate'; END IF;
  UPDATE wf.runs SET available_at = v_now, updated_at = v_now
   WHERE id = p_run_id AND status = 'waiting' AND waiting_for = p_name;
  INSERT INTO wf.events (run_id, organization_id, type, data, at)
    VALUES (p_run_id, v_org, 'signal_sent', jsonb_build_object('name', p_name, 'dedupKey', p_dedup_key), v_now);
  PERFORM pg_notify('forgeflow_wf', v_run.queue);
  RETURN 'sent';
END
$$;
--> statement-breakpoint

-- Asks a run to stop: it takes effect at the run's next step boundary, where the workflow may
-- clean up. A run that is not running is woken up for that at once.
-- Returns requested | already_requested | not_found | finished.
CREATE FUNCTION wf.cancel_run(p_run_id text, p_reason text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := public.forgeflow_current_organization_id();
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
BEGIN
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.organization_id = v_org
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_run.status IN ('completed', 'failed', 'cancelled') THEN RETURN 'finished'; END IF;
  IF v_run.cancel_requested THEN RETURN 'already_requested'; END IF;
  UPDATE wf.runs
     SET cancel_requested = true,
         available_at = CASE WHEN status = 'running' THEN available_at ELSE v_now END,
         updated_at = v_now
   WHERE id = p_run_id;
  INSERT INTO wf.events (run_id, organization_id, type, data, at)
    VALUES (p_run_id, v_org, 'cancel_requested', jsonb_build_object('reason', p_reason), v_now);
  PERFORM pg_notify('forgeflow_wf', v_run.queue);
  RETURN 'requested';
END
$$;
--> statement-breakpoint

-- Runs a failed run again from where it failed: completed steps keep their output, the failed
-- step starts over with fresh attempts. Returns retried | not_found | not_failed | busy.
CREATE FUNCTION wf.retry_run(p_run_id text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := public.forgeflow_current_organization_id();
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
BEGIN
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.organization_id = v_org
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_run.status <> 'failed' THEN RETURN 'not_failed'; END IF;
  IF v_run.concurrency_key IS NOT NULL AND EXISTS (
       SELECT 1 FROM wf.runs o
        WHERE o.organization_id = v_org AND o.concurrency_key = v_run.concurrency_key
          AND o.id <> p_run_id AND o.status NOT IN ('completed', 'failed', 'cancelled')) THEN
    RETURN 'busy';
  END IF;
  UPDATE wf.steps SET status = 'scheduled', attempts = 0, error = NULL, wake_at = NULL
   WHERE run_id = p_run_id AND status = 'failed';
  UPDATE wf.runs
     SET status = 'pending', error = NULL, output = NULL, finished_at = NULL,
         available_at = v_now, claim_count = 0, updated_at = v_now,
         deadline_at = CASE WHEN deadline_at IS NULL THEN NULL
                            ELSE v_now + (deadline_at - created_at) END
   WHERE id = p_run_id;
  INSERT INTO wf.events (run_id, organization_id, type, data, at)
    VALUES (p_run_id, v_org, 'retried', NULL, v_now);
  PERFORM pg_notify('forgeflow_wf', v_run.queue);
  RETURN 'retried';
END
$$;
--> statement-breakpoint

-- ----------------------------------------------------------------- worker functions (system)

-- Claims up to p_limit due runs of p_queues: waiting for a worker, woken up, or running under a
-- lease that ran out (its worker is gone: event lease_lost, previous_status 'running'). Each
-- claim increments the fencing token. claimed_at is the database time of the claim.
CREATE FUNCTION wf.claim_runs(p_queues text[], p_limit integer, p_lease_seconds integer, p_owner text)
  RETURNS TABLE (
    id text,
    organization_id uuid,
    workflow_name text,
    workflow_version integer,
    queue text,
    input jsonb,
    lease_token bigint,
    cancel_requested boolean,
    claim_count integer,
    deadline_at timestamptz,
    trace_context jsonb,
    created_at timestamptz,
    claimed_at timestamptz,
    previous_status text
  )
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := wf.now();
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT r.id, r.status AS previous
      FROM wf.runs r
     WHERE r.queue = ANY (p_queues)
       AND ((r.status IN ('pending', 'sleeping', 'waiting') AND r.available_at <= v_now)
         OR (r.status = 'running' AND r.lease_expires_at < v_now))
     ORDER BY r.available_at
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE wf.runs r
       SET status = 'running',
           lease_owner = p_owner,
           lease_token = r.lease_token + 1,
           lease_expires_at = v_now + make_interval(secs => p_lease_seconds),
           claim_count = r.claim_count + 1,
           updated_at = v_now
      FROM due
     WHERE r.id = due.id
    RETURNING r.*, due.previous
  ), logged AS (
    INSERT INTO wf.events (run_id, organization_id, type, data, at)
    SELECT c.id, c.organization_id,
           CASE WHEN c.previous = 'running' THEN 'lease_lost' ELSE 'claimed' END,
           jsonb_build_object('owner', p_owner, 'token', c.lease_token, 'from', c.previous), v_now
      FROM claimed c
  )
  SELECT c.id, c.organization_id, c.workflow_name, c.workflow_version, c.queue, c.input,
         c.lease_token, c.cancel_requested, c.claim_count, c.deadline_at, c.trace_context,
         c.created_at, c.updated_at, c.previous
    FROM claimed c;
END
$$;
--> statement-breakpoint

-- Extends the lease of a run the caller still holds. ok = false: the lease is lost, stop.
CREATE FUNCTION wf.heartbeat(p_run_id text, p_token bigint, p_lease_seconds integer)
  RETURNS TABLE (ok boolean, cancel_requested boolean)
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
  WITH renewed AS (
    UPDATE wf.runs r
       SET lease_expires_at = wf.now() + make_interval(secs => p_lease_seconds)
     WHERE r.id = p_run_id AND r.lease_token = p_token AND r.status = 'running'
    RETURNING r.cancel_requested
  )
  SELECT EXISTS (SELECT 1 FROM renewed), COALESCE((SELECT r.cancel_requested FROM renewed r), false)
$$;
--> statement-breakpoint

-- The checkpoints of a run, for its replay.
CREATE FUNCTION wf.steps_of(p_run_id text)
  RETURNS SETOF wf.steps
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$ SELECT * FROM wf.steps s WHERE s.run_id = p_run_id ORDER BY s.seq $$;
--> statement-breakpoint

-- Writes a checkpoint. A completed step is never written again (its output is final).
-- ok = false: the lease is lost, stop.
CREATE FUNCTION wf.save_step(
  p_run_id text,
  p_token bigint,
  p_step_key text,
  p_seq integer,
  p_kind text,
  p_status text,
  p_attempts integer,
  p_output jsonb,
  p_error jsonb,
  p_wake_at timestamptz,
  p_started_at timestamptz,
  p_event text,
  p_event_data jsonb
) RETURNS TABLE (ok boolean, cancel_requested boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
BEGIN
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.lease_token = p_token AND r.status = 'running'
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false;
    RETURN;
  END IF;
  INSERT INTO wf.steps AS s (run_id, organization_id, step_key, seq, kind, status, attempts,
                             output, error, wake_at, started_at, finished_at)
    VALUES (p_run_id, v_run.organization_id, p_step_key, p_seq, p_kind, p_status, p_attempts,
            p_output, p_error, p_wake_at, COALESCE(p_started_at, v_now),
            CASE WHEN p_status IN ('completed', 'failed') THEN v_now END)
    ON CONFLICT (run_id, step_key) DO UPDATE
      SET status = EXCLUDED.status, attempts = EXCLUDED.attempts, output = EXCLUDED.output,
          error = EXCLUDED.error, wake_at = EXCLUDED.wake_at, finished_at = EXCLUDED.finished_at
      WHERE s.status <> 'completed';
  IF p_event IS NOT NULL THEN
    INSERT INTO wf.events (run_id, organization_id, type, data, at)
      VALUES (p_run_id, v_run.organization_id, p_event, p_event_data, v_now);
  END IF;
  RETURN QUERY SELECT true, v_run.cancel_requested;
END
$$;
--> statement-breakpoint

-- Takes the oldest signal of that name not yet taken, and completes the waiting step with it.
-- received = false: none came yet.
CREATE FUNCTION wf.receive_signal(
  p_run_id text,
  p_token bigint,
  p_step_key text,
  p_seq integer,
  p_name text
) RETURNS TABLE (ok boolean, received boolean, payload jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
  v_signal wf.signals%ROWTYPE;
BEGIN
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.lease_token = p_token AND r.status = 'running'
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, NULL::jsonb;
    RETURN;
  END IF;
  SELECT * INTO v_signal FROM wf.signals g
   WHERE g.run_id = p_run_id AND g.name = p_name AND g.consumed_by IS NULL
   ORDER BY g.id LIMIT 1
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT true, false, NULL::jsonb;
    RETURN;
  END IF;
  UPDATE wf.signals SET consumed_by = p_step_key WHERE id = v_signal.id;
  INSERT INTO wf.steps AS s (run_id, organization_id, step_key, seq, kind, status, attempts,
                             output, started_at, finished_at)
    VALUES (p_run_id, v_run.organization_id, p_step_key, p_seq, 'signal', 'completed', 1,
            jsonb_build_object('timedOut', false, 'payload', v_signal.payload), v_now, v_now)
    ON CONFLICT (run_id, step_key) DO UPDATE
      SET status = 'completed', output = EXCLUDED.output, finished_at = EXCLUDED.finished_at
      WHERE s.status <> 'completed';
  INSERT INTO wf.events (run_id, organization_id, type, data, at)
    VALUES (p_run_id, v_run.organization_id, 'signal_received',
            jsonb_build_object('name', p_name, 'step', p_step_key, 'dedupKey', v_signal.dedup_key), v_now);
  RETURN QUERY SELECT true, true, v_signal.payload;
END
$$;
--> statement-breakpoint

-- Lets go of a run until p_available_at: pending (retry backoff, or released on shutdown),
-- sleeping, or waiting for signal p_waiting_for. A waiting run with that signal already there,
-- or any run asked to cancel, is due at once instead. The row lock orders this with signal_run.
CREATE FUNCTION wf.suspend_run(
  p_run_id text,
  p_token bigint,
  p_status text,
  p_available_at timestamptz,
  p_waiting_for text,
  p_event text,
  p_event_data jsonb
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
  v_available timestamptz := p_available_at;
BEGIN
  IF p_status NOT IN ('pending', 'sleeping', 'waiting') THEN
    RAISE EXCEPTION 'wf.suspend_run: % is not a suspended status', p_status;
  END IF;
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.lease_token = p_token AND r.status = 'running'
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- A new statement: it sees signals committed while this transaction waited for the lock.
  IF v_run.cancel_requested OR (p_status = 'waiting' AND EXISTS (
       SELECT 1 FROM wf.signals g
        WHERE g.run_id = p_run_id AND g.name = p_waiting_for AND g.consumed_by IS NULL)) THEN
    v_available := v_now;
  END IF;
  UPDATE wf.runs
     SET status = p_status, available_at = v_available,
         waiting_for = CASE WHEN p_status = 'waiting' THEN p_waiting_for END,
         lease_owner = NULL, lease_expires_at = NULL, updated_at = v_now
   WHERE id = p_run_id;
  IF p_event IS NOT NULL THEN
    INSERT INTO wf.events (run_id, organization_id, type, data, at)
      VALUES (p_run_id, v_run.organization_id, p_event, p_event_data, v_now);
  END IF;
  IF v_available <= v_now THEN
    PERFORM pg_notify('forgeflow_wf', v_run.queue);
  END IF;
  RETURN true;
END
$$;
--> statement-breakpoint

-- Ends a run: completed (with its output), failed or cancelled (with an error).
CREATE FUNCTION wf.finish_run(
  p_run_id text,
  p_token bigint,
  p_status text,
  p_output jsonb,
  p_error jsonb
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := wf.now();
  v_run wf.runs%ROWTYPE;
BEGIN
  IF p_status NOT IN ('completed', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'wf.finish_run: % is not a final status', p_status;
  END IF;
  SELECT * INTO v_run FROM wf.runs r
   WHERE r.id = p_run_id AND r.lease_token = p_token AND r.status = 'running'
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE wf.runs
     SET status = p_status, output = p_output, error = p_error, finished_at = v_now,
         waiting_for = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = v_now
   WHERE id = p_run_id;
  INSERT INTO wf.events (run_id, organization_id, type, data, at)
    VALUES (p_run_id, v_run.organization_id, p_status,
            CASE WHEN p_error IS NULL THEN NULL ELSE jsonb_build_object('error', p_error) END, v_now);
  RETURN true;
END
$$;
--> statement-breakpoint

-- Deletes runs finished before p_before (their steps, signals and events go with them), at most
-- p_limit at a time. Returns how many.
CREATE FUNCTION wf.purge_finished(p_before timestamptz, p_limit integer)
  RETURNS integer
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
  WITH gone AS (
    DELETE FROM wf.runs r
     WHERE r.id IN (SELECT o.id FROM wf.runs o
                     WHERE o.finished_at IS NOT NULL AND o.finished_at < p_before
                     ORDER BY o.finished_at LIMIT p_limit)
    RETURNING 1)
  SELECT count(*)::integer FROM gone
$$;
--> statement-breakpoint

-- What the metrics report: unfinished runs by queue and status, and how long the oldest due run
-- of each queue has been waiting for a worker (seconds; 0 when none is due).
CREATE FUNCTION wf.stats()
  RETURNS TABLE (queue text, status text, runs bigint, lag_seconds double precision)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
  WITH now_ AS (SELECT wf.now() AS t)
  SELECT r.queue, r.status, count(*),
         COALESCE(EXTRACT(EPOCH FROM (SELECT t FROM now_) - min(r.available_at)
                  FILTER (WHERE r.status IN ('pending', 'sleeping', 'waiting')
                            AND r.available_at <= (SELECT t FROM now_)))::double precision, 0)
    FROM wf.runs r
   WHERE r.finished_at IS NULL
   GROUP BY r.queue, r.status
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION wf.now(), wf.start_run(text, text, integer, text, jsonb, text, bigint, bigint, jsonb),
  wf.signal_run(text, text, jsonb, text), wf.cancel_run(text, text), wf.retry_run(text),
  wf.claim_runs(text[], integer, integer, text), wf.heartbeat(text, bigint, integer),
  wf.steps_of(text),
  wf.save_step(text, bigint, text, integer, text, text, integer, jsonb, jsonb, timestamptz, timestamptz, text, jsonb),
  wf.receive_signal(text, bigint, text, integer, text),
  wf.suspend_run(text, bigint, text, timestamptz, text, text, jsonb),
  wf.finish_run(text, bigint, text, jsonb, jsonb), wf.purge_finished(timestamptz, integer),
  wf.stats() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION wf.now(), wf.start_run(text, text, integer, text, jsonb, text, bigint, bigint, jsonb),
  wf.signal_run(text, text, jsonb, text), wf.cancel_run(text, text), wf.retry_run(text),
  wf.claim_runs(text[], integer, integer, text), wf.heartbeat(text, bigint, integer),
  wf.steps_of(text),
  wf.save_step(text, bigint, text, integer, text, text, integer, jsonb, jsonb, timestamptz, timestamptz, text, jsonb),
  wf.receive_signal(text, bigint, text, integer, text),
  wf.suspend_run(text, bigint, text, timestamptz, text, text, jsonb),
  wf.finish_run(text, bigint, text, jsonb, jsonb), wf.purge_finished(timestamptz, integer),
  wf.stats() TO forgeflow_app;
