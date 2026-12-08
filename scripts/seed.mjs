/**
 * Seed de desarrollo — enterprise-dashboard
 * (auditoría de ingeniería 2026-12-07, A7).
 *
 * Crea datos mínimos para levantar el proyecto desde cero y entrar al
 * dashboard con algo que ver, sin tocar la app a mano:
 *   - 1 administrador: admin@enterprise.local / Admin1234!
 *   - 2 usuarios:     ana@enterprise.local / Usuario123!
 *                      luis@enterprise.local / Usuario123!
 *   - 3 métricas de dashboard (KPI) del administrador.
 *   - 1 escaneo WiFi de ejemplo (8 redes, canal óptimo 6) con sus
 *     13 filas de canales y 1 predicción (estimación, no medición).
 *   - Todo en el tenant por defecto ("Personal", migración 0008): el seed
 *     crea el tenant y los planes si no existen.
 *
 * Uso:
 *   1. Copia LOCAL_ENV_TEMPLATE.txt a .env y pon un DATABASE_URL
 *      válido (MySQL local o XAMPP).
 *   2. Crea el esquema:  pnpm db:push
 *   3. Siembra:           pnpm seed
 *   4. Entra al dashboard con admin@enterprise.local / Admin1234!
 *
 * Idempotente: si los usuarios ya existen se reutilizan, y si el
 * administrador ya tiene un escaneo WiFi no se duplica nada.
 * Solo para desarrollo: las contraseñas son públicas y débiles a
 * propósito; cámbialas (o borra los usuarios) antes de exponer nada.
 *
 * Usa el mismo acceso a base de datos que el resto de scripts
 * (mysql2/promise con DATABASE_URL), sin importar código TypeScript:
 * el hash de contraseña replica server/auth/password.ts
 * (scrypt, salt de 16 bytes, clave de 64 bytes, formato
 * "scrypt$<salt base64>$<clave base64>").
 */

