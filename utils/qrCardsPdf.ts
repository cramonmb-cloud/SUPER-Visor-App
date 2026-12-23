import type { jsPDF } from 'jspdf';

/**
 * Generates a single Letter-size PDF with 4 payment cards per page (2x2),
 * matching the exact layout, typography, spacing, and cut-and-stack folio ordering
 * of the reference template. QR codes are drawn as pure vector rectangles for
 * crisp print quality and small file size even for 1,000+ card batches.
 */
export interface ExportQRCardsPdfOptions {
  codes: string[];
  filename: string;
  onProgress?: (current: number, total: number) => void;
}

// Letter dimensions in millimeters
const PAGE_W = 215.9;
const PAGE_H = 279.4;

// Exact 2x2 grid placement in millimeters (measured from reference Letter sheet)
const MARGIN_LEFT = 6.5;
const GAP_X = 19.0;
const CARD_W = (PAGE_W - MARGIN_LEFT * 2 - GAP_X) / 2; // 91.95 mm

const MARGIN_TOP = 11.8;
const GAP_Y = 20.0;
const CARD_H = 120.3;

const SLOTS: ReadonlyArray<{ x: number; y: number }> = [
  { x: MARGIN_LEFT, y: MARGIN_TOP },
  { x: MARGIN_LEFT + CARD_W + GAP_X, y: MARGIN_TOP },
  { x: MARGIN_LEFT, y: MARGIN_TOP + CARD_H + GAP_Y },
  { x: MARGIN_LEFT + CARD_W + GAP_X, y: MARGIN_TOP + CARD_H + GAP_Y },
];

// Card internal proportions (relative to slot origin ox, oy)
const LEFT_FIELDS_W = 63.6;
const QR_COL_X = 65.1;
const QR_COL_W = CARD_W - QR_COL_X; // 26.85 mm
const FOLIO_BAR_H = 4.6;
const QR_BOX_Y = 5.2;
const QR_BOX_H = QR_COL_W; // Square frame
const QR_INNER_PAD = 1.6;

// Table geometry
const TABLE_TOP_Y = 33.4;
const TABLE_BOTTOM_Y = 115.6;
const HEADER_H = 6.0;
const ROWS = 15;
const ROW_H = (TABLE_BOTTOM_Y - TABLE_TOP_Y - HEADER_H) / ROWS;

const MAIN_TABLE_W = 80.0;
const RECEIPT_GAP = 0.8;
const RECEIPT_X = MAIN_TABLE_W + RECEIPT_GAP; // 80.8 mm
const RECEIPT_W = CARD_W - RECEIPT_X; // 11.15 mm

// Main table column widths (sum = 80.0 mm)
const COL_S = 6.0;
const COL_FECHA = 18.2;
const COL_ABONO = 18.6;
const COL_FIRMA = 18.6;
const COL_MULTA = MAIN_TABLE_W - (COL_S + COL_FECHA + COL_ABONO + COL_FIRMA); // 18.6 mm

const COL_X = {
  s: 0,
  fecha: COL_S,
  abono: COL_S + COL_FECHA,
  firma: COL_S + COL_FECHA + COL_ABONO,
  multa: COL_S + COL_FECHA + COL_ABONO + COL_FIRMA,
};

function drawVectorQR(
  doc: jsPDF,
  QRCodeLib: typeof import('qrcode'),
  code: string,
  x: number,
  y: number,
  size: number
) {
  const qr = QRCodeLib.create(code, { errorCorrectionLevel: 'M' });
  const modules = qr.modules;
  const count = modules.size;
  const moduleSize = size / count;

  doc.setFillColor(0, 0, 0);
  // Slight overlap avoids hairline white anti-aliasing seams between adjacent modules in PDF viewers
  const overlap = 0.012;
  for (let row = 0; row < count; row++) {
    let runStart = -1;
    for (let col = 0; col <= count; col++) {
      const isDark = col < count && Boolean(modules.get(row, col));
      if (isDark && runStart === -1) {
        runStart = col;
      } else if (!isDark && runStart !== -1) {
        // Merge horizontal runs of dark modules into a single rect (much smaller PDF & faster render)
        const rx = x + runStart * moduleSize;
        const ry = y + row * moduleSize;
        const rw = (col - runStart) * moduleSize + overlap;
        const rh = moduleSize + overlap;
        doc.rect(rx, ry, rw, rh, 'F');
        runStart = -1;
      }
    }
  }
}

