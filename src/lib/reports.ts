import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import JSZip from 'jszip';
import { autoTable } from 'jspdf-autotable';
import { FACILITY_RATING_LABEL, METER_FLAG_LABEL, TRACTOR_STATUS_LABEL } from '../../shared/domain';
import { api, fetchBlob } from './api';
import { fmtDate, fmtDateTime, fmtDistance, safeName } from './format';
import { isDocumentPhoto, type Photo, type Settings, type Tractor, type VisitDetail } from './types';

// ------------------------------------------------------------------ helpers

export function saveBlob(blob: Blob, filename: string) {
  // Inside the Android app the built-in browser ignores downloads: save the file and open the Share sheet instead.
  if (Capacitor.isNativePlatform()) {
    void shareFromApp(blob, filename);
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function shareFromApp(blob: Blob, filename: string) {
  if (!Capacitor.isPluginAvailable('Filesystem') || !Capacitor.isPluginAvailable('Share')) {
    alert('Downloads need the latest version of the app. For now, open the website in Chrome to download.');
    return;
  }
  try {
    const data = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
    const { uri } = await Filesystem.writeFile({ path: filename, data, directory: Directory.Cache });
    await Share.share({ title: filename, files: [uri], dialogTitle: 'Save or send the file' });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (!/cancel/i.test(msg)) alert(`Could not share the file: ${msg}`);
  }
}

const tractorName = (t: Tractor) => t.verified_reg || t.reg_no || t.verified_chassis || t.chassis_no || `Tractor-${t.id}`;
const placeOf = (d: VisitDetail, t: Tractor) =>
  t.status === 'not_found' || t.status === 'pending' ? '' : t.location_id ? d.locations.find((l) => l.id === t.location_id)?.name ?? 'Other place' : 'Centre';
const meterText = (t: Tractor) => (t.meter_reading == null ? '' : `${t.meter_reading} ${t.meter_unit === 'hours' ? 'hours' : 'km'}`);
const prevText = (t: Tractor) => (t.prev_meter == null ? (t.meter_reading == null ? '' : 'First reading') : `${t.prev_meter} (${fmtDate(t.prev_date ?? '')})`);
/** Remarks plus automatic notes: look-alike chassis, plate of another stock tractor, meter movement. */
function autoRemarks(d: VisitDetail, t: Tractor) {
  const notes: string[] = [];
  const rel = t.related_id ? d.tractors.find((x) => x.id === t.related_id) : null;
  if (t.related_reason === 'partial_chassis')
    notes.push(`Verified – chassis in records incomplete (records: ${t.chassis_no}; on tractor: ${t.verified_chassis})`);
  if (rel && t.related_reason === 'near_chassis') notes.push(`Chassis close to ${rel.chassis_no} (${rel.reg_no ?? ''}) in records – re-checked by auditor`);
  if (rel && t.related_reason === 'same_plate') notes.push(`Plate ${rel.reg_no} is in records with a different chassis (${rel.chassis_no})`);
  if (t.meter_flag) notes.push(METER_FLAG_LABEL[t.meter_flag]);
  if (t.remarks) notes.push(t.remarks);
  if (t.office_remarks) notes.push(`Reviewer: ${t.office_remarks}`);
  return notes.join('; ');
}
const baseName = (d: VisitDetail) => `${safeName(d.visit.centre_name)}_${d.visit.audit_date}`;

export function summarise(d: VisitDetail) {
  const inv = d.tractors.filter((t) => t.source === 'inventory');
  return {
    inventory: inv.length,
    verified: inv.filter((t) => t.status === 'verified').length,
    mismatch: inv.filter((t) => t.status === 'mismatch'),
    short: inv.filter((t) => t.status === 'not_found'),
    extra: d.tractors.filter((t) => t.source === 'extra'),
    pending: inv.filter((t) => t.status === 'pending').length,
  };
}

const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF374151' } };
const STATUS_FILL: Record<string, string> = {
  verified: 'FFDCFCE7',
  mismatch: 'FFFEF3C7',
  not_found: 'FFFEE2E2',
  extra: 'FFDBEAFE',
};
const thin: Partial<ExcelJS.Borders> = {
  top: { style: 'thin' },
  left: { style: 'thin' },
  bottom: { style: 'thin' },
  right: { style: 'thin' },
};

function styleHeader(row: ExcelJS.Row) {
  row.eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = HEADER_FILL;
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    c.border = thin;
  });
  row.height = 46;
}

type Img = { bytes: Uint8Array; w: number; h: number; type: 'JPEG' | 'PNG' };
/** Client's logo (top left) and the audit firm's logo (top right) on every report. */
export type Logos = { client: Img | null; firm: Img | null };

