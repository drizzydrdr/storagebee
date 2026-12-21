// ══════════════════════════════════════════════════════════════
// storagebeebee — import.js
// Imports an inventory spreadsheet (.xlsx, with a picture per row) into the
// active storage. It goes through the same functions as adding an item by
// hand (uploadItemImage / dbAdd / addLog), so the same access rules apply.
// Load AFTER data.js. Needs JSZip (see index.html).
//
// Expected sheet "Inventory" with these headers in row 1:
//   الاسم بالعربية (or Item name) · Qty · Category · Item picture · Confidence
// ══════════════════════════════════════════════════════════════

var IMPORT_REVIEW_SUFFIX = ' (يحتاج مراجعة)';

var IMPORT_CATEGORY_AR = {
  'Audio': 'صوتيات',
  'Navigation & Electronics': 'ملاحة وإلكترونيات',
  'Lighting': 'إضاءة',
  'Gauges & Instruments': 'عدادات وأجهزة قياس',
  'Electrical': 'كهرباء',
  'Steering & Propulsion': 'توجيه ودفع',
  'Deck Hardware': 'تجهيزات سطح القارب',
  'Ropes & Lines': 'حبال',
  'Tools': 'عدة وأدوات',
  'Plumbing & Toilet': 'سباكة ومراحيض',
  'Misc / Unidentified': 'متنوع / غير محدد'
};

// ─── Reading the .xlsx (a zip of XML files) ────────────────────
function xmlTags(node, name) {
  return Array.from(node.getElementsByTagNameNS('*', name));
}

// Resolve a relationship target against the folder of the file that names it.
function zipPath(fromFile, target) {
  const parts = target.startsWith('/') ? [] : fromFile.split('/').slice(0, -1);
  target.split('/').forEach(p => {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  });
  return parts.join('/');
}

async function zipXml(zip, path) {
  const entry = zip.file(path);
  if (!entry) return null;
  return new DOMParser().parseFromString(await entry.async('string'), 'application/xml');
}

// { relationshipId: { path, type } } for one file inside the zip
async function zipRels(zip, file) {
  const slash = file.lastIndexOf('/');
  const doc = await zipXml(zip, file.slice(0, slash) + '/_rels/' + file.slice(slash + 1) + '.rels');
  const rels = {};
  if (doc) xmlTags(doc, 'Relationship').forEach(r => {
    rels[r.getAttribute('Id')] = { path: zipPath(file, r.getAttribute('Target')), type: r.getAttribute('Type') };
  });
  return rels;
}

function columnIndex(cellRef) {
  return cellRef.replace(/\d+/g, '').split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}

