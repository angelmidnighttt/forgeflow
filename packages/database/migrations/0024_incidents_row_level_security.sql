-- Alerts, incidents and notifications are tenant rows (docs/adr/ADR-0002).
ALTER TABLE alert_rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE alert_rules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY alert_rules_tenant ON alert_rules
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE alerts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY alerts_tenant ON alerts
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE incidents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE incidents FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY incidents_tenant ON incidents
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE incident_alerts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE incident_alerts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY incident_alerts_tenant ON incident_alerts
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE incident_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE incident_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY incident_events_tenant ON incident_events
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
-- The timeline is a record: entries are added, never edited or removed (cascades from an
-- incident being deleted still apply, as the owner's).
REVOKE UPDATE, DELETE, TRUNCATE ON incident_events FROM forgeflow_app;
--> statement-breakpoint
ALTER TABLE notification_rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE notification_rules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY notification_rules_tenant ON notification_rules
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
ALTER TABLE notification_deliveries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE notification_deliveries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY notification_deliveries_tenant ON notification_deliveries
  USING (organization_id = forgeflow_current_organization_id())
  WITH CHECK (organization_id = forgeflow_current_organization_id());
--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON notification_deliveries FROM forgeflow_app;
--> statement-breakpoint

-- An alert webhook names its integration in the URL and nothing else: before the token can be
-- checked (in that organization's context), the integration's organization must be known. Only
-- active integrations of an alert kind answer; nothing else about them is returned.
CREATE FUNCTION forgeflow_alert_integration_organization(p_integration_id uuid)
  RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog
  AS $$
  SELECT i.organization_id FROM public.integrations i
   WHERE i.id = p_integration_id AND i.kind IN ('alertmanager', 'webhook') AND i.status = 'active'
$$;
--> statement-breakpoint

-- After the token is checked: records the delivery once per (kind, delivery id) and queues its
-- processing in the same transaction (docs/adr/ADR-0003). webhook_deliveries takes no direct
-- inserts from the api role, so this is the way in, as forgeflow_record_webhook_delivery is
-- for GitHub.
CREATE FUNCTION forgeflow_record_alert_delivery(
  p_integration_id uuid,
  p_delivery_id text,
  p_payload jsonb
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
      )
    )
    RETURNING id INTO v_event;
  UPDATE public.webhook_deliveries SET outbox_event_id = v_event WHERE id = v_delivery;
  PERFORM pg_notify('forgeflow_outbox', 'alerts.received');
  RETURN QUERY SELECT v_delivery, true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION forgeflow_alert_integration_organization(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forgeflow_alert_integration_organization(uuid) TO forgeflow_app;
--> statement-breakpoint
REVOKE ALL ON FUNCTION forgeflow_record_alert_delivery(uuid, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forgeflow_record_alert_delivery(uuid, text, jsonb) TO forgeflow_app;
