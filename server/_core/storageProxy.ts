import type { Express } from "express";
import { ENV } from "./env";
import fs from "node:fs";
import { isLocalStorageEnabled, resolveLocalStoragePath } from "../storageLocal";
import { getLocalSessionUserId } from "../auth/session";
import { getDocumentByFileKey, getUserById } from "../db";

export function registerStorageProxy(app: Express) {
  app.get("/manus-storage/*", async (req, res) => {
    const key = (req.params as Record<string, string>)[0];
    if (!key) {
      res.status(400).send("Missing storage key");
      return;
    }

    // Autenticación obligatoria (auditoría 2026-12-07, §4.9): antes esta
    // ruta era pública y cualquier documento era descargable por URL. La
    // sesión se verifica con el mismo JWT de cookie que usa tRPC.
    const userId = await getLocalSessionUserId(req);
    if (!userId) {
      res.status(401).send("Authentication required");
      return;
    }

    // Si la clave corresponde a un documento registrado, se comprueba su
    // bandera isPublic: un documento privado solo lo descarga su dueño (o
    // un admin). Las claves que no son documentos (p. ej. imágenes
    // generadas por IA) no tienen bandera y quedan cubiertas por la
    // autenticación anterior.
    const document = await getDocumentByFileKey(key);
    if (document && !document.isPublic) {
      const requester = await getUserById(userId);
      if (document.userId !== userId && requester?.role !== "admin") {
        res.status(403).send("Forbidden");
        return;
      }
    }

    if (isLocalStorageEnabled()) {
      try {
        const localPath = resolveLocalStoragePath(key);
        if (!localPath || !fs.existsSync(localPath)) {
          res.status(404).send("Stored file not found");
          return;
        }

        // El Content-Type se fija desde el MIME registrado del documento (o
        // application/octet-stream si no hay registro), nunca desde la
        // extensión del archivo: un .html subido como texto no debe servirse
        // como HTML. nosniff impide que el navegador reinterprete el tipo.
        res.set("Cache-Control", "no-store");
        res.set("X-Content-Type-Options", "nosniff");
        res.set("Content-Type", document?.mimeType || "application/octet-stream");
        res.set("Content-Disposition", "inline");
        res.sendFile(localPath);
      } catch (error) {
        console.error("[StorageProxy] local storage error:", error);
        res.status(400).send("Invalid storage key");
      }
      return;
    }

    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) {
      res.status(500).send("Storage proxy not configured");
      return;
    }

    try {
      const forgeUrl = new URL(
        "v1/storage/presign/get",
        ENV.forgeApiUrl.replace(/\/+$/, "") + "/",
      );
      forgeUrl.searchParams.set("path", key);

      const forgeResp = await fetch(forgeUrl, {
        headers: { Authorization: `Bearer ${ENV.forgeApiKey}` },
      });

      if (!forgeResp.ok) {
        const body = await forgeResp.text().catch(() => "");
        console.error(`[StorageProxy] forge error: ${forgeResp.status} ${body}`);
        res.status(502).send("Storage backend error");
        return;
      }

      const { url } = (await forgeResp.json()) as { url: string };
      if (!url) {
        res.status(502).send("Empty signed URL from backend");
        return;
      }

      res.set("Cache-Control", "no-store");
      res.redirect(307, url);
    } catch (err) {
      console.error("[StorageProxy] failed:", err);
      res.status(502).send("Storage proxy error");
    }
  });
}
