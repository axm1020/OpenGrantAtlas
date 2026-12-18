-- Explicitly network-shared capacity from verified, discoverable partner profiles only.
CREATE INDEX partner_capacity_network_window_idx
  ON partner_capacity_events(window_end, window_start, organization_id)
  WHERE action = 'declared' AND share_with_network = true;

CREATE VIEW partner_capacity_directory_public WITH (security_barrier = true) AS
WITH latest AS (
  SELECT DISTINCT ON (declaration_id) *
    FROM partner_capacity_events
   ORDER BY declaration_id, created_at DESC, id DESC
)
SELECT p.organization_id,
       p.public_name,
       p.website_url,
       p.sectors AS profile_sectors,
       p.geographies AS profile_geographies,
       p.capabilities AS profile_capabilities,
       p.verification_status,
       p.network_visibility,
       capacity.declaration_id,
       capacity.capability,
       capacity.sector,
       capacity.geography,
       capacity.capacity_quantity,
       capacity.capacity_unit,
       capacity.window_start,
       capacity.window_end,
       capacity.share_with_network
  FROM latest capacity
  JOIN partner_profiles p ON p.organization_id = capacity.organization_id
 WHERE capacity.action = 'declared'
   AND capacity.share_with_network = true
   AND capacity.window_end > now()
   AND p.network_visibility = 'discoverable'
   AND p.verification_status = 'verified';
