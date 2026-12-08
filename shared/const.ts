export const COOKIE_NAME = "app_session_id";
export const ONE_YEAR_MS = 1000 * 60 * 60 * 24 * 365;
/** @deprecated Las sesiones ya no duran un año (auditoría 2026-12-07, §4.5). Usar SESSION_TTL_MS. */
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 días como máximo
/** Versión del formato de sesión: los tokens sin esta versión se rechazan. */
export const SESSION_VERSION = 2;
export const AXIOS_TIMEOUT_MS = 30_000;
export const UNAUTHED_ERR_MSG = 'Please login (10001)';
export const NOT_ADMIN_ERR_MSG = 'You do not have required permission (10002)';
