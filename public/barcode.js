// Pure-JS Code 39 SVG barcode generator (scannable by standard USB/camera barcode readers)
(function (global) {
  const CODE39 = {
    '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn',
    '4': 'nnnwwnnnw', '5': 'wnnwwnnnn', '6': 'nnwwwnnnn', '7': 'nnnwnnwnw',
    '8': 'wnnwnnwnn', '9': 'nnwwnnwnn', 'A': 'wnnnnwnnw', 'B': 'nnwnnwnnw',
    'C': 'wnwnnwnnn', 'D': 'nnnnwwnnw', 'E': 'wnnnwwnnn', 'F': 'nnwnwwnnn',
    'G': 'nnnnnwwnw', 'H': 'wnnnnwwnn', 'I': 'nnwnnwwnn', 'J': 'nnnnwwwnn',
    'K': 'wnnnnnnww', 'L': 'nnwnnnnww', 'M': 'wnwnnnnwn', 'N': 'nnnnwnnww',
    'O': 'wnnnwnnwn', 'P': 'nnwnwnnwn', 'Q': 'nnnnnnwww', 'R': 'wnnnnnwwn',
    'S': 'nnwnnnwwn', 'T': 'nnnnwnwwn', 'U': 'wwnnnnnnw', 'V': 'nwwnnnnnw',
    'W': 'wwwnnnnnn', 'X': 'nwnnwnnnw', 'Y': 'wwnnwnnnn', 'Z': 'nwwnwnnnn',
    '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '$': 'nwnwnwnnn',
    '/': 'nwnwnnnwn', '+': 'nwnnnwnwn', '%': 'nnnwnwnwn', '*': 'nwnnwnwnn',
  };

  function generateCode39Svg(text, opts = {}) {
    const clean = String(text || '')
      .toUpperCase()
      .split('')
      .filter((ch) => ch !== '*' && CODE39[ch])
      .join('');

    const full = `*${clean}*`;
    const narrow = opts.narrow || 2;
    const wide = opts.wide || 5;
    const height = opts.height || 54;
    const gap = narrow;
    let x = 8;
    const rects = [];

    for (let c = 0; c < full.length; c++) {
      const pattern = CODE39[full[c]];
      for (let i = 0; i < 9; i++) {
        const w = pattern[i] === 'w' ? wide : narrow;
        if (i % 2 === 0) {
          rects.push(`<rect x="${x}" y="0" width="${w}" height="${height}" fill="#111827" />`);
        }
        x += w;
      }
      x += gap;
    }

    const totalWidth = x + 6;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}" role="img" aria-label="Barcode ${clean}">${rects.join('')}</svg>`;
  }

  global.ShiftPulseBarcode = { generateCode39Svg };
})(window);
