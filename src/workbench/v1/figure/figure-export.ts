function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Store the UTF-8 run conditions in a standard, uncompressed PNG iTXt chunk.
export async function pngWithConditions(png: Blob, conditions: string) {
  const text = new TextEncoder().encode('Figure\0\0\0\0\0' + conditions);
  const chunk = new Uint8Array(text.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, text.length);
  chunk.set([105, 84, 88, 116], 4);
  chunk.set(text, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, chunk.length - 4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  view.setUint32(chunk.length - 4, (crc ^ 0xffffffff) >>> 0);
  return new Blob([png.slice(0, -12), chunk, png.slice(-12)], { type: 'image/png' });
}

export async function exportFigure(svg: SVGSVGElement, name: string, kind: 'PNG' | 'SVG' | 'CSV', csv: () => string) {
  if (kind === 'CSV') {
    download(new Blob([csv()], { type: 'text/csv;charset=utf-8' }), name + '.csv');
    return;
  }
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.removeAttribute('class');
  const { width, height } = svg.viewBox.baseVal;
  copy.setAttribute('width', String(width));
  copy.setAttribute('height', String(height));
  const source = new Blob([new XMLSerializer().serializeToString(copy)], { type: 'image/svg+xml;charset=utf-8' });
  if (kind === 'SVG') {
    download(source, name + '.svg');
    return;
  }
  const conditions = copy.querySelector('metadata')!.textContent!;
  const image = new Image(),
    url = URL.createObjectURL(source);
  try {
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width * 2;
    canvas.height = height * 2;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建 PNG 画布。');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 导出失败。'))), 'image/png')
    );
    download(await pngWithConditions(blob, conditions), name + '.png');
  } finally {
    URL.revokeObjectURL(url);
  }
}
