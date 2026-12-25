-- Which captured tables have a primary key, and which columns form it.
--
-- sink-<node>-mutable.json uses `pk.mode: record_key` with an empty `pk.fields`, so
-- the Kafka record key of every upserted table is that table's PRIMARY KEY.
-- A captured table without one yields null keys, and the JDBC sink rejects
-- the record. Run this on each node to settle `accounts` and `settings`
-- instead of trusting the candidate keys in sql/schema.sql:
--
--   mysql -h HOST -u scan -p fiatgodx_scan < sql/verify-keys.sql
--
-- Any row whose primary_key reads '** NO PRIMARY KEY **' is a table the
-- mutable sink cannot upsert until it is given one.

SELECT
  t.TABLE_NAME AS table_name,
  COALESCE(
    GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ', '),
    '** NO PRIMARY KEY **'
  ) AS primary_key
FROM information_schema.TABLES AS t
LEFT JOIN information_schema.KEY_COLUMN_USAGE AS k
  ON k.TABLE_SCHEMA = t.TABLE_SCHEMA
 AND k.TABLE_NAME = t.TABLE_NAME
 AND k.CONSTRAINT_NAME = 'PRIMARY'
WHERE t.TABLE_SCHEMA = DATABASE()
  AND t.TABLE_TYPE = 'BASE TABLE'
GROUP BY t.TABLE_NAME
ORDER BY t.TABLE_NAME;
