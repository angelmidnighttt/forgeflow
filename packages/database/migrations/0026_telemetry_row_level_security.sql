-- Query templates, investigations and evidence are tenant rows (docs/adr/ADR-0002).
ALTER TABLE query_templates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE query_templates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY query_templates_tenant ON query_templates
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE investigations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE investigations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY investigations_tenant ON investigations
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE ai_evidence ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ai_evidence FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_evidence_tenant ON ai_evidence
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
-- Evidence is a record of what was found: written once, never edited or removed (cascades from
-- an incident being deleted still apply, as the owner's).
REVOKE UPDATE, DELETE, TRUNCATE ON ai_evidence FROM forgeflow_app;
--> statement-breakpoint

-- The webhook paths now take the trace context of the request that received the delivery
-- (`p_trace`, W3C traceparent / tracestate), kept in the outbox payload as `_trace` so the
-- worker's handling continues that trace. It defaults to null: the api of the version before
-- (still running while the new version is deployed) calls them with the old arguments.
DROP FUNCTION forgeflow_record_webhook_delivery(text, text, text, text, text, jsonb);
--> statement-breakpoint
CREATE FUNCTION forgeflow_record_webhook_delivery(
  p_provider text,
  p_delivery_id text,
  p_event text,
  p_action text,
  p_installation_id text,
  p_payload jsonb,
  p_trace jsonb DEFAULT NULL
) RETURNS TABLE (delivery_id uuid, created boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
-- The output column delivery_id has the name of a table column: column references win.
#variable_conflict use_column
DECLARE
  v_organization uuid;
  v_integration uuid;
  v_delivery uuid;
  v_event uuid;
BEGIN
  SELECT i.organization_id, i.id INTO v_organization, v_integration
    FROM public.integrations i
   WHERE i.kind = p_provider AND i.external_id = p_installation_id;

  INSERT INTO public.webhook_deliveries
      (provider, delivery_id, event, action, installation_id, organization_id, integration_id)
    VALUES
      (p_provider, p_delivery_id, p_event, p_action, p_installation_id, v_organization, v_integration)
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id INTO v_delivery;

  IF v_delivery IS NULL THEN
    RETURN QUERY
      SELECT d.id, false FROM public.webhook_deliveries d
       WHERE d.provider = p_provider AND d.delivery_id = p_delivery_id;
    RETURN;
  END IF;

  INSERT INTO public.outbox_events (organization_id, topic, payload)
    VALUES (
      v_organization,
      p_provider || '.webhook',
      jsonb_build_object(
        'deliveryId', v_delivery,
        'event', p_event,
        'action', p_action,
        'installationId', p_installation_id,
        'integrationId', v_integration,
        'body', p_payload
      ) || CASE WHEN p_trace IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('_trace', p_trace) END
    )
    RETURNING id INTO v_event;
  UPDATE public.webhook_deliveries SET outbox_event_id = v_event WHERE id = v_delivery;
  PERFORM pg_notify('forgeflow_outbox', p_provider || '.webhook');
  RETURN QUERY SELECT v_delivery, true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION forgeflow_record_webhook_delivery(text, text, text, text, text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forgeflow_record_webhook_delivery(text, text, text, text, text, jsonb, jsonb) TO forgeflow_app;
--> statement-breakpoint
DROP FUNCTION forgeflow_record_alert_delivery(uuid, text, jsonb);
--> statement-breakpoint
CREATE FUNCTION forgeflow_record_alert_delivery(
  p_integration_id uuid,
  p_delivery_id text,
  p_payload jsonb,
  p_trace jsonb DEFAULT NULL
) RETURNS TABLE (delivery_id uuid, created boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_organization uuid;
  v_kind text;
  v_delivery uuid;
  v_event uuid;
BEGIN
  SELECT i.organization_id, i.kind INTO v_organization, v_kind
    FROM public.integrations i
   WHERE i.id = p_integration_id AND i.kind IN ('alertmanager', 'webhook') AND i.status = 'active';
  IF v_organization IS NULL THEN
    RAISE EXCEPTION 'no active alert integration %', p_integration_id USING ERRCODE = 'no_data_found';
  END IF;

  INSERT INTO public.webhook_deliveries
      (provider, delivery_id, event, action, organization_id, integration_id)
    VALUES (v_kind, p_delivery_id, 'alerts', p_payload ->> 'status', v_organization, p_integration_id)
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id INTO v_delivery;

  IF v_delivery IS NULL THEN
    RETURN QUERY
      SELECT d.id, false FROM public.webhook_deliveries d
       WHERE d.provider = v_kind AND d.delivery_id = p_delivery_id;
    RETURN;
  END IF;

  INSERT INTO public.outbox_events (organization_id, topic, payload)
    VALUES (
      v_organization,
      'alerts.received',
      jsonb_build_object(
        'deliveryId', v_delivery,
        'integrationId', p_integration_id,
        'kind', v_kind,
        'body', p_payload
      ) || CASE WHEN p_trace IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('_trace', p_trace) END
    )
    RETURNING id INTO v_event;
  UPDATE public.webhook_deliveries SET outbox_event_id = v_event WHERE id = v_delivery;
  PERFORM pg_notify('forgeflow_outbox', 'alerts.received');
  RETURN QUERY SELECT v_delivery, true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION forgeflow_record_alert_delivery(uuid, text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forgeflow_record_alert_delivery(uuid, text, jsonb, jsonb) TO forgeflow_app;
