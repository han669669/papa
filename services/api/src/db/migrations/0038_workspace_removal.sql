-- An Owner can give up the rest of the 30 days. Keep the tenant's records until
-- storage confirms deletion. The daily removal can read the same work after a fault.
BEGIN;

ALTER POLICY organisations_purge_read ON organisations
  USING (
    current_setting('app.org_purge', true) = 'on'
    AND (status = 'removing' OR (status = 'closed' AND closed_at < now() - interval '30 days'))
  );

COMMIT;
