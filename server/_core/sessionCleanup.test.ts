import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PURGE_INTERVAL_MS,
  FIRST_PURGE_DELAY_MS,
  MIN_PURGE_INTERVAL_MS,
  getPurgeIntervalMs,
  runRevokedSessionPurgeOnce,
  startRevokedSessionCleanup,
} from "./sessionCleanup";

// Sin DATABASE_URL en el entorno de test, getDb() devuelve null y la
// purga no toca ninguna base: estos tests verifican la programación y el
// parseo del intervalo, no el DELETE en sí (ese se verifica contra MySQL
// real en la prueba de restore, ver docs/backups-y-purga.md).

const previousInterval = process.env.REVOKED_SESSION_PURGE_INTERVAL_MS;
const previousDatabaseUrl = process.env.DATABASE_URL;

afterEach(() => {
  if (previousInterval === undefined) {
    delete process.env.REVOKED_SESSION_PURGE_INTERVAL_MS;
  } else {
    process.env.REVOKED_SESSION_PURGE_INTERVAL_MS = previousInterval;
  }
  if (previousDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = previousDatabaseUrl;
  }
});

describe("purga programada de sesiones revocadas", () => {
  it("sin base de datos, una ejecución no borra nada ni lanza", async () => {
    delete process.env.DATABASE_URL;
    await expect(runRevokedSessionPurgeOnce()).resolves.toBe(0);
  });

  it("sin variable, el intervalo es 24 h", () => {
    delete process.env.REVOKED_SESSION_PURGE_INTERVAL_MS;
    expect(getPurgeIntervalMs()).toBe(DEFAULT_PURGE_INTERVAL_MS);
    expect(DEFAULT_PURGE_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("un valor válido se respeta", () => {
    process.env.REVOKED_SESSION_PURGE_INTERVAL_MS = String(2 * 60 * 60 * 1000);
    expect(getPurgeIntervalMs()).toBe(2 * 60 * 60 * 1000);
  });

  it("un valor menor de 1 h se sube al mínimo de 1 h", () => {
    process.env.REVOKED_SESSION_PURGE_INTERVAL_MS = String(60_000);
    expect(getPurgeIntervalMs()).toBe(MIN_PURGE_INTERVAL_MS);
  });

  it("un valor inválido cae al intervalo por defecto", () => {
    process.env.REVOKED_SESSION_PURGE_INTERVAL_MS = "no-es-un-numero";
    expect(getPurgeIntervalMs()).toBe(DEFAULT_PURGE_INTERVAL_MS);
  });

  it("arrancar y detener no deja temporizadores colgando", () => {
    const stop = startRevokedSessionCleanup();
    expect(typeof stop).toBe("function");
    expect(() => stop()).not.toThrow();
    // La primera purga está programada a 30 s del arranque.
    expect(FIRST_PURGE_DELAY_MS).toBe(30_000);
  });
});