import "dotenv/config";
import mysql from "mysql2/promise";
import { randomBytes, scryptSync } from "node:crypto";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error("DATABASE_URL is required. Create .env from LOCAL_ENV_TEMPLATE.txt first.");
  process.exitCode = 1;
} else {
  const connection = await mysql.createConnection(databaseUrl);

  try {
    await ensureSchema(connection);
    const tenantId = await ensureDefaultTenant(connection);
    const adminId = await seedUsers(connection, tenantId);
    await seedMetrics(connection, adminId, tenantId);
    await seedWifiScan(connection, adminId, tenantId);
    console.log("Seed completado. Entra con admin@enterprise.local / Admin1234!");
  } finally {
    await connection.end();
  }
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const derivedKey = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${derivedKey.toString("base64")}`;
}

async function ensureSchema(connection) {
  const [tables] = await connection.query("SHOW TABLES LIKE 'users'");
  if (tables.length === 0) {
    throw new Error("The users table does not exist. Run pnpm db:push first.");
  }
}

/** Crea el tenant por defecto ("Personal") si no existe; devuelve su id. */
async function ensureDefaultTenant(connection) {
  const [plans] = await connection.query("SHOW TABLES LIKE 'plans'");
  if (plans.length > 0) {
    await connection.query(
      `INSERT IGNORE INTO plans (slug, name, priceMonthlyCents, currency, limits, isActive)
       VALUES ('personal', 'Personal', 0, 'COP', '{"maxUsers": 1, "maxDevices": 20}', true),
              ('pro', 'Pro', NULL, 'COP', '{"maxUsers": 10, "maxDevices": 200}', true)`,
    );
  }
  await connection.query(
    `INSERT INTO organizations (id, name, slug, planSlug) VALUES (1, 'Personal', 'default', 'personal')
     ON DUPLICATE KEY UPDATE name = VALUES(name)`,
  );
  const [rows] = await connection.query(
    "SELECT id FROM organizations WHERE slug = 'default' LIMIT 1",
  );
  return rows[0].id;
}

/** Crea el admin y los 2 usuarios si no existen; devuelve el id del admin. */
async function seedUsers(connection, tenantId) {
  const users = [
    {
      openId: "seed-admin",
      name: "Admin Desarrollo",
      email: "admin@enterprise.local",
      password: "Admin1234!",
      loginMethod: "local",
      role: "admin",
    },
    {
      openId: "seed-ana",
      name: "Ana Ejemplo",
      email: "ana@enterprise.local",
      password: "Usuario123!",
      loginMethod: "local",
      role: "user",
    },
    {
      openId: "seed-luis",
      name: "Luis Ejemplo",
      email: "luis@enterprise.local",
      password: "Usuario123!",
      loginMethod: "local",
      role: "user",
    },
  ];

  let adminId = null;
  for (const user of users) {
    const [existing] = await connection.query("SELECT id FROM users WHERE email = ? LIMIT 1", [
      user.email,
    ]);
    if (existing.length > 0) {
      console.log(`Usuario ${user.email} ya existe, se reutiliza.`);
      if (user.role === "admin") adminId = existing[0].id;
      continue;
    }
    const [result] = await connection.query(
      "INSERT INTO users (openId, name, email, passwordHash, loginMethod, role, tenantId) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [user.openId, user.name, user.email, hashPassword(user.password), user.loginMethod, user.role, tenantId],
    );
    console.log(`Usuario ${user.email} creado.`);
    if (user.role === "admin") adminId = result.insertId;
  }
  return adminId;
}

/** 3 métricas KPI de ejemplo; no se duplican si ya existen. */
async function seedMetrics(connection, adminId, tenantId) {
  const metrics = [
    {
      metricName: "total_redes",
      metricType: "kpi",
      value: "8.00",
      label: "Redes detectadas",
      description: "Redes WiFi 2.4 GHz del último escaneo de ejemplo.",
    },
    {
      metricName: "canal_optimo",
      metricType: "kpi",
      value: "6.00",
      label: "Canal óptimo",
      description: "Canal recomendado entre 1, 6 y 11 según la densidad observada.",
    },
    {
      metricName: "saturacion_general",
      metricType: "kpi",
      value: "60.00",
      label: "Saturación general (%)",
      description: "Estimación de saturación del espectro en el último escaneo.",
    },
  ];

  for (const metric of metrics) {
    const [existing] = await connection.query(
      "SELECT id FROM dashboard_metrics WHERE userId = ? AND metricName = ? LIMIT 1",
      [adminId, metric.metricName],
    );
    if (existing.length > 0) continue;
    await connection.query(
      "INSERT INTO dashboard_metrics (userId, tenantId, metricName, metricType, value, label, description) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [adminId, tenantId, metric.metricName, metric.metricType, metric.value, metric.label, metric.description],
    );
  }
  console.log("Métricas de ejemplo listas.");
}

/** 1 escaneo WiFi de ejemplo con 13 canales y 1 predicción. */
async function seedWifiScan(connection, adminId, tenantId) {
  const [existing] = await connection.query(
    "SELECT id FROM wifi_scans WHERE userId = ? LIMIT 1",
    [adminId],
  );
  if (existing.length > 0) {
    console.log("Ya hay un escaneo WiFi de ejemplo, no se duplica.");
    return;
  }

  // Densidad de ejemplo: 8 redes repartidas (canal 6 con 3, 1 y 11 con 1).
  const networksPerChannel = { 1: 1, 6: 3, 11: 1, 2: 1, 3: 1, 9: 1 };
  const totalNetworks = Object.values(networksPerChannel).reduce((a, b) => a + b, 0);
  const saturation = Math.min(100, totalNetworks * 7.5);

  const [scan] = await connection.query(
    `INSERT INTO wifi_scans
       (userId, tenantId, timestamp, saturacionGeneral, ocupacionEspectral, perdidaPaquetes, totalRedes, tendenciaIA, canalOptimo)
     VALUES (?, ?, NOW(), ?, ?, ?, ?, ?, ?)`,
    [adminId, tenantId, saturation, Math.min(100, saturation * 1.2), 6, totalNetworks, 1, 6],
  );
  const scanId = scan.insertId;

  for (let canal = 1; canal <= 13; canal++) {
    const count = networksPerChannel[canal] ?? 0;
    await connection.query(
      `INSERT INTO wifi_channels
         (scanId, canal, saturacion, ocupacionEspectral, interferencia, perdidaPaquetes, riesgoAnomalia)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        scanId,
        canal,
        Math.min(100, count * 15),
        Math.min(100, count * 20),
        count * 5.2,
        count * 1.5,
        count * 12,
      ],
    );
  }

  await connection.query(
    `INSERT INTO wifi_predictions
       (userId, tenantId, timestamp, saturacionPredicha, riesgoAnomalia, canalOptimoPredicho, analisisPrediccion, confianza)
     VALUES (?, ?, NOW(), ?, ?, ?, ?, ?)`,
    [
      adminId,
      tenantId,
      saturation,
      36,
      6,
      "Estimación del canal óptimo basada en la densidad de redes de la observación de ejemplo. No es una medición del espectro ni una predicción de un modelo de IA.",
      0.66,
    ],
  );
  console.log(`Escaneo WiFi de ejemplo creado (id ${scanId}, ${totalNetworks} redes).`);
}
