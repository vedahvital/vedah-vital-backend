const crypto = require('crypto');
const { z } = require('zod');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const QrCodeModel = require('../models/QrCode');

const generateSchema = z.object({
  count: z.number().int().min(1).max(1000).default(1),
  product: z
    .object({
      name: z.string().optional(),
      brand: z.string().optional(),
      strength: z.string().optional(),
      blackPepperExtract: z.string().optional(),
      packSize: z.string().optional(),
      description: z.string().optional(),
      sku: z.string().optional(),
      batchNo: z.string().optional(),
      mfgDate: z.string().optional(),
      expDate: z.string().optional()
    })
    .optional(),
  labReports: z
    .object({
      potency: z.array(z.string()).max(5).optional(),
      heavyMetalsMicrobial: z.array(z.string()).max(5).optional(),
      allergens: z.array(z.string()).max(5).optional(),
      heavyMetals: z.array(z.string()).max(5).optional(),
      microbial: z.array(z.string()).max(5).optional()
    })
    .optional()
});

const updateUsedSchema = z.object({
  used: z.boolean()
});

const exportSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(1000)
});

function createCode() {
  const prefix = process.env.QR_PREFIX || 'VV';
  const token = crypto.randomBytes(12).toString('hex');
  return `${prefix}-${token}`;
}

async function generate(req, res) {
  const parsed = generateSchema.parse(req.body || {});

  const items = [];
  for (let i = 0; i < parsed.count; i += 1) {
    let code;
    for (let tries = 0; tries < 5; tries += 1) {
      code = createCode();
      const exists = await QrCodeModel.exists({ code });
      if (!exists) break;
    }

    const doc = await QrCodeModel.create({
      code,
      used: false,
      usedAt: null,
      product: parsed.product || {},
      labReports: parsed.labReports || { potency: [], heavyMetalsMicrobial: [], allergens: [], heavyMetals: [], microbial: [] }
    });

    items.push(doc);
  }

  res.json({
    items: items.map((d) => ({
      id: d._id.toString(),
      code: d.code,
      used: d.used,
      product: d.product,
      labReportsCount: {
        potency: d.labReports?.potency?.length || 0,
        heavyMetalsMicrobial: (d.labReports?.heavyMetalsMicrobial?.length || 0) + (d.labReports?.heavyMetals?.length || 0) + (d.labReports?.microbial?.length || 0),
        allergens: d.labReports?.allergens?.length || 0
      },
      createdAt: d.createdAt
    }))
  });
}

async function list(req, res) {
  const { used } = req.query;
  const filter = {};
  if (used === 'true') filter.used = true;
  if (used === 'false') filter.used = false;

  const limit = req.query.limit ? Math.min(Number(req.query.limit), 1000) : 100;
  const skip = req.query.skip ? Number(req.query.skip) : 0;

  const [items, total, totalAll, totalUsed] = await Promise.all([
    QrCodeModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    QrCodeModel.countDocuments(filter),
    QrCodeModel.countDocuments({}),
    QrCodeModel.countDocuments({ used: true })
  ]);

  res.json({
    total,
    totalAll,
    totalUsed,
    totalUnused: totalAll - totalUsed,
    items: items.map((d) => ({
      id: d._id.toString(),
      code: d.code,
      used: d.used,
      usedAt: d.usedAt,
      product: d.product,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt
    }))
  });
}

async function details(req, res) {
  const { id } = req.params;
  const d = await QrCodeModel.findById(id);
  if (!d) return res.status(404).json({ error: 'Not found' });

  const siteUrl = (process.env.SITE_URL || 'https://vedahvital.com').replace(/\/+$/, '');
  const verifyUrl = `${siteUrl}/verify?batch=${encodeURIComponent(d.code)}&source=qr`;
  const qrDataUrl = await QRCode.toDataURL(verifyUrl, { margin: 1, width: 256 });

  return res.json({
    id: d._id.toString(),
    code: d.code,
    used: d.used,
    usedAt: d.usedAt,
    product: d.product,
    labReports: d.labReports,
    qrDataUrl,
    verifyUrl,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt
  });
}