async function loadStatic(url: string): Promise<Img | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    const img: Img = { bytes: new Uint8Array(await blob.arrayBuffer()), w: bmp.width, h: bmp.height, type: 'PNG' };
    bmp.close();
    return img;
  } catch {
    return null;
  }
}

let logosCache: Promise<Logos> | null = null;
export function loadLogos(): Promise<Logos> {
  logosCache ??= Promise.all([loadStatic('/brand/tj-logo.png'), loadStatic('/brand/sjbj-logo.png')]).then(([client, firm]) => ({ client, firm }));
  return logosCache;
}

const logoIds = new WeakMap<ExcelJS.Workbook, { client?: number; firm?: number }>();
/** Reserve rows at the top of a sheet and place both logos: client left, firm right (col = 0-based column of the right edge). */
export function addLogoRows(wb: ExcelJS.Workbook, ws: ExcelJS.Worksheet, logos: Logos | undefined, rightCol: number) {
  for (let i = 0; i < 4; i++) ws.addRow([]).height = 19;
  if (!logos) return;
  let ids = logoIds.get(wb);
  if (!ids) {
    ids = {
      client: logos.client ? wb.addImage({ buffer: logos.client.bytes as unknown as ExcelJS.Buffer, extension: 'png' }) : undefined,
      firm: logos.firm ? wb.addImage({ buffer: logos.firm.bytes as unknown as ExcelJS.Buffer, extension: 'png' }) : undefined,
    };
    logoIds.set(wb, ids);
  }
  if (ids.client !== undefined && logos.client) {
    const h = 88;
    ws.addImage(ids.client, { tl: { col: 0.05, row: 0.1 }, ext: { width: (logos.client.w / logos.client.h) * h, height: h } });
  }
  if (ids.firm !== undefined && logos.firm) {
    const w = 230;
    ws.addImage(ids.firm, { tl: { col: rightCol, row: 1.2 }, ext: { width: w, height: (logos.firm.h / logos.firm.w) * w } });
  }
}

