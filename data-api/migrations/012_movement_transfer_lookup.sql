CREATE INDEX agent_movements_exchange_transfer_lookup
  ON agent_movements(
    workspace_id,
    (legacy_record_json->>'sourceMovementKey'),
    timestamp_ms DESC
  )
  WHERE operation = 'exchange'
    AND status = 'complete'
    AND legacy_record_json->>'transferType' = 'last-deposit';
