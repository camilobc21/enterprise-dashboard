import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import { PDFDocument, PDFPage, rgb } from "pdf-lib";
import { Buffer } from "buffer";
import { flaskGet } from "../_core/flaskClient";

/** Una fila del CSV histórico. `canalOptimo` es null cuando se desconoce. */
interface HistoryCsvRow {
  timestamp: string;
  saturacion: number;
  ocupacion: number;
  perdida: number;
  redes: number;
  canalOptimo: number | null;
}

function asCsvNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Extrae el histórico de una respuesta de `GET /api/dashboard` de Flask.
 * Devuelve null si la respuesta no tiene la forma esperada (entonces quien
 * llama usa el respaldo legado). Los puntos sin timestamp válido se
 * descartan; el resto se tipa con valores numéricos seguros.
 */
function parseFlaskHistory(
  data: unknown,
): { rows: HistoryCsvRow[]; completo: boolean } | null {
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.historico)) {
    return null;
  }
  const rows: HistoryCsvRow[] = [];
  for (const item of record.historico as unknown[]) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const row = item as Record<string, unknown>;
    if (typeof row.timestamp !== "string" || !row.timestamp) {
      continue;
    }
    rows.push({
      timestamp: row.timestamp,
      saturacion: asCsvNumber(row.saturacion_general ?? row.saturacion),
      ocupacion: asCsvNumber(row.ocupacion_espectral ?? row.ocupacion),
      perdida: asCsvNumber(row.perdida_paquetes ?? row.perdida),
      redes: asCsvNumber(row.total_redes ?? row.redes),
      canalOptimo:
        typeof row.canal_optimo === "number" && Number.isFinite(row.canal_optimo)
          ? row.canal_optimo
          : null,
    });
  }
  return { rows, completo: record.historico_completo === true };
}