/** One worksheet in the client's "Physical stock count and reconciliation" format. */
function addCentreSheet(wb: ExcelJS.Workbook, d: VisitDetail, s: Settings, logos?: Logos, sheetName?: string) {
  const v = d.visit;
  const ws = wb.addWorksheet((sheetName ?? v.centre_name).slice(0, 31));
  ws.columns = [{ width: 24 }, { width: 22 }, { width: 24 }, { width: 28 }, { width: 40 }, { width: 20 }, { width: 18 }, { width: 16 }, { width: 20 }, { width: 12 }];
  ws.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.4, right: 0.4, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } };
  addLogoRows(wb, ws, logos, 8.4);
  const top = ws.addRow(['Physical stock count and reconciliation and Chassis number verification']);
  top.font = { bold: true, size: 13 };
  ws.mergeCells(top.number, 1, top.number, 5);
  ws.addRow(['Firm:', s.client_name]);
  ws.addRow(['Location:', `${v.centre_name}, ${v.state}`]);
  ws.addRow(['Date:', fmtDate(v.audit_date)]);
  ws.addRow(['Verified By:', s.firm_name]);
  ws.addRow(['Auditor:', v.auditor_name ?? '']);
  for (let r = top.number + 1; r <= top.number + 5; r++) ws.getCell(r, 1).font = { bold: true };
  ws.addRow([]);
  if (v.outcome === 'not_done') {
    const n = ws.addRow([`AUDIT NOT CARRIED OUT: ${v.outcome_reason ?? ''} – stock was not checked (storefront photo and GPS recorded).`]);
    ws.mergeCells(n.number, 1, n.number, 5);
    n.font = { bold: true, color: { argb: 'FFB91C1C' } };
    n.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
    ws.addRow([]);
  }

  styleHeader(
    ws.addRow([
      'chassisNumber',
      'RC Number (as verified by the auditor)',
      'Chassis Number (as verified by the auditor)',
      'Status: Verified / Chassis Number Mismatch / Not Found',
      'Remarks',
      'Engine Number (as seen)',
      'Where shown',
      'Meter reading',
      'Previous reading (date)',
      'Difference',
    ]),
  );
  for (const t of d.tractors) {
    const row = ws.addRow([
      t.source === 'extra' ? '(not in inventory)' : t.chassis_no ?? '',
      t.status === 'not_found' ? '' : t.verified_reg ?? t.reg_no ?? '',
      t.status === 'not_found' ? '' : t.verified_chassis ?? '',
      v.outcome === 'not_done' && t.status === 'pending' ? 'Not audited' : TRACTOR_STATUS_LABEL[t.status],
      autoRemarks(d, t) || (t.source === 'inventory' && t.status === 'not_found' ? `Listed as ${t.reg_no ?? ''}` : 'NA'),
      t.status === 'not_found' ? '' : t.seen_engine ?? '',
      placeOf(d, t),
      meterText(t),
      prevText(t),
      t.meter_diff ?? '',
    ]);
    row.eachCell({ includeEmpty: true }, (c, col) => {
      c.border = thin;
      c.alignment = { vertical: 'middle', wrapText: col === 5 || col === 7 };
      // keep long chassis numbers as text so Excel does not turn them into 9.3E+11
      if (col <= 3 || col === 6) c.numFmt = '@';
    });
    const fill = STATUS_FILL[t.status];
    if (fill) row.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    if (t.meter_flag) row.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
  }

  const sum = summarise(d);
  ws.addRow([]);
  styleHeader(ws.addRow(['Summary', 'Count']));
  const lines: [string, number][] = [
    ['Tractors in inventory list', sum.inventory],
    ['Verified', sum.verified],
    ['Chassis number mismatch', sum.mismatch.length],
    ['Short (in inventory, not found)', sum.short.length],
    ['Extra (found, not in inventory)', sum.extra.length],
    ...(v.pending_at_count != null ? ([['Not shown at first count (before other places)', v.pending_at_count]] as [string, number][]) : []),
    ...(d.locations.length ? ([['Shown at other places', d.tractors.filter((t) => t.location_id).length]] as [string, number][]) : []),
    ['Meter reading flagged', d.tractors.filter((t) => t.meter_flag).length],
  ];
  for (const l of lines) ws.addRow(l).eachCell((c) => (c.border = thin));
  if (v.missing_explanation) {
    const r = ws.addRow(["Manager's explanation for tractors not shown:", v.missing_explanation]);
    ws.mergeCells(r.number, 2, r.number, 5);
    r.getCell(1).font = { bold: true };
    r.getCell(2).alignment = { wrapText: true, vertical: 'top' };
  }
  if (d.locations.length) {
    ws.addRow([]);
    styleHeader(ws.addRow(['Other place', 'Type', 'Address', 'Distance from centre', 'Checked in']));
    for (const l of d.locations)
      ws.addRow([l.name, l.kind ?? '', l.address ?? '', l.distance_m != null ? fmtDistance(l.distance_m) : '', fmtDateTime(l.arrived_at)]).eachCell((c) => (c.border = thin));
  }

  if (sum.short.length || sum.extra.length) {
    ws.addRow([]);
    styleHeader(ws.addRow(['Short / Extra', 'Registration No', 'Chassis No', 'Engine No', 'Remarks']));
    for (const t of sum.short) ws.addRow(['Short', t.reg_no, t.chassis_no, t.engine_no, t.remarks ?? '']).eachCell((c) => (c.border = thin));
    for (const t of sum.extra) ws.addRow(['Extra', t.reg_no, t.chassis_no, t.seen_engine ?? '', autoRemarks(d, t)]).eachCell((c) => (c.border = thin));
  }

  ws.addRow([]);
  styleHeader(ws.addRow(['Accessories', 'Qty', 'Remark']));
  ws.mergeCells(ws.rowCount, 3, ws.rowCount, 5);
  if (!d.accessories.length) ws.addRow(['None recorded', '', '']);
  for (const a of d.accessories) {
    const row = ws.addRow([a.name, a.qty, a.remarks || 'NA']);
    ws.mergeCells(row.number, 3, row.number, 5);
    row.eachCell((c) => (c.border = thin));
  }

  if (d.facility.length) {
    ws.addRow([]);
    styleHeader(ws.addRow(['Facility area', 'Condition', 'Remarks']));
    ws.mergeCells(ws.rowCount, 3, ws.rowCount, 5);
    const tone: Record<string, string> = { good: 'FFDCFCE7', average: 'FFFEF3C7', poor: 'FFFEE2E2' };
    for (const f of d.facility) {
      const row = ws.addRow([f.area, f.rating ? FACILITY_RATING_LABEL[f.rating] : '', f.remarks ?? '']);
      ws.mergeCells(row.number, 3, row.number, 5);
      row.eachCell((c) => ((c.border = thin), (c.alignment = { vertical: 'top', wrapText: true })));
      if (f.rating && tone[f.rating]) row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: tone[f.rating] } };
    }
  }

  ws.addRow([]);
  ws.addRow(['Name of Auditor:', v.auditor_name ?? '', '', 'Name of Manager:', `${v.manager_name ?? ''}${v.manager_phone ? ` (${v.manager_phone})` : ''}`]);
  ws.addRow(['Check-in:', fmtDateTime(v.checkin_at)]);
  if (v.extended_on) ws.addRow(['Audit continued on:', fmtDate(v.extended_on)]);
  if (v.general_remarks) ws.addRow(['General remarks (auditor):', v.general_remarks]);
  if (v.office_remarks) {
    const r = ws.addRow(["Reviewer's remarks:", v.office_remarks]);
    ws.mergeCells(r.number, 2, r.number, 5);
    r.getCell(1).font = { bold: true };
    r.getCell(2).alignment = { wrapText: true, vertical: 'top' };
  }
  return ws;
}

