import { eq, and, desc, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { users, dashboardMetrics, InsertDashboardMetric, auditLogs, InsertAuditLog, notifications, InsertNotification, documents, InsertDocument, aiConversations, InsertAIConversation, aiMessages, InsertAIMessage, aiProviderConfigs, crudRecords, InsertCRUDRecord, networkDevices, InsertNetworkDevice, revokedSessions, type User } from "../drizzle/schema";

/**
 * Vista pública de un usuario: lo único que el servidor puede devolver al
 * cliente. NUNCA incluye `passwordHash` (auditoría 2026-12-07, §4.1).
 */
export type PublicUser = Pick<User, "id" | "name" | "email" | "role" | "openId">;

const PUBLIC_USER_COLUMNS = {
  id: users.id,
  name: users.name,
  email: users.email,
  role: users.role,
  openId: users.openId,
} as const;

export function toPublicUser(user: {
  id: number;
  name: string | null;
  email: string | null;
  role: "user" | "admin";
  openId: string;
}): PublicUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    openId: user.openId,
  };
}

/** Tope máximo de filas por página en listas sin paginación propia. */
export const MAX_PAGE_SIZE = 100;

function clampPageSize(limit: number, fallback = 50): number {
  if (!Number.isFinite(limit) || limit <= 0) return fallback;
  return Math.min(Math.floor(limit), MAX_PAGE_SIZE);
}

function clampOffset(offset: number): number {
  if (!Number.isFinite(offset) || offset < 0) return 0;
  return Math.floor(offset);
}

/**
 * Pool MySQL (auditoría de ingeniería 2026-12-07, C-E5). Antes:
 * `drizzle(process.env.DATABASE_URL)` sin opciones de pool y con un
 * try/catch que no servía — `drizzle()` es perezoso y el error de conexión
 * aparece en la primera consulta, no ahí — y la instancia quedaba cacheada
 * para siempre: si MySQL caía y volvía, el proceso seguía con la conexión
 * rota y había que reiniciar Node.
 *
 * Ahora hay un pool `mysql2` con límite de conexiones y timeout. Dos
 * cosas lo hacen resistente a caídas de MySQL sin tocar el resto de
 * funciones de este archivo:
 *
 * 1. La conexión se verifica de verdad al crear el pool (SELECT 1): si
 *    falla con un error de conexión (PROTOCOL_CONNECTION_LOST,
 *    ECONNREFUSED, ...) se reintenta con backoff, máximo 3 intentos.
 *    Los errores que no son de conexión (p. ej. credenciales inválidas)
 *    no se reintentan.
 * 2. El propio pool se autorrepara por consulta: mysql2 retira
 *    automáticamente las conexiones muertas (p. ej. tras reiniciar MySQL)
 *    y abre conexiones nuevas en la siguiente consulta, así que la
 *    instancia cacheada ya no queda rota para siempre. Reiniciar MySQL
 *    con la app corriendo ya no exige reiniciar Node.
 */
const POOL_CONNECTION_LIMIT = 10;
const POOL_CONNECT_TIMEOUT_MS = 10_000;
const MAX_CONNECT_ATTEMPTS = 3;
const RETRYABLE_CONNECTION_CODES = new Set([
  "PROTOCOL_CONNECTION_LOST",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
]);

function isRetryableConnectionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    RETRYABLE_CONNECTION_CODES.has(String((error as { code: unknown }).code))
  );
}

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

let _pool: mysql.Pool | null = null;

function createDb(pool: mysql.Pool) {
  return drizzle(pool);
}

let _db: ReturnType<typeof createDb> | null = null;