async function readInventoryWorkbook(file) {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());

  const workbook = await zipXml(zip, 'xl/workbook.xml');
  if (!workbook) throw new Error('الملف ليس ملف Excel (xlsx).');
  const sheetTag = xmlTags(workbook, 'sheet').find(s => s.getAttribute('name') === 'Inventory');
  if (!sheetTag) throw new Error('لا توجد صفحة باسم Inventory في الملف.');
  const wbRels = await zipRels(zip, 'xl/workbook.xml');
  const sheetRelId = sheetTag.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
  const sheetPath = wbRels[sheetRelId].path;

  const sharedDoc = await zipXml(zip, 'xl/sharedStrings.xml');
  const shared = sharedDoc ? xmlTags(sharedDoc, 'si').map(si => xmlTags(si, 't').map(t => t.textContent).join('')) : [];

  // cell values: rows[rowIndex][colIndex]
  const sheet = await zipXml(zip, sheetPath);
  const rows = {};
  xmlTags(sheet, 'c').forEach(c => {
    const ref = c.getAttribute('r');
    const type = c.getAttribute('t');
    let value;
    if (type === 'inlineStr') value = xmlTags(c, 't').map(t => t.textContent).join('');
    else {
      const v = xmlTags(c, 'v')[0];
      if (!v) return;
      value = type === 's' ? shared[Number(v.textContent)] : v.textContent;
    }
    const r = Number(ref.replace(/\D+/g, '')) - 1;
    (rows[r] = rows[r] || {})[columnIndex(ref)] = value;
  });

  const header = rows[0] || {};
  const col = title => {
    const hit = Object.keys(header).find(k => header[k].split('\n')[0].trim() === title);
    return hit === undefined ? -1 : Number(hit);
  };
  const cName = col('الاسم بالعربية') >= 0 ? col('الاسم بالعربية') : col('Item name');
  const cQty = col('Qty');
  const cCat = col('Category');
  const cPic = col('Item picture');
  const cConf = col('Confidence');
  if (cName < 0 || cQty < 0) throw new Error('لم أجد عمود الاسم أو عمود الكمية (Qty).');

  // pictures: which image sits in which row of the "Item picture" column
  const pictures = {};
  const sheetRels = await zipRels(zip, sheetPath);
  for (const rel of Object.values(sheetRels).filter(r => r.type.endsWith('/drawing'))) {
    const drawing = await zipXml(zip, rel.path);
    const imageRels = await zipRels(zip, rel.path);
    xmlTags(drawing, 'oneCellAnchor').concat(xmlTags(drawing, 'twoCellAnchor')).forEach(anchor => {
      const from = xmlTags(anchor, 'from')[0];
      const blip = xmlTags(anchor, 'blip')[0];
      if (!from || !blip) return;
      if (Number(xmlTags(from, 'col')[0].textContent) !== cPic) return;
      const embed = blip.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed');
      if (imageRels[embed]) pictures[Number(xmlTags(from, 'row')[0].textContent)] = imageRels[embed].path;
    });
  }

  const items = [];
  Object.keys(rows).map(Number).filter(r => r > 0).sort((a, b) => a - b).forEach(r => {
    const name = String(rows[r][cName] || '').trim();
    if (!name) return;
    const category = String((cCat >= 0 && rows[r][cCat]) || '').trim();
    items.push({
      row: r + 1,
      name,
      quantity: Number(rows[r][cQty] === undefined ? NaN : rows[r][cQty]),
      category: IMPORT_CATEGORY_AR[category] || category,
      needsReview: cConf >= 0 && rows[r][cConf] === 'Low',
      picturePath: pictures[r] || null
    });
  });
  return { zip, items };
}

// ─── Deciding what to add ──────────────────────────────────────
// Rows with quantity 0 (duplicates) are left out. Names already in the storage
// are left out too, one for one, so running the import again after an
// interruption only adds what is still missing.
function planImport(items, existing) {
  const base = name => name.endsWith(IMPORT_REVIEW_SUFFIX) ? name.slice(0, -IMPORT_REVIEW_SUFFIX.length) : name;
  const already = {};
  existing.forEach(i => { const k = base(i.description); already[k] = (already[k] || 0) + 1; });

  const plan = { toAdd: [], zero: [], badQty: [], present: [] };
  items.forEach(item => {
    if (item.quantity === 0) plan.zero.push(item);
    else if (!Number.isInteger(item.quantity) || item.quantity < 0) plan.badQty.push(item);
    else if (already[item.name] > 0) { already[item.name]--; plan.present.push(item); }
    else plan.toAdd.push(item);
  });
  return plan;
}

// ─── Writing to the storage ────────────────────────────────────
async function runImport(zip, items, { markReview, onProgress, isCancelled }) {
  const result = { added: 0, failed: [], noPicture: 0, cancelled: false };
  let failuresInARow = 0;

  for (let n = 0; n < items.length; n++) {
    if (isCancelled()) { result.cancelled = true; break; }
    const item = items[n];
    onProgress(n + 1, items.length, item.name);
    const description = item.name + (markReview && item.needsReview ? IMPORT_REVIEW_SUFFIX : '');
    try {
      let imageUrl = null;
      if (item.picturePath && zip.file(item.picturePath)) {
        const bytes = await zip.file(item.picturePath).async('uint8array');
        imageUrl = await uploadItemImage(new Blob([bytes], { type: 'image/jpeg' }), null);
      } else {
        result.noPicture++;
      }
      const id = await dbAdd({ description, category: item.category, quantity: item.quantity, imageUrl });
      result.added++;
      failuresInARow = 0;
      try {
        await addLog({
          action: 'add',
          itemDescription: description,
          details: 'استيراد من Excel ، الكمية: ' + item.quantity + (item.category ? ' ، الفئة: ' + item.category : ''),
          quantityAfter: item.quantity,
          itemId: id
        });
      } catch (logErr) {
        console.error('Item added but log entry failed:', item.row, logErr);
      }
    } catch (err) {
      console.error('Import failed at spreadsheet row ' + item.row, err);
      result.failed.push(item);
      // several in a row means the connection or permissions are gone — stop
      if (++failuresInARow >= 3) break;
    }
  }
  return result;
}

