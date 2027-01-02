-- Local and CI only. The app connects as bc_app, an ordinary (non-superuser) role, because
-- superusers skip row-level security and the tests must prove that security works.
--
-- bc_bypass skips row-level security (BYPASSRLS), like the server admin on Azure Database for PostgreSQL
-- Flexible Server. The tests run again as it to prove the app's own user_id = app_user_id() filters keep users
-- apart even when the database doesn't (db/app-role.sql gives Azure a role without BYPASSRLS).
CREATE ROLE bc_app LOGIN PASSWORD 'bc_app';
CREATE DATABASE bceditor OWNER bc_app;
CREATE DATABASE bceditor_test OWNER bc_app;
CREATE ROLE bc_bypass LOGIN PASSWORD 'bc_bypass' BYPASSRLS;
CREATE DATABASE bceditor_bypass_test OWNER bc_bypass;