async function createPool(databaseUrl: string): Promise<mysql.Pool> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
    const pool = mysql.createPool({
      uri: databaseUrl,
      connectionLimit: POOL_CONNECTION_LIMIT,
      connectTimeout: POOL_CONNECT_TIMEOUT_MS,
      waitForConnections: true,
    });
    try {
      // Verificar la conexión de verdad: sin esto, el primer error
      // aparecería en la primera consulta del llamador.
      await pool.query("SELECT 1");
      return pool;
    } catch (error) {
      // La comprobación falló: cerrar este pool antes de reintentar para
      // no dejar conexiones a medias.
      await pool.end().catch(() => undefined);
      lastError = error;
      // Errores que no son de conexión (p. ej. credenciales inválidas) no
      // se reintentan: volver a intentarlo no los arregla.
      if (!isRetryableConnectionError(error) || attempt === MAX_CONNECT_ATTEMPTS) {
        throw error;
      }
      // Backoff exponencial: 250 ms, 500 ms (máximo 3 intentos).
      await sleep(250 * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _pool = await createPool(process.env.DATABASE_URL);
      _db = createDb(_pool);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _pool = null;
      _db = null;
    }
  }
  return _db;
}

export async function getUserByEmail(email: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  return result.length > 0 ? result[0] : undefined;
}

export async function createLocalUser(input: {
  openId: string;
  name: string;
  email: string;
  passwordHash: string;
}) {
  const db = await getDb();
  if (!db) {
    throw new Error("Database not available");
  }

  // El primer usuario YA NO es admin automáticamente (auditoría 2026-12-07,
  // §4.6). El admin inicial se designa por variable de entorno: si el correo
  // del registro coincide con ADMIN_EMAIL, ese usuario es admin; en caso
  // contrario es un usuario normal. Si no hay ADMIN_EMAIL, no existe ningún
  // admin hasta que uno se designe manualmente (p. ej. con
  // `UPDATE users SET role='admin' WHERE email='...'` en MySQL, o con
  // updateUserRole desde un admin existente). Esto además elimina la
  // condición de carrera del conteo→inserción anterior.
  const adminEmail = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
  const role = adminEmail && input.email.toLowerCase() === adminEmail ? "admin" : "user";

  await db.insert(users).values({
    openId: input.openId,
    name: input.name,
    email: input.email,
    passwordHash: input.passwordHash,
    loginMethod: "email_password",
    role,
    lastSignedIn: new Date(),
  });

  const user = await getUserByEmail(input.email);
  if (!user) {
    throw new Error("Failed to retrieve newly registered user");
  }

  return user;
}

export async function updateUserLastSignedIn(userId: number) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot update user: database not available");
    return false;
  }

  await db
    .update(users)
    .set({ lastSignedIn: new Date() })
    .where(eq(users.id, userId));

  return true;
}

export async function getAllUsers(limit: number = 50, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  // Proyección sin passwordHash (auditoría 2026-12-07, §4.1). Se conservan
  // createdAt/updatedAt/lastSignedIn porque el panel de admin los muestra.
  return db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      openId: users.openId,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
      lastSignedIn: users.lastSignedIn,
    })
    .from(users)
    .where(isNotNull(users.passwordHash))
    .orderBy(desc(users.createdAt))
    .limit(clampPageSize(limit))
    .offset(clampOffset(offset));
}

export async function countRegisteredAdmins() {
  const db = await getDb();
  if (!db) return 0;

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(users)
    .where(and(eq(users.role, "admin"), isNotNull(users.passwordHash)));

  return Number(count);
}

export async function getUserById(id: number): Promise<PublicUser | null> {
  const db = await getDb();
  if (!db) return null;
  // Proyección sin passwordHash (auditoría 2026-12-07, §4.1): este es el
  // único camino por el que un usuario llega al cliente (contexto tRPC,
  // auth.me, users.getUser/getCurrentUser), así que el hash no puede salir
  // por aquí. La verificación de contraseña usa getUserByEmail, interna.
  const result = await db.select(PUBLIC_USER_COLUMNS).from(users).where(eq(users.id, id)).limit(1);
  return result.length > 0 ? toPublicUser(result[0]) : null;
}

// Revocación de sesiones JWT (auditoría 2026-12-07, §4.5).
export async function isSessionRevoked(jti: string): Promise<boolean> {
  const db = await getDb();
  // Sin base de datos no se puede consultar la revocación: se devuelve
  // false porque sin BD tampoco se puede resolver ningún usuario (el
  // contexto queda sin autenticar igualmente). Con BD configurada, la
  // revocación sí se aplica.
  if (!db) return false;
  const result = await db.select({ id: revokedSessions.id }).from(revokedSessions).where(eq(revokedSessions.jti, jti)).limit(1);
  return result.length > 0;
}