export async function centreWorkbook(d: VisitDetail, s: Settings): Promise<Blob> {
  const wb = new ExcelJS.Workbook();
  wb.creator = s.firm_name;
  addCentreSheet(wb, d, s, await loadLogos());
  return new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

// ------------------------------------------------------------------ PDF of photos

async function loadImg(path: string): Promise<Img | null> {
  try {
    const blob = await fetchBlob(path);
    const bmp = await createImageBitmap(blob);
    const img: Img = { bytes: new Uint8Array(await blob.arrayBuffer()), w: bmp.width, h: bmp.height, type: blob.type.includes('png') ? 'PNG' : 'JPEG' };
    bmp.close();
    return img;
  } catch {
    return null;
  }
}

/** Load all photos of a visit once; reused for the PDF and the photo folder in the zip. */
async function loadPhotos(d: VisitDetail, onProgress?: (msg: string) => void) {
  const map = new Map<number, Img>();
  let done = 0;
  const queue = [...d.photos];
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      const img = await loadImg(`/photos/${p.id}`);
      if (img) map.set(p.id, img);
      onProgress?.(`${d.visit.centre_name}: photos ${++done}/${d.photos.length}`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return map;
}

function photoPdf(
  d: VisitDetail,
  s: Settings,
  imgs: Map<number, Img>,
  sigs: { auditor: Img | null; manager: Img | null; selfie: Img | null },
  logos?: Logos,
): Blob {
  const v = d.visit;
  const pdf = new jsPDF({ unit: 'mm', format: 'a4' });
  const W = 210;
  const M = 12;
  const sum = summarise(d);

  // Cover page: client logo top left, audit firm logo top right
  if (logos?.client) {
    const h = 20;
    pdf.addImage(logos.client.bytes, 'PNG', M, 8, (logos.client.w / logos.client.h) * h, h);
  }
  if (logos?.firm) {
    const w = 55;
    pdf.addImage(logos.firm.bytes, 'PNG', W - M - w, 13, w, (logos.firm.h / logos.firm.w) * w);
  }
  pdf.setDrawColor(220).line(M, 30, W - M, 30);
  const T = 19; // everything below the logo band moves down by this much
  pdf.setFont('helvetica', 'bold').setFontSize(15).text('Stock Verification – Photo Report', M, 20 + T);

  // Right column: storefront photo as proof of the visit (the auditor selfie is internal and not included)
  const sideW = 44;
  const storefront = d.photos.find((p) => p.kind === 'storefront');
  const sideImgs: [Img | null | undefined, string][] = [
    [storefront ? imgs.get(storefront.id) : null, 'Storefront'],
  ];
  let sideY = 26 + T;
  for (const [img, label] of sideImgs) {
    if (!img) continue;
    const r = Math.min(sideW / img.w, 42 / img.h);
    pdf.addImage(img.bytes, img.type, W - M - img.w * r, sideY, img.w * r, img.h * r);
    pdf.setFontSize(7).setTextColor(100).text(label, W - M - img.w * r, sideY + img.h * r + 3.5);
    pdf.setTextColor(0);
    sideY += img.h * r + 8;
  }

  const head = { fillColor: [55, 65, 81] as [number, number, number], textColor: 255, fontStyle: 'bold' as const, fontSize: 8.5 };
  const base = { theme: 'grid' as const, styles: { fontSize: 8.5, cellPadding: 1.6, lineColor: [203, 213, 225] as [number, number, number], lineWidth: 0.2, textColor: 20 }, headStyles: head, margin: { left: M, right: M } };
  const after = () => (pdf as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;
  const section = (title: string, y: number) => {
    if (y > 262) {
      pdf.addPage();
      y = 16;
    }
    pdf.setFont('helvetica', 'bold').setFontSize(10.5).text(title, M, y);
    return y + 2;
  };

  // Visit details (left of the photos)
  autoTable(pdf, {
    ...base,
    startY: 26 + T,
    ...(v.outcome === 'not_done'
      ? { head: [[{ content: `AUDIT NOT CARRIED OUT – ${v.outcome_reason ?? ''}`, colSpan: 2, styles: { fillColor: [185, 28, 28] as [number, number, number], textColor: 255 } }]] }
      : {}),
    margin: { left: M, right: M + sideW + 6 },
    body: [
      ['Firm', s.client_name],
      ['Location', `${v.centre_name}, ${v.state}`],
      ['Audit date', fmtDate(v.audit_date)],
      ['Verified by', s.firm_name],
      ['Auditor', v.auditor_name ?? ''],
      ['Outlet manager', `${v.manager_name ?? ''}${v.manager_phone ? ` · ${v.manager_phone}` : ''}`],
      ...(v.count_done_at ? [['First count', `${fmtDateTime(v.count_done_at)}${v.pending_at_count != null ? ` · ${v.pending_at_count} not shown at that point` : ''}`]] : []),
      ...(v.missing_explanation ? [["Manager's explanation (not shown)", v.missing_explanation]] : []),
      ['Check-in', fmtDateTime(v.checkin_at)],
      ...(v.extended_on ? [['Audit continued on', fmtDate(v.extended_on)]] : []),
      ...(v.general_remarks ? [['General remarks (auditor)', v.general_remarks]] : []),
      ...(v.office_remarks ? [["Reviewer's remarks", v.office_remarks]] : []),
    ],
    columnStyles: { 0: { fontStyle: 'bold', cellWidth: 32, fillColor: [241, 245, 249] } },
  });
  const facilityPoor = d.facility.filter((f) => f.rating === 'poor').length;
  let y = section('Summary', Math.max(after(), sideY - 4) + 8);
  autoTable(pdf, {
    ...base,
    startY: y,
    head: [['In inventory', 'Verified', 'Chassis mismatch', 'Short (not found)', 'Extra', 'Accessory lines', 'Facility areas rated Poor']],
    body: [[sum.inventory, sum.verified, sum.mismatch.length, sum.short.length, sum.extra.length, d.accessories.length, d.facility.length ? facilityPoor : '–']],
    styles: { ...base.styles, halign: 'center', fontSize: 10, fontStyle: 'bold' },
    didParseCell: (h) => {
      if (h.section !== 'body') return;
      const val = Number(h.cell.raw);
      const warn = [2, 3, 6].includes(h.column.index) && val > 0;
      const info = h.column.index === 4 && val > 0;
      if (warn) h.cell.styles.textColor = [185, 28, 28];
      if (info) h.cell.styles.textColor = [29, 78, 216];
    },
  });
  const listTable = (title: string, columns: string[], rows: (string | number | null)[][]) => {
    if (!rows.length) return;
    y = section(title, after() + 8);
    autoTable(pdf, { ...base, startY: y, head: [columns], body: rows.map((r) => r.map((c) => (c ?? '') as string)) });
  };
  listTable('Short tractors – in inventory, not physically present', ['Registration No', 'Chassis No', 'Engine No', 'Remarks'], sum.short.map((t) => [t.reg_no, t.chassis_no, t.engine_no, t.remarks]));
  listTable('Extra tractors – physically present, not in inventory', ['Registration No', 'Chassis No', 'Engine No', 'Remarks'], sum.extra.map((t) => [t.reg_no, t.chassis_no, t.seen_engine ?? '', autoRemarks(d, t)]));
  listTable(
    'Other places tractors were shown at',
    ['Place', 'Type', 'Address', 'Distance', 'Checked in', 'Tractors'],
    d.locations.map((l) => [l.name, l.kind, l.address, l.distance_m != null ? fmtDistance(l.distance_m) : '', fmtDateTime(l.arrived_at), d.tractors.filter((t) => t.location_id === l.id).length]),
  );
  listTable(
    'Meter readings',
    ['Registration No', 'Chassis No', 'This audit', 'Previous (date)', 'Difference', 'Flag'],
    d.tractors.filter((t) => t.meter_reading != null).map((t) => [t.verified_reg ?? t.reg_no, t.verified_chassis ?? t.chassis_no, meterText(t), prevText(t), t.meter_diff ?? '', t.meter_flag ? METER_FLAG_LABEL[t.meter_flag] : '']),
  );
  listTable('Chassis number mismatches', ['Registration No', 'Chassis No (records)', 'Chassis No (found)', 'Remarks'], sum.mismatch.map((t) => [t.reg_no, t.chassis_no, t.verified_chassis, t.remarks]));
  if (d.facility.length) {
    y = section('Facility condition', after() + 8);
    autoTable(pdf, {
      ...base,
      startY: y,
      head: [['Area', 'Condition', 'Remarks', 'Photos']],
      body: d.facility.map((f) => [f.area, f.rating ? FACILITY_RATING_LABEL[f.rating] : '–', f.remarks ?? '', d.photos.filter((p) => p.facility_id === f.id).length]),
      columnStyles: { 1: { cellWidth: 26, fontStyle: 'bold' }, 3: { cellWidth: 16, halign: 'center' } },
      didParseCell: (h) => {
        if (h.section !== 'body' || h.column.index !== 1) return;
        const tone: Record<string, [number, number, number]> = { Good: [220, 252, 231], Average: [254, 243, 199], Poor: [254, 226, 226] };
        if (tone[String(h.cell.raw)]) h.cell.styles.fillColor = tone[String(h.cell.raw)];
      },
    });
  }
  listTable('Accessories', ['Item', 'Qty', 'Remarks'], d.accessories.map((a) => [a.name, a.qty, a.remarks || 'NA']));

  // Photo pages: two photos per page, each captioned with the registration number
  const entries: { caption: string; sub: string; img: Img }[] = [];
  for (const p of d.photos.filter((x) => x.kind === 'storefront')) {
    const img = imgs.get(p.id);
    if (img) entries.push({ caption: `Storefront – ${v.centre_name}`, sub: `Taken: ${fmtDateTime(p.taken_at)}`, img });
  }
  for (const t of d.tractors) {
    const order = { chassis: 0, tractor: 1, other: 2 } as Record<string, number>;
    const ps = d.photos.filter((p) => p.tractor_id === t.id).sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3));
    for (const p of ps) {
      const img = imgs.get(p.id);
      if (img)
        entries.push({
          caption: `${tractorName(t)} – ${p.kind === 'chassis' ? 'Chassis number' : p.kind === 'tractor' ? 'Tractor' : `Meter (${meterText(t)})`}`,
          sub: `Chassis: ${t.verified_chassis || t.chassis_no || '—'}   Status: ${TRACTOR_STATUS_LABEL[t.status]}   Taken: ${fmtDateTime(p.taken_at)}`,
          img,
        });
    }
  }
  d.photos.filter(isDocumentPhoto).forEach((p, i) => {
    const img = imgs.get(p.id);
    if (img) entries.push({ caption: `Supporting document ${i + 1}`, sub: `Shown by the outlet manager · Taken: ${fmtDateTime(p.taken_at)}`, img });
  });
  for (const l of d.locations)
    for (const p of d.photos.filter((x) => x.location_id === l.id)) {
      const img = imgs.get(p.id);
      if (img) entries.push({ caption: `Other place – ${l.name}`, sub: `${l.kind ?? ''}  ${l.address ?? ''}  Checked in: ${fmtDateTime(l.arrived_at)}`, img });
    }
  for (const a of d.accessories)
    for (const p of d.photos.filter((x) => x.accessory_id === a.id)) {
      const img = imgs.get(p.id);
      if (img) entries.push({ caption: `Accessory – ${a.name} (Qty ${a.qty})`, sub: a.remarks ?? '', img });
    }
  for (const f of d.facility)
    for (const p of d.photos.filter((x) => x.facility_id === f.id)) {
      const img = imgs.get(p.id);
      if (img) entries.push({ caption: `Facility – ${f.area}${f.rating ? ` (${FACILITY_RATING_LABEL[f.rating]})` : ''}`, sub: f.remarks ?? '', img });
    }

  const slotH = 130;
  entries.forEach((e, i) => {
    if (i % 2 === 0) pdf.addPage();
    const top = 12 + (i % 2) * (slotH + 8);
    pdf.setFont('helvetica', 'bold').setFontSize(11).text(e.caption, M, top + 4);
    pdf.setFont('helvetica', 'normal').setFontSize(8).text(e.sub, M, top + 9, { maxWidth: W - 2 * M });
    const maxW = W - 2 * M;
    const maxH = slotH - 14;
    const r = Math.min(maxW / e.img.w, maxH / e.img.h);
    const iw = e.img.w * r;
    const ih = e.img.h * r;
    pdf.addImage(e.img.bytes, e.img.type, M + (maxW - iw) / 2, top + 12, iw, ih);
  });

  // Signatures
  pdf.addPage();
  pdf.setFont('helvetica', 'bold').setFontSize(12).text('Signatures', M, 20);
  const sig = (img: Img | null, label: string, name: string, x: number) => {
    if (img) {
      const r = Math.min(80 / img.w, 40 / img.h);
      pdf.addImage(img.bytes, img.type, x, 28, img.w * r, img.h * r);
    }
    pdf.setFont('helvetica', 'normal').setFontSize(10).text(`${label}: ${name}`, x, 75);
  };
  sig(sigs.auditor, 'Auditor', v.auditor_name ?? '', M);
  sig(sigs.manager, 'Outlet manager', v.manager_name ?? '', 110);

  const pages = pdf.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    pdf.setPage(i);
    pdf.setFontSize(8).setTextColor(120).text(`${v.centre_name} · ${fmtDate(v.audit_date)} · ${s.firm_name} · Page ${i}/${pages}`, M, 290);
    pdf.setTextColor(0);
  }
  return pdf.output('blob');
}