function drawPaymentCard(
  doc: jsPDF,
  QRCodeLib: typeof import('qrcode'),
  ox: number,
  oy: number,
  code: string
) {
  doc.setDrawColor(0, 0, 0);
  doc.setTextColor(0, 0, 0);

  // 1. Folio black bar above QR
  doc.setFillColor(0, 0, 0);
  doc.roundedRect(ox + QR_COL_X, oy, QR_COL_W, FOLIO_BAR_H, 1.0, 1.0, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  const folioFontSize = code.length > 12 ? 6.0 : code.length > 10 ? 7.0 : 8.6;
  doc.setFontSize(folioFontSize);
  doc.text(code, ox + QR_COL_X + QR_COL_W / 2, oy + 3.25, { align: 'center' });

  // 2. QR frame + vector QR
  doc.setFillColor(255, 255, 255);
  doc.setLineWidth(0.45);
  doc.roundedRect(ox + QR_COL_X, oy + QR_BOX_Y, QR_COL_W, QR_BOX_H, 1.8, 1.8, 'FD');
  drawVectorQR(
    doc,
    QRCodeLib,
    code,
    ox + QR_COL_X + QR_INNER_PAD,
    oy + QR_BOX_Y + QR_INNER_PAD,
    QR_COL_W - QR_INNER_PAD * 2
  );

  // 3. Three rounded text boxes on the left (positioned lower to preserve exact clearance for the logo above)
  doc.setTextColor(0, 0, 0);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(5.7);
  doc.setLineWidth(0.35);

  const infoBoxes = [
    { label: 'Nombre:', y: 9.4 },
    { label: 'Dirección:', y: 14.7 },
    { label: 'Mercancía por:', y: 20.0 },
  ];
  const boxH = 4.6;
  for (const box of infoBoxes) {
    doc.roundedRect(ox, oy + box.y, LEFT_FIELDS_W, boxH, 1.0, 1.0, 'S');
    doc.text(box.label, ox + 1.2, oy + box.y + 3.15);
  }

  // 4. Two underlined metadata lines below the boxes
  doc.setLineWidth(0.35);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.2);

  // Row A: Cel: ____ Fecha: ____
  const rowAY = oy + 28.2;
  doc.text('Cel:', ox + 0.6, rowAY);
  doc.line(ox + 4.9, rowAY + 0.25, ox + 32.0, rowAY + 0.25);
  doc.text('Fecha:', ox + 33.4, rowAY);
  doc.line(ox + 40.9, rowAY + 0.25, ox + LEFT_FIELDS_W, rowAY + 0.25);

  // Row B: Abono: $ ____ Semanal: ____
  const rowBY = oy + 32.0;
  doc.text('Abono: $', ox + 0.6, rowBY);
  doc.line(ox + 10.6, rowBY + 0.25, ox + 32.0, rowBY + 0.25);
  doc.text('Semanal:', ox + 33.4, rowBY);
  doc.line(ox + 43.7, rowBY + 0.25, ox + LEFT_FIELDS_W, rowBY + 0.25);

  // 5. Main 15-week table (5 columns) — draw internal lines first, then crisp rounded outer border
  const headerBottomY = oy + TABLE_TOP_Y + HEADER_H;
  const tableTopAbs = oy + TABLE_TOP_Y;
  const tableBottomAbs = oy + TABLE_BOTTOM_Y;
  const tableH = TABLE_BOTTOM_Y - TABLE_TOP_Y;

  // Vertical column dividers inside main table
  doc.setLineWidth(0.3);
  doc.line(ox + COL_X.fecha, tableTopAbs, ox + COL_X.fecha, tableBottomAbs);
  doc.line(ox + COL_X.abono, tableTopAbs, ox + COL_X.abono, tableBottomAbs);
  doc.line(ox + COL_X.firma, tableTopAbs, ox + COL_X.firma, tableBottomAbs);
  doc.line(ox + COL_X.multa, tableTopAbs, ox + COL_X.multa, tableBottomAbs);

  // Bold header divider
  doc.setLineWidth(0.62);
  doc.line(ox, headerBottomY, ox + MAIN_TABLE_W, headerBottomY);

  // Horizontal row dividers (1..14)
  doc.setLineWidth(0.28);
  for (let r = 1; r < ROWS; r++) {
    const ry = headerBottomY + r * ROW_H;
    doc.line(ox, ry, ox + MAIN_TABLE_W, ry);
  }

  // Outer rounded frame of main table
  doc.setLineWidth(0.45);
  doc.roundedRect(ox, tableTopAbs, MAIN_TABLE_W, tableH, 1.8, 1.8, 'S');

  // Main table header labels
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  const headerTextY = tableTopAbs + 4.25;
  doc.text('S', ox + COL_X.s + COL_S / 2, headerTextY, { align: 'center' });
  doc.text('FECHA', ox + COL_X.fecha + COL_FECHA / 2, headerTextY, { align: 'center' });
  doc.text('ABONO', ox + COL_X.abono + COL_ABONO / 2, headerTextY, { align: 'center' });
  doc.text('FIRMA', ox + COL_X.firma + COL_FIRMA / 2, headerTextY, { align: 'center' });
  doc.text('MULTA', ox + COL_X.multa + COL_MULTA / 2, headerTextY, { align: 'center' });

  // Week numbers 1..15
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.6);
  for (let r = 0; r < ROWS; r++) {
    const numY = headerBottomY + r * ROW_H + ROW_H * 0.72;
    doc.text(String(r + 1), ox + COL_S / 2, numY, { align: 'center' });
  }

  // 6. Detached right column: NO. RECIBO (15 rows)
  const recX = ox + RECEIPT_X;
  doc.setLineWidth(0.62);
  doc.line(recX, headerBottomY, recX + RECEIPT_W, headerBottomY);

  doc.setLineWidth(0.28);
  for (let r = 1; r < ROWS; r++) {
    const ry = headerBottomY + r * ROW_H;
    doc.line(recX, ry, recX + RECEIPT_W, ry);
  }

  doc.setLineWidth(0.45);
  doc.roundedRect(recX, tableTopAbs, RECEIPT_W, tableH, 1.8, 1.8, 'S');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(4.4);
  doc.text('NO.', recX + RECEIPT_W / 2, tableTopAbs + 2.45, { align: 'center' });
  doc.setFontSize(6.6);
  doc.text('RECIBO', recX + RECEIPT_W / 2, tableTopAbs + 4.95, { align: 'center' });

  // 7. Footer: ¡Gracias por su preferencia!  Retraso  1[ ] 2[ ] 3[ ]
  const footerY = oy + 119.35;
  doc.setFont('helvetica', 'bolditalic');
  doc.setFontSize(8.3);
  doc.text('¡Gracias por su preferencia!', ox + 0.6, footerY);

  doc.setFont('helvetica', 'italic');
  doc.setFontSize(8.2);
  doc.text('Retraso', ox + 50.8, footerY);

  const checkBoxes = [
    { num: '1', x: 66.8 },
    { num: '2', x: 74.9 },
    { num: '3', x: 83.0 },
  ];
  doc.setLineWidth(0.28);
  for (const cb of checkBoxes) {
    doc.setFont('helvetica', 'bolditalic');
    doc.setFontSize(8.2);
    doc.text(cb.num, ox + cb.x, footerY);
    doc.rect(ox + cb.x + 2.1, footerY - 2.65, 2.9, 2.9, 'S');
  }
}

