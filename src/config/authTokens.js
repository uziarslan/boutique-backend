// Access tokens themselves remain valid for seven days. This is intentionally a
// tracked application policy rather than an environment-only value, so login,
// refresh, POS, and platform-admin token issuers cannot drift back to a short
// lifetime in another deployment.
export const ACCESS_TOKEN_EXPIRES_IN = '7d';
export const ACCESS_TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

// Hosting dashboards store every setting as text. Normalize duration values
// before passing them to JWT: a bare numeric string otherwise means milliseconds.
const DURATION_SECONDS = {
  ms: 0.001, millisecond: 0.001, milliseconds: 0.001,
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 604800, week: 604800, weeks: 604800,
  y: 31557600, yr: 31557600, yrs: 31557600, year: 31557600, years: 31557600,
};

export const parseTokenLifetimeSeconds = (raw, setting = 'JWT_REFRESH_EXPIRES_IN') => {
  let value = String(raw ?? '').trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  const match = value.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)?$/i);
  const multiplier = match?.[2] ? DURATION_SECONDS[match[2].toLowerCase()] : 1;
  const seconds = match && multiplier ? Number(match[1]) * multiplier : NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000)) {
    throw new Error(`${setting} must be a positive duration such as 7d, 20h, or 604800 (seconds).`);
  }
  return seconds;
};

export const getRefreshTokenLifetimeSeconds = () => parseTokenLifetimeSeconds(process.env.JWT_REFRESH_EXPIRES_IN);
