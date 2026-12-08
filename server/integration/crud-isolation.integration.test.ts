/**
 * Integración real: aislamiento por usuario (IDOR) contra MySQL real.
 *
 * Dos usuarios reales (A y B) con sesiones reales. Se comprueba que B no
 * puede leer, modificar ni borrar los registros CRUD ni las métricas de A,
 * y que el listado de cada uno solo devuelve lo suyo — el fallo P0-2/P0-3
 * de la auditoría empresarial, verificado contra la base de datos real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  queryDb,
  registerUser,
  resetTestDb,
  startTestServer,
  type TestServer,
} from "./testEnv";

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(async () => {
  await server.close();
});

beforeEach(async () => {
  await resetTestDb();
});

describe("aislamiento por usuario en CRUD (MySQL real)", () => {
  it("cada usuario solo lista sus propios registros", async () => {
    const a = await registerUser(server.url, { name: "Usuario A" });
    const b = await registerUser(server.url, { name: "Usuario B" });

    await a.api.client.crud.create.mutate({
      recordType: "tarea",
      title: "Solo de A",
      data: { detalle: "privado" },
    });
    await a.api.client.crud.create.mutate({
      recordType: "tarea",
      title: "Segunda de A",
      data: {},
    });
    await b.api.client.crud.create.mutate({
      recordType: "tarea",
      title: "Solo de B",
      data: {},
    });

    const listA = await a.api.client.crud.getRecords.query({ recordType: "tarea" });
    expect(listA.map((r) => r.title).sort()).toEqual([
      "Segunda de A",
      "Solo de A",
    ]);

    const listB = await b.api.client.crud.getRecords.query({ recordType: "tarea" });
    expect(listB.map((r) => r.title)).toEqual(["Solo de B"]);

    // El filtro por tipo tampoco cruza usuarios (regresión P0-3: el `&&`
    // de JS descartaba el filtro por usuario).
    const listBNotes = await b.api.client.crud.getRecords.query({
      recordType: "nota",
    });
    expect(listBNotes).toEqual([]);
  });

  it("B no puede leer, actualizar ni borrar un registro de A (FORBIDDEN) y la fila sigue intacta", async () => {
    const a = await registerUser(server.url, { name: "Usuario A" });
    const b = await registerUser(server.url, { name: "Usuario B" });

    const created = await a.api.client.crud.create.mutate({
      recordType: "tarea",
      title: "Secreto de A",
      data: { valor: 1 },
    });
    const recordId = Number(
      (created as unknown as { insertId?: number }).insertId ??
        (
          await queryDb<{ id: number }>(
            "SELECT id FROM crud_records WHERE userId = ? ORDER BY id DESC LIMIT 1",
            [a.userId],
          )
        )[0].id,
    );

    await expect(
      b.api.client.crud.getRecord.query({ id: recordId }),
    ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });

    await expect(
      b.api.client.crud.update.mutate({ id: recordId, title: "Robado" }),
    ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });

    await expect(
      b.api.client.crud.delete.mutate({ id: recordId }),
    ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });

    // La fila de A sigue intacta en MySQL.
    const rows = await queryDb<{ title: string; userId: number }>(
      "SELECT title, userId FROM crud_records WHERE id = ?",
      [recordId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Secreto de A");
    expect(rows[0].userId).toBe(a.userId);

    // El dueño sí puede leerla, actualizarla y borrarla.
    const own = await a.api.client.crud.getRecord.query({ id: recordId });
    expect(own.title).toBe("Secreto de A");
    await a.api.client.crud.update.mutate({ id: recordId, title: "Actualizado" });
    const updated = await queryDb<{ title: string }>(
      "SELECT title FROM crud_records WHERE id = ?",
      [recordId],
    );
    expect(updated[0].title).toBe("Actualizado");
    await a.api.client.crud.delete.mutate({ id: recordId });
    const gone = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM crud_records WHERE id = ?",
      [recordId],
    );
    expect(Number(gone[0].n)).toBe(0);
  });

  it("las métricas del dashboard también están aisladas por usuario", async () => {
    const a = await registerUser(server.url, { name: "Usuario A" });
    const b = await registerUser(server.url, { name: "Usuario B" });

    const created = await a.api.client.dashboard.createMetric.mutate({
      metricName: "kpi-a",
      metricType: "kpi",
      value: "42",
      label: "KPI de A",
    });
    const metricId = Number(
      (created as unknown as { insertId?: number }).insertId ??
        (
          await queryDb<{ id: number }>(
            "SELECT id FROM dashboard_metrics WHERE userId = ? ORDER BY id DESC LIMIT 1",
            [a.userId],
          )
        )[0].id,
    );

    expect(await b.api.client.dashboard.getMetrics.query()).toEqual([]);
    const metricsA = await a.api.client.dashboard.getMetrics.query();
    expect(metricsA.map((m) => m.metricName)).toEqual(["kpi-a"]);

    await expect(
      b.api.client.dashboard.updateMetric.mutate({ id: metricId, value: "0" }),
    ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });

    const rows = await queryDb<{ value: string }>(
      "SELECT value FROM dashboard_metrics WHERE id = ?",
      [metricId],
    );
    // DECIMAL(18,2) en MySQL: el valor guardado es "42.00".
    expect(rows[0].value).toBe("42.00");
  });
});
