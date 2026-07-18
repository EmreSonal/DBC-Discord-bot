import 'dotenv/config';

export function requireEnv(name) {
  const value = process.env[name];

  if (!value || value.startsWith('your_')) {
    throw new Error(`Missing ${name}. Add it to the .env file.`);
  }

  return value;
}
