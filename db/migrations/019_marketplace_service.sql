-- Marketplace becomes a service a server offers, like Stockroom: with it, the editor shows marketplace prices,
-- undercut marks and the Marketplace menu for profiles on that server; without it, none of that. Servers that
-- already price from a marketplace get the service, so nothing changes for anyone today.
ALTER TABLE servers DROP CONSTRAINT servers_services_check;
ALTER TABLE servers ADD CONSTRAINT servers_services_check CHECK (services <@ ARRAY['stockroom', 'marketplace']::text[]);
UPDATE servers SET services = array_append(services, 'marketplace')
 WHERE marketplace_id IS NOT NULL AND NOT ('marketplace' = ANY (services));