// ------------------------------------------------------------------ zips

async function addCentreToZip(folder: JSZip, d: VisitDetail, s: Settings, onProgress?: (m: string) => void) {
  const imgs = await loadPhotos(d, onProgress);
  const sigs = {
    auditor: d.visit.has_auditor_signature ? await loadImg(`/visits/${d.visit.id}/signature/auditor`) : null,
    manager: d.visit.has_manager_signature ? await loadImg(`/visits/${d.visit.id}/signature/manager`) : null,
    selfie: null, // the auditor's check-in selfie stays internal (admin review only), never in client reports
  };
  const name = baseName(d);
  folder.file(`Stock_Verification_${name}.xlsx`, await centreWorkbook(d, s));
  folder.file(`Photos_${name}.pdf`, photoPdf(d, s, imgs, sigs, await loadLogos()));
  // Individual photos, each named by the tractor's registration number
  const used = new Set<string>();
  const unique = (n: string) => {
    let f = n;
    for (let i = 2; used.has(f); i++) f = n.replace(/(\.\w+)$/, `_${i}$1`);
    used.add(f);
    return f;
  };
  const ext = (p: Photo) => (imgs.get(p.id)?.type === 'PNG' ? 'png' : 'jpg');
  for (const t of d.tractors)
    for (const p of d.photos.filter((x) => x.tractor_id === t.id)) {
      const img = imgs.get(p.id);
      if (img) folder.file(`photos/${unique(`${safeName(tractorName(t))}${p.kind === 'tractor' ? '_tractor' : p.kind === 'other' ? '_meter' : ''}.${ext(p)}`)}`, img.bytes);
    }
  for (const p of d.photos.filter((x) => x.kind === 'storefront')) {
    const img = imgs.get(p.id);
    if (img) folder.file(`photos/${unique(`Storefront.${ext(p)}`)}`, img.bytes);
  }
  for (const p of d.photos.filter(isDocumentPhoto)) {
    const img = imgs.get(p.id);
    if (img) folder.file(`photos/documents/${unique(`Document.${ext(p)}`)}`, img.bytes);
  }
  for (const f of d.facility)
    for (const p of d.photos.filter((x) => x.facility_id === f.id)) {
      const img = imgs.get(p.id);
      if (img) folder.file(`photos/facility/${unique(`${safeName(f.area)}.${ext(p)}`)}`, img.bytes);
    }
  for (const a of d.accessories)
    for (const p of d.photos.filter((x) => x.accessory_id === a.id)) {
      const img = imgs.get(p.id);
      if (img) folder.file(`photos/accessories/${unique(`${safeName(a.name)}.${ext(p)}`)}`, img.bytes);
    }
}