export async function revokeSession(jti: string, userId: number, expiresAt: Date): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  try {
    await db.insert(revokedSessions).values({ jti, userId, expiresAt }).onDuplicateKeyUpdate({ set: { expiresAt } });
    return true;
  } catch (error) {
    console.error("[Database] Error revoking session:", error);
    return false;
  }
}

export async function updateUserRole(userId: number, role: "user" | "admin") {
  const db = await getDb();
  if (!db) return null;
  try {
    await db.update(users).set({ role }).where(eq(users.id, userId));
    const updatedUser = await db.select(PUBLIC_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
    // Se devuelve la proyección pública, nunca la fila completa (el hash no
    // debe llegar ni a los logs ni al cliente; auditoría 2026-12-07, §4.1).
    return updatedUser.length > 0 ? toPublicUser(updatedUser[0]) : null;
  } catch (error) {
    console.error("[Database] Error updating user role:", error);
    throw error;
  }
}

export async function deleteUser(userId: number) {
  const db = await getDb();
  if (!db) return false;
  try {
    console.log(`[Database] Deleting user ${userId}`);
    await db.delete(users).where(eq(users.id, userId));
    console.log(`[Database] User ${userId} deleted successfully`);
    return true;
  } catch (error) {
    console.error("[Database] Error deleting user:", error);
    throw error;
  }
}

// Dashboard Metrics
export async function createDashboardMetric(data: InsertDashboardMetric) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.insert(dashboardMetrics).values(data);
  return result;
}

export async function getUserDashboardMetrics(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(dashboardMetrics).where(eq(dashboardMetrics.userId, userId));
}

export async function getDashboardMetricById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(dashboardMetrics).where(eq(dashboardMetrics.id, id)).limit(1);
  return result.length > 0 ? result[0] : null;
}

export async function updateDashboardMetric(id: number, data: Partial<InsertDashboardMetric>) {
  const db = await getDb();
  if (!db) return false;
  await db.update(dashboardMetrics).set(data).where(eq(dashboardMetrics.id, id));
  return true;
}

// Audit Logs
export async function getAuditLogs(limit: number = 50, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(limit).offset(offset);
}

export async function getUserAuditLogs(userId: number, limit: number = 50, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(auditLogs).where(eq(auditLogs.userId, userId)).orderBy(desc(auditLogs.createdAt)).limit(limit).offset(offset);
}

export async function createAuditLog(data: InsertAuditLog) {
  const db = await getDb();
  if (!db) return null;
  return db.insert(auditLogs).values(data);
}

// Notifications
export async function getUserNotifications(userId: number, limit: number = 20, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  try {
    return await db.select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt)).limit(limit).offset(offset);
  } catch (error) {
    console.error("[Database] Error getting user notifications:", error);
    return [];
  }
}

export async function getUnreadNotifications(userId: number) {
  const db = await getDb();
  if (!db) return [];
  try {
    return await db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
  } catch (error) {
    console.error("[Database] Error getting unread notifications:", error);
    return [];
  }
}

export async function getNotificationById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(notifications).where(eq(notifications.id, id)).limit(1);
  return result.length > 0 ? result[0] : null;
}

export async function createNotification(data: InsertNotification) {
  const db = await getDb();
  if (!db) return null;
  try {
    return await db.insert(notifications).values(data);
  } catch (error) {
    console.error("[Database] Error creating notification:", error);
    return null;
  }
}

export async function markNotificationAsRead(notificationId: number) {
  const db = await getDb();
  if (!db) return false;
  try {
    await db.update(notifications).set({ isRead: true }).where(eq(notifications.id, notificationId));
    return true;
  } catch (error) {
    console.error("[Database] Error marking notification as read:", error);
    return false;
  }
}

// Documents
export async function getUserDocuments(userId: number, limit: number = 50, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(documents).where(eq(documents.userId, userId)).orderBy(desc(documents.createdAt)).limit(limit).offset(offset);
}

