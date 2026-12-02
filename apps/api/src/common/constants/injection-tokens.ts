/** Injection token for the validated environment (`ApiEnv`). */
export const API_ENV = Symbol('API_ENV');

/** Injection token for the shared connection pool and Drizzle instance (`DatabaseHandle`). */
export const DATABASE = Symbol('DATABASE');

/** Injection token for the current time (`Clock`), so expiry logic can be tested without waiting. */
export const CLOCK = Symbol('CLOCK');

/** Injection token for the nodemailer transport that sends email (`MailTransport`). */
export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');

/**
 * Injection token for the `AddressPolicy` deciding which addresses ForgeFlow connects to for a
 * datasource: public ones only (isPublicAddress). Tests pass one that allows their loopback fakes.
 */
export const TELEMETRY_ADDRESS_POLICY = Symbol('TELEMETRY_ADDRESS_POLICY');
