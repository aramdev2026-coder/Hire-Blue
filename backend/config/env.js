import dotenv from 'dotenv';
dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';
const rawEmailMode = (process.env.EMAIL_MODE || (nodeEnv === 'production' ? 'smtp' : 'console')).trim().toLowerCase();
// Never allow console email mode in production
const emailMode = nodeEnv === 'production' ? 'smtp' : (rawEmailMode === 'smtp' ? 'smtp' : 'console');

const env = {
  NODE_ENV: nodeEnv,
  PORT: parseInt(process.env.PORT || '5000', 10),
  JWT_SECRET: process.env.JWT_SECRET || '__DEV_ONLY_INSECURE_FALLBACK__',
  DATABASE_URL: process.env.DATABASE_URL,
  // Extra allowed origins (comma-separated). No localhost fallback in production.
  CORS_ORIGINS: process.env.CORS_ORIGINS || (nodeEnv === 'production' ? '' : 'http://localhost:5173,http://localhost:5174'),
  EMAIL_MODE: emailMode,
  // Dev-only conveniences. Both are OFF unless NODE_ENV is explicitly "development"
  // AND the flag is explicitly "true", so a host that forgets NODE_ENV fails closed.
  // (checks the raw variable: an unset NODE_ENV does NOT count as development here)
  ALLOW_DEV_OTP_BYPASS: process.env.NODE_ENV === 'development' && process.env.ALLOW_DEV_OTP_BYPASS === 'true',
  EXPOSE_ERROR_DETAILS: process.env.NODE_ENV === 'development' && process.env.EXPOSE_ERROR_DETAILS === 'true',
};

// 🛡️ Strict environment validation in production
if (env.NODE_ENV === 'production') {
  const missing = [];
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET === '__DEV_ONLY_INSECURE_FALLBACK__') missing.push('JWT_SECRET');
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');

  if (missing.length > 0) {
    console.error(`❌ FATAL: Missing or invalid required environment variables in production: ${missing.join(', ')}`);
    process.exit(1);
  }
}

export default env;