export async function getDocumentById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(documents).where(eq(documents.id, id)).limit(1);
  return result.length > 0 ? result[0] : null;
}

export async function getDocumentByFileKey(fileKey: string) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(documents).where(eq(documents.fileKey, fileKey)).limit(1);
  return result.length > 0 ? result[0] : null;
}

export async function createDocument(data: InsertDocument) {
  const db = await getDb();
  if (!db) return null;
  return db.insert(documents).values(data);
}

export async function deleteDocument(id: number) {
  const db = await getDb();
  if (!db) return false;
  await db.delete(documents).where(eq(documents.id, id));
  return true;
}

// Connected network device inventory
export async function getNetworkDevices(limit: number = 50, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(networkDevices)
    .orderBy(desc(networkDevices.lastSeen))
    .limit(clampPageSize(limit))
    .offset(clampOffset(offset));
}

export async function updateNetworkDeviceTrust(id: number, isTrusted: boolean) {
  const db = await getDb();
  if (!db) return null;

  await db
    .update(networkDevices)
    .set({ isTrusted })
    .where(eq(networkDevices.id, id));

  const result = await db
    .select()
    .from(networkDevices)
    .where(eq(networkDevices.id, id))
    .limit(1);
  return result[0] ?? null;
}

export function normalizeDetectedNetworkDevices(devices: Array<{ ipAddress: string; macAddress: string }>) {
  const uniqueDevices = new Map<string, { ipAddress: string; macAddress: string }>();

  for (const device of devices) {
    const ipAddress = device.ipAddress.trim();
    const macAddress = device.macAddress.trim().replace(/-/g, ":").toUpperCase();

    if (!ipAddress || !macAddress) continue;
    uniqueDevices.set(macAddress, { ipAddress, macAddress });
  }

  return Array.from(uniqueDevices.values());
}

export async function upsertDetectedNetworkDevices(ownerId: number, devices: Array<{ ipAddress: string; macAddress: string }>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const now = new Date();
  const uniqueDevices = normalizeDetectedNetworkDevices(devices);

  for (const device of uniqueDevices) {
    const existingDevice = await db
      .select({ id: networkDevices.id })
      .from(networkDevices)
      .where(and(eq(networkDevices.ownerId, ownerId), eq(networkDevices.macAddress, device.macAddress)))
      .limit(1);

    if (existingDevice[0]) {
      await db
        .update(networkDevices)
        .set({
          ipAddress: device.ipAddress,
          status: "online",
          source: "router_arp",
          lastSeen: now,
        })
        .where(and(eq(networkDevices.id, existingDevice[0].id), eq(networkDevices.ownerId, ownerId)));
    } else {
      await db.insert(networkDevices).values({
        ownerId,
        displayName: `Dispositivo ${device.ipAddress}`,
        ipAddress: device.ipAddress,
        macAddress: device.macAddress,
        status: "online",
        source: "router_arp",
        isTrusted: false,
        lastSeen: now,
      });
    }
  }

  return uniqueDevices.length;
}

// AI Conversations
export async function getUserAIConversations(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(aiConversations).where(eq(aiConversations.userId, userId)).orderBy(desc(aiConversations.updatedAt));
}

export async function getAIConversationById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(aiConversations).where(eq(aiConversations.id, id)).limit(1);
  return result.length > 0 ? result[0] : null;
}

export async function createAIConversation(data: InsertAIConversation) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.insert(aiConversations).values(data);
  const insertId = Number((result as unknown as Array<{ insertId?: number }>)[0]?.insertId);
  return Number.isSafeInteger(insertId) && insertId > 0
    ? getAIConversationById(insertId)
    : null;
}

export async function updateAIConversation(id: number, data: Partial<InsertAIConversation>) {
  const db = await getDb();
  if (!db) return false;
  await db.update(aiConversations).set(data).where(eq(aiConversations.id, id));
  return true;
}

// AI Messages
export async function getConversationMessages(conversationId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(aiMessages).where(eq(aiMessages.conversationId, conversationId)).orderBy(aiMessages.createdAt);
}

