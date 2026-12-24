#!/bin/sh
set -eu
psql -X --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v ON_ERROR_STOP=1 <<'SQL'
\getenv app_user APP_USER
\getenv app_password APP_PASSWORD
BEGIN;
CREATE ROLE :"app_user" LOGIN PASSWORD :'app_password';
CREATE SCHEMA AUTHORIZATION :"app_user";
SET LOCAL ROLE :"app_user";
\i /opt/loveriver/schema.sql
COMMIT;
SQL
