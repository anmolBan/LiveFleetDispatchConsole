export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://fleet:fleet@127.0.0.1:5433/fleet',
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6380',
  osrmUrl: process.env.OSRM_URL ?? 'http://127.0.0.1:5001',
  simulatorKey: process.env.SIMULATOR_KEY ?? 'local-simulator-key',
  /** Without a key everything still works, but AI answers are replaced by simpler rules. */
  groqKey: process.env.GROQ_API_KEY || null,
  groqUrl: process.env.GROQ_URL ?? 'https://api.groq.com/openai/v1',
  port: Number(process.env.PORT ?? 4000),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
};