export async function createAIMessage(data: InsertAIMessage) {
  const db = await getDb();
  if (!db) return null;
  return db.insert(aiMessages).values(data);
}

export async function getAIProviderConfig() {
  const db = await getDb();
  if (!db) return null;

  const active = await db
    .select()
    .from(aiProviderConfigs)
    .where(eq(aiProviderConfigs.isActive, true))
    .limit(1);

  return active[0] ?? null;
}

export async function getAIProviderConfigByKey(configKey: string) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.configKey, configKey)).limit(1);
  return result[0] ?? null;
}

export async function listAIProviderConfigs() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: aiProviderConfigs.id,
      configKey: aiProviderConfigs.configKey,
      providerName: aiProviderConfigs.providerName,
      baseUrl: aiProviderConfigs.baseUrl,
      model: aiProviderConfigs.model,
      isActive: aiProviderConfigs.isActive,
      updatedBy: aiProviderConfigs.updatedBy,
      createdAt: aiProviderConfigs.createdAt,
      updatedAt: aiProviderConfigs.updatedAt,
    })
    .from(aiProviderConfigs)
    .orderBy(desc(aiProviderConfigs.isActive), desc(aiProviderConfigs.updatedAt));
}

export async function upsertAIProviderConfig(data: {
  configKey: string;
  providerName: string;
  baseUrl: string;
  model: string;
  encryptedApiKey: string;
  updatedBy: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db.update(aiProviderConfigs).set({ isActive: false }).where(eq(aiProviderConfigs.isActive, true));
  await db
    .insert(aiProviderConfigs)
    .values({ ...data, isActive: true })
    .onDuplicateKeyUpdate({
      set: {
        providerName: data.providerName,
        baseUrl: data.baseUrl,
        model: data.model,
        encryptedApiKey: data.encryptedApiKey,
        isActive: true,
        updatedBy: data.updatedBy,
        updatedAt: new Date(),
      },
    });

  return getAIProviderConfigByKey(data.configKey);
}

export async function activateAIProviderConfig(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const provider = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.id, id)).limit(1);
  if (!provider[0]) return null;
  await db.update(aiProviderConfigs).set({ isActive: false }).where(eq(aiProviderConfigs.isActive, true));
  await db.update(aiProviderConfigs).set({ isActive: true, updatedAt: new Date() }).where(eq(aiProviderConfigs.id, id));
  return provider[0];
}

export async function deleteAIProviderConfig(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const provider = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.id, id)).limit(1);
  if (!provider[0]) return false;
  await db.delete(aiProviderConfigs).where(eq(aiProviderConfigs.id, id));
  return true;
}

// CRUD Records
export async function getUserCRUDRecords(userId: number, recordType?: string, limit: number = 50, offset: number = 0) {
  const db = await getDb();
  if (!db) return [];
  let query = db.select().from(crudRecords).where(eq(crudRecords.userId, userId));
  if (recordType) {
    // Antes: `eq(userId) && eq(recordType)` — el && de JS devolvía solo el
    // segundo operando y el filtro por usuario desaparecía (auditoría
    // 2026-12-07, §4.3). Ahora se combinan con and() de Drizzle.
    query = db.select().from(crudRecords).where(and(eq(crudRecords.userId, userId), eq(crudRecords.recordType, recordType)));
  }
  return query.orderBy(desc(crudRecords.createdAt)).limit(limit).offset(offset);
}

export async function getCRUDRecordById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(crudRecords).where(eq(crudRecords.id, id)).limit(1);
  return result.length > 0 ? result[0] : null;
}

export async function createCRUDRecord(data: InsertCRUDRecord) {
  const db = await getDb();
  if (!db) return null;
  return db.insert(crudRecords).values(data);
}

export async function updateCRUDRecord(id: number, data: Partial<InsertCRUDRecord>) {
  const db = await getDb();
  if (!db) return false;
  await db.update(crudRecords).set(data).where(eq(crudRecords.id, id));
  return true;
}

export async function deleteCRUDRecord(id: number) {
  const db = await getDb();
  if (!db) return false;
  await db.delete(crudRecords).where(eq(crudRecords.id, id));
  return true;
}