export async function loadDetail(id: number) {
  return api.get<VisitDetail>(`/visits/${id}`);
}

/** Excel + photo PDF + photos for one centre. */
export async function downloadCentreReport(id: number, onProgress?: (m: string) => void) {
  const [d, s] = await Promise.all([loadDetail(id), api.get<Settings>('/settings')]);
  const zip = new JSZip();
  await addCentreToZip(zip, d, s, onProgress);
  onProgress?.('Creating zip…');
  saveBlob(await zip.generateAsync({ type: 'blob' }), `Stock_Verification_${baseName(d)}.zip`);
}

/** Just the report PDF (summary tables, photos, signatures) for one centre. */
export async function downloadCentrePdf(id: number, onProgress?: (m: string) => void) {
  const [d, s] = await Promise.all([loadDetail(id), api.get<Settings>('/settings')]);
  const imgs = await loadPhotos(d, onProgress);
  const sigs = {
    auditor: d.visit.has_auditor_signature ? await loadImg(`/visits/${d.visit.id}/signature/auditor`) : null,
    manager: d.visit.has_manager_signature ? await loadImg(`/visits/${d.visit.id}/signature/manager`) : null,
    selfie: null, // never in client reports
  };
  onProgress?.('Creating PDF…');
  saveBlob(photoPdf(d, s, imgs, sigs, await loadLogos()), `Stock_Verification_${baseName(d)}.pdf`);
}

