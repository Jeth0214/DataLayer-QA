// npm run build:icons → every icon the tool shows, rendered from the logo in brand/.
//
// brand/logo.svg        full logo (40 px and up): web/favicon.png (also the .exe icon, see build-exe.mjs),
//                       extension icons 48/128, and the header logo inside the welcome-screen illustrations.
// brand/logo-small.svg  simplified logo for 32 px and below: browser tab, extension icons 16/32.
// brand/daam.png        the Daam company mark: the illustrations' corner badge and the "by Daam" credit in the footer.
// Safe to run again: every output is rewritten from brand/, and the illustrations are only patched where needed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = fileURLToPath(new URL('..', import.meta.url));
const at = (...p) => path.join(root, ...p);
const LOGO = at('brand', 'logo.svg');
const SMALL = at('brand', 'logo-small.svg');
const DAAM = at('brand', 'daam.png');

// The small sizes come from logo-small.svg, whose edges sit on the 16/32 px grid, so a plain resize stays crisp.
async function render(src, size) {
  return sharp(src).resize(size, size).png({ compressionLevel: 9 }).toBuffer();
}
async function write(src, size, ...out) {
  fs.writeFileSync(at(...out), await render(src, size));
  console.log(`${out.join('/')}  ${size}px  from ${path.relative(root, src).replaceAll('\\', '/')}`);
}

await write(LOGO, 512, 'web', 'favicon.png');
await write(SMALL, 32, 'web', 'favicon-32.png');
await write(DAAM, 128, 'web', 'daam.png');
await write(LOGO, 128, 'extension', 'icon.png');
await write(LOGO, 48, 'extension', 'icon-48.png');
await write(SMALL, 32, 'extension', 'icon-32.png');
await write(SMALL, 16, 'extension', 'icon-16.png');

// ---------- welcome-screen illustrations ----------
// Each draws the tool's window with two logos: the tool logo in its header (clip #logoSm) and the Daam mark as the
// corner badge (clip #logoLg). Swap in the current images, and remove any "by Daam" credit left in the header.
const logoUri = `data:image/png;base64,${(await render(LOGO, 512)).toString('base64')}`;
const daamUri = `data:image/png;base64,${(await render(DAAM, 256)).toString('base64')}`;
for (const file of ['datalayer-qa-illustration.svg', 'datalayer-qa-illustration-light.svg']) {
  const p = at('illustrations', file);
  let svg = fs.readFileSync(p, 'utf8');
  let swapped = 0;
  svg = svg.replace(/<image\b[^>]*clip-path="url\(#logo(Sm|Lg)\)"[^>]*>/g, (tag, which) => {
    swapped++;
    return tag.replace(/href="data:image\/png;base64,[^"]*"/, `href="${which === 'Lg' ? daamUri : logoUri}"`);
  });
  if (swapped !== 2) throw new Error(`${file}: expected 2 logo images, found ${swapped}.`);
  svg = svg.replace('<!-- DataLayer QA logo badge on window corner -->', '<!-- Daam logo badge on window corner -->');
  // No "by Daam" in the drawn header, matching the app header (the credit lives in the app's footer).
  svg = svg.replace(/<clipPath id="daamSm">.*?<\/clipPath>\n\s*/, '').replace(/\n\s*<g id="by-daam">.*?<\/g>/, '');
  fs.writeFileSync(p, svg);
  console.log(`illustrations/${file}  logo swapped, no "by Daam" in header`);
}