async function updateUsed(req, res) {
  const { id } = req.params;
  const { used } = updateUsedSchema.parse(req.body);

  const d = await QrCodeModel.findById(id);
  if (!d) return res.status(404).json({ error: 'Not found' });

  d.used = used;
  d.usedAt = used ? new Date() : null;
  await d.save();

  return res.json({
    id: d._id.toString(),
    code: d.code,
    used: d.used,
    usedAt: d.usedAt,
    product: d.product,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt
  });
}

async function exportPdf(req, res) {
  const { ids } = exportSchema.parse(req.body);
  const docs = await QrCodeModel.find({ _id: { $in: ids } }).sort({ createdAt: -1 });
  if (!docs.length) {
    return res.status(404).json({ error: 'No matching QR codes found' });
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="qrcodes.pdf"');

  // Use margin: 0 so PDFKit never triggers accidental auto-page-breaks near the bottom edge
  const doc = new PDFDocument({ size: 'A4', margin: 0 });
  doc.pipe(res);

  const siteUrl = (process.env.SITE_URL || 'https://vedahvital.com').replace(/\/+$/, '');
  const CM_TO_PT = 72 / 2.54;

  // Strict sizing: QR = 1.4cm x 1.4cm; QR + "scan to verify product" <= 2cm x 2cm cell
  const qrSize = 1.4 * CM_TO_PT;
  const cellSize = 2.0 * CM_TO_PT;
  const gap = 0.15 * CM_TO_PT; // 1.5mm gutter between cut cells for easy separation
  const pitch = cellSize + gap;

  const pageWidth = doc.page.width; // A4: 595.28 pt (21.0 cm)
  const pageHeight = doc.page.height; // A4: 841.89 pt (29.7 cm)
  const minMargin = 0.8 * CM_TO_PT; // Safe printer margin (~8mm)

  const cols = Math.floor((pageWidth - 2 * minMargin + gap) / pitch); // 9 columns
  const rows = Math.floor((pageHeight - 2 * minMargin + gap) / pitch); // 13 rows (117/page)
  const perPage = cols * rows;

  // Center the grid on the A4 page
  const gridWidth = cols * cellSize + (cols - 1) * gap;
  const gridHeight = rows * cellSize + (rows - 1) * gap;
  const startX = (pageWidth - gridWidth) / 2;
  const startY = (pageHeight - gridHeight) / 2;

  const label = 'scan to verify product';
  const labelFontSize = 5;
  const labelHeight = 6;
  const qrLabelGap = 2;
  const contentHeight = qrSize + qrLabelGap + labelHeight;
  const topOffset = (cellSize - contentHeight) / 2;

  for (let i = 0; i < docs.length; i += 1) {
    if (i > 0 && i % perPage === 0) {
      doc.addPage({ size: 'A4', margin: 0 });
    }

    const indexInPage = i % perPage;
    const col = indexInPage % cols;
    const row = Math.floor(indexInPage / cols);

    const cellX = startX + col * pitch;
    const cellY = startY + row * pitch;

    const item = docs[i];
    // Encode full verification URL so mobile cameras directly open verification page
    const verifyUrl = `${siteUrl}/verify?batch=${encodeURIComponent(item.code)}&source=qr`;
    // Generate high-res PNG buffer for sharp printing at 1.4cm x 1.4cm
    const buf = await QRCode.toBuffer(verifyUrl, {
      width: 300,
      margin: 1,
      errorCorrectionLevel: 'M'
    });

    // Subtle dashed cut border marking each 2cm x 2cm sticker boundary
    doc
      .save()
      .lineWidth(0.4)
      .dash(2, { space: 2 })
      .strokeColor('#cbd5e1')
      .rect(cellX, cellY, cellSize, cellSize)
      .stroke()
      .restore();

    const qrX = cellX + (cellSize - qrSize) / 2;
    const qrY = cellY + topOffset;
    doc.image(buf, qrX, qrY, { width: qrSize, height: qrSize });

    doc
      .fillColor('#111827')
      .font('Helvetica')
      .fontSize(labelFontSize)
      .text(label, cellX + 2, qrY + qrSize + qrLabelGap, {
        width: cellSize - 4,
        align: 'center'
      });
  }

  doc.end();
}

module.exports = { generate, list, details, updateUsed, exportPdf };
