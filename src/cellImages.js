import JSZip from 'jszip';

/**
 * Reads pictures placed IN a cell (Excel "Place in Cell"), as opposed to pictures floating over the grid.
 * exceljs only knows floating pictures and sees such a cell as #VALUE!, so the report re-places these over
 * their cell instead. In the file, the cell is an error cell (#VALUE!) whose `vm` attribute points through
 * xl/metadata.xml to a rich value (xl/richData/*) that names the image.
 */

const REL_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
const REL = {
  metadata: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata',
  rv: 'http://schemas.microsoft.com/office/2017/06/relationships/rdRichValue',
  rvs: 'http://schemas.microsoft.com/office/2017/06/relationships/rdRichValueStructure',
  rvt: 'http://schemas.microsoft.com/office/2017/06/relationships/rdRichValueTypes',
  rel: 'http://schemas.microsoft.com/office/2022/10/relationships/richValueRel',
};

const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const tags = (xml, name) => xml.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*?(?:/>|>[\\s\\S]*?</(?:\\w+:)?${name}>)`, 'g')) ?? [];
const dirOf = (p) => p.slice(0, p.lastIndexOf('/') + 1);
const relsOf = (p) => `${dirOf(p)}_rels/${p.slice(p.lastIndexOf('/') + 1)}.rels`;

/** Resolves a relationship target against the part that owns it ("../media/x.png" from xl/richData/). */
function resolve(from, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = (dirOf(from) + target).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.') out.push(p);
  }
  return out.join('/');
}

async function readRels(zip, part) {
  const xml = await zip.file(relsOf(part))?.async('string');
  return (xml ? tags(xml, 'Relationship') : []).map((t) => ({ id: attr(t, 'Id'), type: attr(t, 'Type'), target: resolve(part, attr(t, 'Target')) }));
}

/** Path of the worksheet part for a sheet name. */
async function sheetPart(zip, sheetName) {
  const wb = await zip.file('xl/workbook.xml').async('string');
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  const sheet = tags(wb, 'sheet').find((t) => attr(t, 'name') === esc(sheetName) || attr(t, 'name') === sheetName);
  if (!sheet) return null;
  const rid = attr(sheet, 'r:id');
  return (await readRels(zip, 'xl/workbook.xml')).find((r) => r.id === rid)?.target ?? null;
}

/**
 * Reads the in-cell pictures of one sheet.
 * Returns Map("F4" -> { buffer, extension }). Anything it cannot follow is skipped, never thrown.
 */
export async function readCellImages(xlsx, sheetName) {
  const found = new Map();
  try {
    const zip = await JSZip.loadAsync(xlsx);
    const sheet = await sheetPart(zip, sheetName);
    const sheetXml = sheet && await zip.file(sheet)?.async('string');
    if (!sheetXml) return found;
    const cells = [...sheetXml.matchAll(/<c\b[^>]*\svm="(\d+)"[^>]*>/g)].map((m) => ({ ref: attr(m[0], 'r'), vm: Number(m[1]) }));
    if (!cells.length) return found;

    const wbRels = await readRels(zip, 'xl/workbook.xml');
    const part = (type) => wbRels.find((r) => r.type === type || r.type?.endsWith(type.slice(type.lastIndexOf('/'))))?.target;
    const load = async (type) => { const p = part(type); return p ? { p, xml: await zip.file(p)?.async('string') } : null; };
    const [meta, rv, rvs, rel] = await Promise.all([load(REL.metadata), load(REL.rv), load(REL.rvs), load(REL.rel)]);
    if (!meta?.xml || !rv?.xml || !rvs?.xml || !rel?.xml) return found;

    // vm (1-based) -> valueMetadata block -> rc v (0-based) -> futureMetadata XLRICHVALUE block -> rvb i.
    const types = tags(meta.xml, 'metadataType').map((t) => attr(t, 'name'));
    const future = tags(meta.xml, 'futureMetadata').find((t) => attr(t, 'name') === 'XLRICHVALUE');
    const rvbOf = future ? tags(future, 'bk').map((b) => Number(attr(/<(?:\w+:)?rvb\b[^>]*>/.exec(b)?.[0] ?? '', 'i'))) : [];
    const valueMeta = tags(tags(meta.xml, 'valueMetadata')[0] ?? '', 'bk').map((b) => /<(?:\w+:)?rc\b[^>]*>/.exec(b)?.[0] ?? '');
    const structures = tags(rvs.xml, 's').map((s) => tags(s, 'k').map((k) => attr(k, 'n')));
    const values = tags(rv.xml, 'rv').map((r) => ({ s: Number(attr(r, 's')), v: tags(r, 'v').map((v) => v.replace(/<[^>]+>/g, '')) }));
    const relIds = tags(rel.xml, 'rel').map((t) => attr(t, 'r:id'));
    const relTargets = await readRels(zip, rel.p);

    for (const { ref, vm } of cells) {
      const rc = valueMeta[vm - 1];
      if (!rc || types[Number(attr(rc, 't')) - 1] !== 'XLRICHVALUE') continue;
      const value = values[rvbOf[Number(attr(rc, 'v'))]];
      const keyAt = structures[value?.s]?.indexOf('_rvRel:LocalImageIdentifier');
      if (keyAt == null || keyAt < 0) continue;
      const target = relTargets.find((r) => r.id === relIds[Number(value.v[keyAt])] && r.type === REL_IMAGE)?.target;
      const file = target && zip.file(target);
      if (!file) continue;
      const ext = target.split('.').pop().toLowerCase();
      found.set(ref, { buffer: await file.async('nodebuffer'), extension: ext === 'jpg' ? 'jpeg' : ext });
    }
  } catch { /* not readable: no pictures */ }
  return found;
}