export async function exportQRCardsLetterPDF({
  codes,
  filename,
  onProgress,
}: ExportQRCardsPdfOptions): Promise<void> {
  if (!codes || codes.length === 0) {
    throw new Error('No hay códigos para exportar.');
  }

  const [{ jsPDF }, QRCodeLib] = await Promise.all([
    import('jspdf'),
    import('qrcode'),
  ]);

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'letter',
    compress: true,
  });

  const totalPages = Math.ceil(codes.length / 4);
  let processed = 0;

  for (let p = 0; p < totalPages; p++) {
    if (p > 0) doc.addPage('letter', 'portrait');

    // Cut-and-stack order matching the reference template:
    // page p receives [p, p + totalPages, p + 2*totalPages, p + 3*totalPages]
    for (let s = 0; s < 4; s++) {
      const codeIndex = p + s * totalPages;
      if (codeIndex >= codes.length) continue;
      const code = String(codes[codeIndex] || '').trim().toUpperCase();
      if (!code) continue;
      const slot = SLOTS[s];
      drawPaymentCard(doc, QRCodeLib, slot.x, slot.y, code);
      processed++;
    }

    if (onProgress && (p % 5 === 0 || p === totalPages - 1)) {
      onProgress(processed, codes.length);
      // Yield to browser so UI stays responsive on 500-2,000 card batches
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  doc.save(filename);
}
