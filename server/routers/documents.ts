import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router } from "../_core/trpc";
import { recordAuditEvent } from "../_core/auditLog";
import { getUserDocuments, getDocumentById, createDocument, deleteDocument } from "../db";
import { storagePut } from "../storage";

// Validación real de subidas (auditoría 2026-12-07, §4.9): el tipo MIME y el
// tamaño NO se toman de lo que declara el cliente, sino del contenido real
// del archivo. El MIME se detecta por firma (magic bytes) y el tamaño es el
// del buffer decodificado.
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/csv",
  "text/markdown",
  // Solo Office moderno (docx/xlsx/pptx, detectables como ZIP con sus partes
  // internas); los formatos OLE antiguos (.doc/.xls/.ppt) no se aceptan
  // porque su firma no se distingue de otros binarios.
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

function startsWith(buffer: Buffer, signature: readonly number[]): boolean {
  if (buffer.length < signature.length) return false;
  return signature.every((byte, i) => buffer[i] === byte);
}

function isProbablyText(buffer: Buffer): boolean {
  // Texto plano: UTF-8 válido sin bytes de control (salvo tab/LF/CR).
  if (buffer.length === 0) return true;
  let i = 0;
  while (i < buffer.length) {
    const byte = buffer[i];
    if (byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      i += 1;
      continue;
    }
    if (byte < 0x20 || byte === 0x7f) return false;
    if (byte < 0x80) {
      i += 1;
      continue;
    }
    const extra = byte >= 0xf0 ? 3 : byte >= 0xe0 ? 2 : byte >= 0xc0 ? 1 : -1;
    if (extra === -1) return false;
    if (i + extra >= buffer.length) return false;
    for (let j = 1; j <= extra; j += 1) {
      if ((buffer[i + j] & 0xc0) !== 0x80) return false;
    }
    i += extra + 1;
  }
  return true;
}

function isOfficeZip(buffer: Buffer): boolean {
  // Los formatos Office modernos son ZIP; se exige la marca de un documento
  // Office real (no un ZIP cualquiera) buscando sus partes internas.
  if (!startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) && !startsWith(buffer, [0x50, 0x4b, 0x05, 0x06])) {
    return false;
  }
  const haystack = buffer.subarray(0, Math.min(buffer.length, 1024 * 1024));
  return (
    haystack.includes(Buffer.from("[Content_Types].xml")) &&
    (haystack.includes(Buffer.from("word/document.xml")) ||
      haystack.includes(Buffer.from("xl/workbook.xml")) ||
      haystack.includes(Buffer.from("ppt/presentation.xml")))
  );
}

/** Detecta el MIME real por firma. Devuelve null si no es un tipo conocido. */
export function detectMimeType(buffer: Buffer): string | null {
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(buffer, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(buffer, [0x52, 0x49, 0x46, 0x46]) && buffer.length > 11 && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (startsWith(buffer, [0x25, 0x50, 0x44, 0x46])) return "application/pdf";
  if (isOfficeZip(buffer)) {
    const haystack = buffer.subarray(0, Math.min(buffer.length, 1024 * 1024));
    if (haystack.includes(Buffer.from("word/document.xml"))) {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    if (haystack.includes(Buffer.from("xl/workbook.xml"))) {
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }
  if (isProbablyText(buffer)) return "text/plain";
  return null;
}

// Control de propiedad (auditoría 2026-12-07, §4.2): un documento solo lo
// puede leer/borrar su dueño. Multi-tenant (migración 0009): además del
// dueño se exige el mismo tenant.
async function getOwnedDocument(id: number, userId: number, tenantId: number) {
  const document = await getDocumentById(id);
  if (!document) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Documento no encontrado." });
  }
  if (document.userId !== userId || document.tenantId !== tenantId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para acceder a este documento." });
  }
  return document;
}

export const documentsRouter = router({
  getDocuments: protectedProcedure
    .input(z.object({ limit: z.number().default(50), offset: z.number().default(0) }))
    .query(({ ctx, input }) => getUserDocuments(ctx.user.id, ctx.user.tenantId, input.limit, input.offset)),

  getDocument: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(({ ctx, input }) => getOwnedDocument(input.id, ctx.user.id, ctx.user.tenantId)),

  upload: protectedProcedure
    .input(
      z.object({
        fileName: z.string(),
        fileData: z.string(),
        mimeType: z.string(),
        fileSize: z.number(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        isPublic: z.boolean().default(false),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // El nombre no puede contener separadores ni salir del directorio del
      // usuario; storagePut ya añade un sufijo único al archivo. Además se
      // rechazan extensiones ejecutables en el navegador (.html, .svg, .js):
      // el contenido se detecta como texto y un .html servido como HTML
      // sería XSS almacenado aunque el MIME detectado sea text/plain.
      const fileName = input.fileName.trim();
      const lowerName = fileName.toLowerCase();
      const BLOCKED_EXTENSIONS = [".html", ".htm", ".xhtml", ".shtml", ".svg", ".js", ".mjs", ".xml", ".php", ".jsp", ".asp", ".aspx", ".exe", ".sh", ".bat"];
      if (
        !fileName ||
        fileName.includes("/") ||
        fileName.includes("\\") ||
        fileName.includes("..") ||
        /[\x00-\x1f\x7f]/.test(fileName) ||
        BLOCKED_EXTENSIONS.some((ext) => lowerName.endsWith(ext))
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "El nombre o la extensión de archivo no es válida." });
      }

      let fileBuffer: Buffer;
      try {
        fileBuffer = Buffer.from(input.fileData, "base64");
      } catch {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Los datos del archivo no son base64 válido." });
      }
      if (fileBuffer.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "El archivo está vacío." });
      }
      // Tamaño real (del buffer), no el declarado por el cliente.
      if (fileBuffer.length > MAX_UPLOAD_BYTES) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `El archivo supera el tamaño máximo de ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.`,
        });
      }

      // Tipo MIME real por firma, no el declarado por el cliente. Si el
      // contenido no corresponde a un tipo permitido, se rechaza aunque el
      // cliente declare un MIME válido (p. ej. HTML/SVG con MIME de imagen).
      const detectedMimeType = detectMimeType(fileBuffer);
      if (!detectedMimeType || !ALLOWED_MIME_TYPES.has(detectedMimeType)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Tipo de archivo no permitido. Solo se aceptan imágenes, PDF, texto y documentos Office.",
        });
      }

      const { key, url } = await storagePut(
        `${ctx.user.id}-documents/${fileName}`,
        fileBuffer,
        detectedMimeType
      );

      return createDocument({
        userId: ctx.user.id,
        tenantId: ctx.user.tenantId,
        fileName,
        fileKey: key,
        fileUrl: url,
        mimeType: detectedMimeType,
        fileSize: fileBuffer.length,
        description: input.description,
        tags: input.tags,
        isPublic: input.isPublic,
      });
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const document = await getOwnedDocument(input.id, ctx.user.id, ctx.user.tenantId);
      const deleted = await deleteDocument(input.id);
      if (deleted) {
        await recordAuditEvent(ctx, {
          userId: ctx.user.id,
          action: "document.delete",
          entityType: "document",
          entityId: String(input.id),
          changes: { fileName: document.fileName, mimeType: document.mimeType },
        });
      }
      return deleted;
    }),
});