// ─── The dialog ────────────────────────────────────────────────
var importState = null; // { zip, plan, running, cancel }

function setImportDialog({ text, showReview = false, confirm = null, cancel = 'إغلاق' }) {
  document.getElementById('importText').textContent = text;
  document.getElementById('importReviewRow').style.display = showReview ? 'flex' : 'none';
  const ok = document.getElementById('importConfirmBtn');
  ok.style.display = confirm ? 'block' : 'none';
  ok.textContent = confirm || '';
  document.getElementById('importCancelBtn').textContent = cancel;
  document.getElementById('importModal').classList.add('open');
}

async function handleImportFile(file) {
  if (!file) return;
  try {
    setImportDialog({ text: 'جارٍ قراءة الملف…', cancel: 'إلغاء' });
    const state = { running: false, cancel: false };
    importState = state;
    const { zip, items } = await readInventoryWorkbook(file);
    const plan = planImport(items, await dbGetAll());
    if (importState !== state || state.cancel) return;
    state.zip = zip;
    state.plan = plan;

    const lines = [
      'المخزن: ' + getActiveStorageName(),
      '',
      'أصناف ستُضاف: ' + plan.toAdd.length,
      'منها بدون صورة: ' + plan.toAdd.filter(i => !i.picturePath).length,
      'منها تحتاج مراجعة: ' + plan.toAdd.filter(i => i.needsReview).length
    ];
    if (plan.zero.length) lines.push('متروكة (كميتها 0): ' + plan.zero.length);
    if (plan.present.length) lines.push('متروكة (موجودة بالفعل): ' + plan.present.length);
    if (plan.badQty.length) lines.push('متروكة (كمية غير صحيحة) — صفوف Excel: ' + plan.badQty.map(i => i.row).join('، '));

    setImportDialog({
      text: lines.join('\n'),
      showReview: plan.toAdd.some(i => i.needsReview),
      confirm: plan.toAdd.length ? 'استيراد ' + plan.toAdd.length + ' صنف' : null,
      cancel: 'إلغاء'
    });
  } catch (err) {
    console.error(err);
    setImportDialog({ text: 'تعذّرت قراءة الملف.\n' + err.message });
  }
}

async function confirmImport() {
  const state = importState;
  if (!state || !state.plan || state.running) return;
  state.running = true;
  const markReview = document.getElementById('importReview').checked;

  const result = await runImport(state.zip, state.plan.toAdd, {
    markReview,
    isCancelled: () => state.cancel,
    onProgress: (n, total, name) => setImportDialog({
      text: 'جارٍ الاستيراد ' + n + ' من ' + total + '\n' + name + '\n\nلا تغلق الصفحة.',
      cancel: 'إيقاف'
    })
  });

  importState = null;
  const lines = ['تمت إضافة ' + result.added + ' صنف.'];
  if (result.cancelled) lines.push('تم الإيقاف. اختر الملف مرة أخرى لإضافة الباقي.');
  if (result.failed.length) lines.push('تعذّرت إضافة صفوف Excel: ' + result.failed.map(i => i.row).join('، ') + '\nاختر الملف مرة أخرى للمحاولة من جديد.');
  setImportDialog({ text: lines.join('\n') });
  await renderItems();
}

function closeImportModal() {
  // while importing, the button only asks the loop to stop; the summary follows
  if (importState && importState.running) { importState.cancel = true; return; }
  if (importState) importState.cancel = true;
  importState = null;
  document.getElementById('importModal').classList.remove('open');
}
