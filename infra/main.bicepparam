using 'main.bicep'

// Non-secret settings. The two secrets are read from environment variables at deploy time,
// so they never get written into this file or the repo:
//   $env:PG_ADMIN_PASSWORD = '...'; $env:DISCORD_CLIENT_SECRET = '...'
param discordClientId = '1574225630847827988'
param adminDiscordIds = '94583691266756608'
param postgresAdminPassword = readEnvironmentVariable('PG_ADMIN_PASSWORD')
param discordClientSecret = readEnvironmentVariable('DISCORD_CLIENT_SECRET')

// Production's custom domain (docs/SETUP-AZURE.md section 12). Set prodCertificateName once the portal has made the
// certificate: with prodDomain set and no certificate name, a deploy would drop the domain from the app.
param prodDomain = 'bettercontainers.app'
param prodCertificateName = ''

// The app's own Postgres role, without BYPASSRLS (docs/SETUP-AZURE.md section 13). Once db/app-role.sql has made it,
// set $env:APP_DB_PASSWORD before every deployment.
param appDbLogin = 'bc_app'
param appDbPassword = readEnvironmentVariable('APP_DB_PASSWORD')
