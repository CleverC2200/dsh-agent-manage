MATCH (r:入库记录) WHERE r.product_no IN $codes AND r.storage_date < datetime($snapshot_end) RETURN r.id AS id,r.product_no AS material_code,r.storage_date AS storage_date,r.ASH_type AS asn ORDER BY id
