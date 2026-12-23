export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://fleet:fleet@127.0.0.1:5433/fleet',
  osrmUrl: process.env.OSRM_URL ?? 'http://127.0.0.1:5001',
  simulatorKey: process.env.SIMULATOR_KEY ?? 'local-simulator-key',
  port: Number(process.env.PORT ?? 4000),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
};