export async function downloadCentreExcel(id: number) {
  const [d, s] = await Promise.all([loadDetail(id), api.get<Settings>('/settings')]);
  saveBlob(await centreWorkbook(d, s), `Stock_Verification_${baseName(d)}.xlsx`);
}

/** Weekly deliverable: one consolidated Excel for all centres plus each centre's folder. */
export async function downloadConsolidated(ids: number[], label: string, onProgress?: (m: string) => void) {
  const s = await api.get<Settings>('/settings');
  const details: VisitDetail[] = [];
  for (const [i, id] of ids.entries()) {
    onProgress?.(`Loading audit ${i + 1}/${ids.length}…`);
    details.push(await loadDetail(id));
  }
  details.sort((a, b) => a.visit.audit_date.localeCompare(b.visit.audit_date) || a.visit.centre_name.localeCompare(b.visit.centre_name));

  const wb = new ExcelJS.Workbook();
  wb.creator = s.firm_name;
  const summary = wb.addWorksheet('Summary');
  summary.columns = [12, 18, 14, 18, 12, 12, 12, 12, 12, 20, 16, 30].map((width) => ({ width }));
  const logos = await loadLogos();
  summary.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  addLogoRows(wb, summary, logos, 7.2);
  summary.addRow([`Consolidated stock verification – ${label}`]).font = { bold: true, size: 13 };
  summary.addRow([`${s.client_name} · Verified by ${s.firm_name}`]);
  summary.addRow([]);
  styleHeader(summary.addRow(['Date', 'Centre', 'State', 'Auditor', 'Inventory', 'Verified', 'Mismatch', 'Short', 'Extra', 'Manager', 'Facility: areas rated Poor', 'Outcome']));
  const all = wb.addWorksheet('Full inventory');
  all.columns = [12, 16, 16, 22, 22, 22, 26, 30, 16, 16, 18, 12].map((width) => ({ width }));
  styleHeader(
    all.addRow(['Date', 'Centre', 'Registration No (inventory)', 'Chassis No (inventory)', 'RC No (verified)', 'Chassis No (verified)', 'Status', 'Remarks', 'Where shown', 'Meter reading', 'Previous reading (date)', 'Difference']),
  );

  const sheetNames = new Set<string>();
  for (const d of details) {
    const sum = summarise(d);
    summary
      .addRow([
        fmtDate(d.visit.audit_date),
        d.visit.centre_name,
        d.visit.state,
        d.visit.auditor_name,
        sum.inventory,
        sum.verified,
        sum.mismatch.length,
        sum.short.length,
        sum.extra.length,
        d.visit.manager_name,
        d.facility.length ? d.facility.filter((f) => f.rating === 'poor').length : '',
        d.visit.outcome === 'not_done' ? `Not carried out – ${d.visit.outcome_reason ?? ''}` : 'Audited',
      ])
      .eachCell((c) => (c.border = thin));
    for (const t of d.tractors) {
      const row = all.addRow([
        fmtDate(d.visit.audit_date),
        d.visit.centre_name,
        t.source === 'extra' ? '' : t.reg_no,
        t.source === 'extra' ? '' : t.chassis_no,
        t.verified_reg,
        t.verified_chassis,
        d.visit.outcome === 'not_done' && t.status === 'pending' ? 'Not audited' : TRACTOR_STATUS_LABEL[t.status],
        autoRemarks(d, t),
        placeOf(d, t),
        meterText(t),
        prevText(t),
        t.meter_diff ?? '',
      ]);
      row.eachCell({ includeEmpty: true }, (c) => (c.border = thin));
      if (t.meter_flag) row.getCell(12).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      const fill = STATUS_FILL[t.status];
      if (fill) row.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    }
    let sn = d.visit.centre_name.slice(0, 24);
    if (sheetNames.has(sn)) sn = `${sn.slice(0, 18)} ${d.visit.audit_date.slice(5)}`;
    sheetNames.add(sn);
    addCentreSheet(wb, d, s, logos, sn);
  }
  const zip = new JSZip();
  zip.file(`Consolidated_Stock_Verification_${safeName(label)}.xlsx`, await wb.xlsx.writeBuffer());
  for (const d of details) await addCentreToZip(zip.folder(baseName(d))!, d, s, onProgress);
  onProgress?.('Creating zip…');
  saveBlob(await zip.generateAsync({ type: 'blob' }), `Stock_Verification_${safeName(label)}.zip`);
}