export const exportRouter = router({
  // Generar PDF de reporte WiFi
  generateWiFiReportPDF: protectedProcedure
    .input(
      z.object({
        title: z.string(),
        data: z.object({
          saturacion: z.number(),
          ocupacion: z.number(),
          perdida: z.number(),
          canales: z.array(
            z.object({
              canal: z.number(),
              saturacion: z.number(),
              interferencia: z.number(),
              riesgo: z.string(),
            })
          ),
          recomendaciones: z.array(z.string()),
          timestamp: z.string(),
        }),
      })
    )
    .mutation(async ({ input }) => {
      try {
        // Crear contenido HTML para PDF
        const htmlContent = `
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="UTF-8">
              <style>
                body {
                  font-family: Arial, sans-serif;
                  color: #333;
                  margin: 20px;
                }
                .header {
                  text-align: center;
                  border-bottom: 3px solid #3b82f6;
                  padding-bottom: 20px;
                  margin-bottom: 30px;
                }
                .header h1 {
                  margin: 0;
                  color: #1e40af;
                }
                .header p {
                  margin: 5px 0;
                  color: #666;
                }
                .section {
                  margin-bottom: 30px;
                }
                .section h2 {
                  color: #1e40af;
                  border-left: 4px solid #3b82f6;
                  padding-left: 10px;
                  margin-bottom: 15px;
                }
                .metrics {
                  display: grid;
                  grid-template-columns: 1fr 1fr 1fr;
                  gap: 20px;
                  margin-bottom: 20px;
                }
                .metric-card {
                  border: 1px solid #e5e7eb;
                  padding: 15px;
                  border-radius: 8px;
                  background: #f9fafb;
                }
                .metric-card .label {
                  font-size: 12px;
                  color: #666;
                  text-transform: uppercase;
                }
                .metric-card .value {
                  font-size: 28px;
                  font-weight: bold;
                  color: #1e40af;
                  margin-top: 5px;
                }
                table {
                  width: 100%;
                  border-collapse: collapse;
                  margin-top: 10px;
                }
                th {
                  background: #3b82f6;
                  color: white;
                  padding: 10px;
                  text-align: left;
                }
                td {
                  border-bottom: 1px solid #e5e7eb;
                  padding: 10px;
                }
                tr:nth-child(even) {
                  background: #f9fafb;
                }
                .recommendation {
                  background: #dbeafe;
                  border-left: 4px solid #3b82f6;
                  padding: 10px;
                  margin-bottom: 10px;
                  border-radius: 4px;
                }
                .footer {
                  margin-top: 40px;
                  text-align: center;
                  color: #999;
                  font-size: 12px;
                  border-top: 1px solid #e5e7eb;
                  padding-top: 20px;
                }
              </style>
            </head>
            <body>
              <div class="header">
                <h1>📊 ${input.title}</h1>
                <p>Reporte de Análisis WiFi IA Pro</p>
                <p>Generado: ${new Date(input.data.timestamp).toLocaleString("es-ES")}</p>
              </div>

              <div class="section">
                <h2>Métricas Generales</h2>
                <div class="metrics">
                  <div class="metric-card">
                    <div class="label">Saturación General</div>
                    <div class="value">${input.data.saturacion.toFixed(1)}%</div>
                  </div>
                  <div class="metric-card">
                    <div class="label">Ocupación Espectral</div>
                    <div class="value">${input.data.ocupacion.toFixed(1)}%</div>
                  </div>
                  <div class="metric-card">
                    <div class="label">Pérdida de Paquetes</div>
                    <div class="value">${input.data.perdida.toFixed(1)}%</div>
                  </div>
                </div>
              </div>

              <div class="section">
                <h2>Análisis por Canal</h2>
                <table>
                  <thead>
                    <tr>
                      <th>Canal</th>
                      <th>Saturación</th>
                      <th>Interferencia</th>
                      <th>Riesgo</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${input.data.canales
                      .map(
                        (c) => `
                      <tr>
                        <td>Canal ${c.canal}</td>
                        <td>${c.saturacion.toFixed(1)}%</td>
                        <td>${c.interferencia.toFixed(1)}%</td>
                        <td>${c.riesgo}</td>
                      </tr>
                    `
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>

              <div class="section">
                <h2>Recomendaciones</h2>
                ${input.data.recomendaciones.map((rec) => `<div class="recommendation">✓ ${rec}</div>`).join("")}
              </div>

              <div class="footer">
                <p>Este reporte fue generado automáticamente por el sistema WiFi IA Pro</p>
                <p>Para más información, visite el dashboard</p>
              </div>
            </body>
          </html>
        `;

        // Generar PDF usando pdf-lib
        try {
          const pdfDoc = await PDFDocument.create();
          const page = pdfDoc.addPage([612, 792]); // Tamaño Letter
          const { height } = page.getSize();
          let yPosition = height - 50;

          // Colores
          const darkBlue = rgb(30 / 255, 64 / 255, 175 / 255);
          const lightBlue = rgb(59 / 255, 130 / 255, 246 / 255);
          const black = rgb(0, 0, 0);
          const gray = rgb(102 / 255, 102 / 255, 102 / 255);

          // Encabezado
          page.drawText(input.title, {
            x: 50,
            y: yPosition,
            size: 24,
            color: darkBlue,
            maxWidth: 512,
          });
          yPosition -= 30;

          page.drawText("Reporte de Análisis WiFi IA Pro", {
            x: 50,
            y: yPosition,
            size: 12,
            color: gray,
          });
          yPosition -= 20;

          page.drawText(`Generado: ${new Date(input.data.timestamp).toLocaleString("es-ES")}`, {
            x: 50,
            y: yPosition,
            size: 10,
            color: gray,
          });
          yPosition -= 40;

          // Línea separadora
          page.drawLine({
            start: { x: 50, y: yPosition },
            end: { x: 562, y: yPosition },
            thickness: 2,
            color: lightBlue,
          });
          yPosition -= 30;

          // Métricas Generales
          page.drawText("Métricas Generales", {
            x: 50,
            y: yPosition,
            size: 14,
            color: darkBlue,
          });
          yPosition -= 25;

          const metrics = [
            { label: "Saturación General", value: `${input.data.saturacion.toFixed(1)}%` },
            { label: "Ocupación Espectral", value: `${input.data.ocupacion.toFixed(1)}%` },
            { label: "Pérdida de Paquetes", value: `${input.data.perdida.toFixed(1)}%` },
          ];

          metrics.forEach((metric, idx) => {
            const xPos = 50 + idx * 170;
            page.drawText(metric.label, {
              x: xPos,
              y: yPosition,
              size: 10,
              color: gray,
            });
            page.drawText(metric.value, {
              x: xPos,
              y: yPosition - 20,
              size: 16,
              color: darkBlue,
            });
          });
          yPosition -= 60;

          // Análisis por Canal
          page.drawText("Análisis por Canal", {
            x: 50,
            y: yPosition,
            size: 14,
            color: darkBlue,
          });
          yPosition -= 25;

          // Tabla de canales
          const tableHeaders = ["Canal", "Saturación", "Interferencia", "Riesgo"];
          const colWidths = [100, 130, 130, 100];
          let xPos = 50;

          tableHeaders.forEach((header, idx) => {
            page.drawText(header, {
              x: xPos,
              y: yPosition,
              size: 10,
              color: rgb(1, 1, 1),
            });
            xPos += colWidths[idx];
          });
          yPosition -= 20;

          // Filas de canales
          input.data.canales.slice(0, 5).forEach((canal) => {
            xPos = 50;
            const rowData = [
              `Canal ${canal.canal}`,
              `${canal.saturacion.toFixed(1)}%`,
              `${canal.interferencia.toFixed(1)}%`,
              canal.riesgo,
            ];
            rowData.forEach((data, idx) => {
              page.drawText(data, {
                x: xPos,
                y: yPosition,
                size: 9,
                color: black,
              });
              xPos += colWidths[idx];
            });
            yPosition -= 15;
          });
          yPosition -= 20;

          // Recomendaciones
          page.drawText("Recomendaciones", {
            x: 50,
            y: yPosition,
            size: 14,
            color: darkBlue,
          });
          yPosition -= 20;

          input.data.recomendaciones.slice(0, 4).forEach((rec) => {
            page.drawText(`* ${rec}`, {
              x: 60,
              y: yPosition,
              size: 9,
              color: black,
              maxWidth: 500,
            });
            yPosition -= 15;
          });

          // Footer
          page.drawText("Este reporte fue generado automáticamente por el sistema WiFi IA Pro", {
            x: 50,
            y: 30,
            size: 8,
            color: gray,
          });

          const pdfBytes = await pdfDoc.save();
          const base64Pdf = Buffer.from(pdfBytes).toString("base64");

          return {
            success: true,
            pdf: base64Pdf,
            filename: `wifi-report-${Date.now()}.pdf`,
            mimeType: "application/pdf",
          };
        } catch (pdfError) {
          console.error("[Export] Error generando PDF:", pdfError);
          // Fallback a HTML si falla PDF
          return {
            success: true,
            html: htmlContent,
            filename: `wifi-report-${Date.now()}.html`,
          };
        }
      } catch (error) {
        console.error("[Export] Error generando reporte:", error);
        throw new Error("Error generando reporte");
      }
    }),

  // Generar CSV de datos históricos
  // Histórico real (bloque A, 2026-12-08): antes el cliente enviaba los
  // datos y, como Flask solo devolvía el último escaneo, el CSV salía con
  // un único punto. Ahora este procedimiento pide el histórico a Flask
  // (`GET /api/dashboard?rango=…`, vía `flaskGet`) y exporta esos puntos.
  // `data` se mantiene solo como legado: se usa únicamente si Flask no
  // devuelve histórico (caído o sin datos), y nunca se inventan filas: si
  // no hay nada que exportar, el CSV lleva solo cabeceras y una nota.
  generateWiFiHistoryCSV: protectedProcedure
    .input(
      z.object({
        rango: z.enum(["24h", "7d", "30d"]).optional(),
        horas: z.number().int().min(1).max(2160).optional(),
        data: z
          .array(
            z.object({
              timestamp: z.string(),
              saturacion: z.number(),
              ocupacion: z.number(),
              perdida: z.number(),
              redes: z.number(),
            }),
          )
          .optional(),
      })
    )
    .mutation(async ({ input }) => {
      try {
        // 1. Histórico real desde Flask (con el rango pedido, si lo hay).
        let rows: HistoryCsvRow[] = [];
        let historicoCompleto = false;
        let fuente: "flask" | "cliente" | "vacio" = "vacio";

        const params = new URLSearchParams();
        if (input.rango) {
          params.set("rango", input.rango);
        } else if (input.horas !== undefined) {
          params.set("horas", String(input.horas));
        }
        const endpoint = `/api/dashboard${params.size ? `?${params.toString()}` : ""}`;
        try {
          const dashboard: unknown = await flaskGet<unknown>(endpoint);
          const parsed = parseFlaskHistory(dashboard);
          if (parsed) {
            rows = parsed.rows;
            historicoCompleto = parsed.completo;
            fuente = rows.length > 0 ? "flask" : "vacio";
          }
        } catch (flaskError) {
          console.warn("[Export] Flask no devolvió histórico para el CSV:", flaskError);
        }

        // 2. Respaldo legado: solo si Flask no trajo nada y el cliente
        // aportó datos. No se inventa ninguna fila.
        if (rows.length === 0 && input.data && input.data.length > 0) {
          rows = input.data.map((d) => ({
            timestamp: d.timestamp,
            saturacion: d.saturacion,
            ocupacion: d.ocupacion,
            perdida: d.perdida,
            redes: d.redes,
            canalOptimo: null,
          }));
          historicoCompleto = false;
          fuente = "cliente";
        }

        // 3. CSV. Las líneas `# …` son notas, no filas de datos.
        const headers = [
          "Timestamp",
          "Redes",
          "Saturación (%)",
          "Ocupación (%)",
          "Pérdida (%)",
          "Canal óptimo",
        ];
        const notes: string[] = [];
        if (fuente === "vacio") {
          notes.push("# Nota: sin datos históricos disponibles; no se exportó ninguna fila.");
        } else if (!historicoCompleto) {
          notes.push(
            "# Nota: histórico incompleto (MySQL no disponible en Flask); solo se incluye el último escaneo.",
          );
        }
        const csvRows = rows.map((d) => [
          d.timestamp,
          d.redes,
          d.saturacion.toFixed(2),
          d.ocupacion.toFixed(2),
          d.perdida.toFixed(2),
          d.canalOptimo === null ? "" : d.canalOptimo,
        ]);
        const csv = [...notes, headers.join(","), ...csvRows.map((row) => row.join(","))].join("\n");

        return {
          success: true,
          csv,
          filename: `wifi-history-${Date.now()}.csv`,
          historico_completo: historicoCompleto,
          filas: rows.length,
          fuente,
        };
      } catch (error) {
        console.error("[Export] Error generando CSV:", error);
        throw new Error("Error generando CSV");
      }
    }),

  // Generar reporte de alertas
  generateAlertsReport: protectedProcedure
    .input(
      z.object({
        alerts: z.array(
          z.object({
            timestamp: z.string(),
            tipo: z.string(),
            severidad: z.string(),
            descripcion: z.string(),
          })
        ),
      })
    )
    .mutation(async ({ input }) => {
      try {
        const htmlContent = `
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="UTF-8">
              <style>
                body { font-family: Arial, sans-serif; margin: 20px; }
                h1 { color: #1e40af; }
                .alert { 
                  border-left: 4px solid #ef4444;
                  padding: 10px;
                  margin-bottom: 10px;
                  background: #fef2f2;
                }
                .alert.warning {
                  border-left-color: #f97316;
                  background: #fffbeb;
                }
                .alert.info {
                  border-left-color: #3b82f6;
                  background: #eff6ff;
                }
              </style>
            </head>
            <body>
              <h1>📋 Reporte de Alertas</h1>
              <p>Generado: ${new Date().toLocaleString("es-ES")}</p>
              ${input.alerts
                .map(
                  (a) => `
                <div class="alert ${a.severidad.toLowerCase()}">
                  <strong>${a.timestamp}</strong> - ${a.tipo}<br>
                  <small>${a.descripcion}</small>
                </div>
              `
                )
                .join("")}
            </body>
          </html>
        `;

        return {
          success: true,
          html: htmlContent,
          filename: `alerts-report-${Date.now()}.html`,
        };
      } catch (error) {
        console.error("[Export] Error generando reporte de alertas:", error);
        throw new Error("Error generando reporte de alertas");
      }
    }),
});
