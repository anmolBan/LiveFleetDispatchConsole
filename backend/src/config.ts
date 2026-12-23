export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://fleet:fleet@127.0.0.1:5433/fleet',
  port: Number(process.env.PORT ?? 4000),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
};
