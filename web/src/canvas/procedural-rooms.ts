import type { ThemePack } from "../../../packages/shared/src/index.ts";

/**
 * Clean geometric architectural backdrop renderer used when an MCP / AI-generated
 * custom ThemePack does not supply a raster backdropImage (or while loading).
 */
export function drawProceduralRoom(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  theme: ThemePack,
  timeSec: number,
): void {
  const { palette, zones, proceduralStyle } = theme;

  // Outer frame surround
  ctx.fillStyle = palette.pageBg;
  ctx.fillRect(0, 0, w, h);

  const marginX = w * 0.055;
  const marginTop = h * 0.055;
  const marginBottom = h * 0.055;
  const wallH = h * 0.36;

  // Back wall
  ctx.fillStyle = palette.wallPrimary;
  ctx.fillRect(marginX, marginTop, w - marginX * 2, wallH);

  // Side walls (subtle architectural perspective bevel)
  ctx.fillStyle = palette.wallTrim;
  ctx.beginPath();
  ctx.moveTo(marginX, marginTop);
  ctx.lineTo(marginX + w * 0.035, marginTop + wallH);
  ctx.lineTo(marginX + w * 0.035, h - marginBottom);
  ctx.lineTo(marginX, h - marginBottom);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(w - marginX, marginTop);
  ctx.lineTo(w - marginX - w * 0.035, marginTop + wallH);
  ctx.lineTo(w - marginX - w * 0.035, h - marginBottom);
  ctx.lineTo(w - marginX, h - marginBottom);
  ctx.closePath();
  ctx.fill();

  // Floor area
  const floorTop = marginTop + wallH;
  const floorH = h - marginBottom - floorTop;
  const floorGrad = ctx.createLinearGradient(0, floorTop, 0, h - marginBottom);
  floorGrad.addColorStop(0, palette.floorPrimary);
  floorGrad.addColorStop(1, palette.floorSecondary);
  ctx.fillStyle = floorGrad;
  ctx.fillRect(marginX + w * 0.035, floorTop, w - marginX * 2 - w * 0.07, floorH);

  // Subtle plank or tile geometry
  ctx.strokeStyle = "rgba(0, 0, 0, 0.06)";
  ctx.lineWidth = 1;
  const rows = proceduralStyle === "starship" ? 6 : 8;
  for (let i = 1; i < rows; i++) {
    const yy = floorTop + (floorH / rows) * i;
    ctx.beginPath();
    ctx.moveTo(marginX + w * 0.035, yy);
    ctx.lineTo(w - marginX - w * 0.035, yy);
    ctx.stroke();
  }

  // Left architectural window + diagonal light shaft
  const winX = w * 0.145;
  const winY = h * 0.11;
  const winW = w * 0.11;
  const winH = h * 0.25;
  ctx.fillStyle = proceduralStyle === "starship" ? "#091020" : "#FFFDF6";
  ctx.strokeStyle = palette.wallTrim;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(winX, winY, winW, winH, 6);
  ctx.fill();
  ctx.stroke();

  if (proceduralStyle === "starship") {
    // Starfield inside viewport
    ctx.fillStyle = "#BAE6FD";
    for (let i = 0; i < 14; i++) {
      const sx = winX + ((i * 37) % Math.floor(winW - 10)) + 5;
      const sy = winY + ((i * 53) % Math.floor(winH - 10)) + 5;
      const alpha = 0.4 + 0.5 * Math.sin(timeSec * 2 + i);
      ctx.globalAlpha = alpha;
      ctx.fillRect(sx, sy, 2, 2);
    }
    ctx.globalAlpha = 1;
  } else {
    // Diagonal warm light beam
    ctx.fillStyle = palette.ambientGlow;
    ctx.beginPath();
    ctx.moveTo(winX, winY + winH);
    ctx.lineTo(winX + winW, winY + winH);
    ctx.lineTo(winX + winW + w * 0.16, floorTop + floorH * 0.65);
    ctx.lineTo(winX + w * 0.06, floorTop + floorH * 0.65);
    ctx.closePath();
    ctx.fill();
  }

  // Wall screen bezel behind the live Zhihu Hot List overlay
  const ws = zones.wallScreen;
  ctx.fillStyle = "#141D2E";
  ctx.strokeStyle = palette.wallTrim;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(ws.x * w - 6, ws.y * h - 6, ws.w * w + 12, ws.h * h + 12, 10);
  ctx.fill();
  ctx.stroke();

  // Style-specific hanging lanterns / accent fixtures (flanking the wall screen cleanly)
  if (proceduralStyle === "ramen_shop") {
    for (const ratio of [0.11, 0.25, 0.74, 0.87]) {
      const lx = w * ratio;
      const ly = h * 0.095;
      ctx.fillStyle = "#E86A33";
      ctx.beginPath();
      ctx.ellipse(lx, ly, 15, 19, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(255, 224, 178, 0.22)";
      ctx.beginPath();
      ctx.arc(lx, ly, 32, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (proceduralStyle === "bookstore") {
    // Tall walnut bookshelf on right back wall
    ctx.fillStyle = "#5C4028";
    ctx.fillRect(w * 0.72, h * 0.12, w * 0.14, h * 0.26);
    const bookColors = ["#B45309", "#1D4ED8", "#047857", "#9D174D", "#D97706"];
    for (let row = 0; row < 3; row++) {
      for (let b = 0; b < 8; b++) {
        ctx.fillStyle = bookColors[(row * 5 + b) % bookColors.length];
        ctx.fillRect(w * 0.73 + b * (w * 0.015), h * (0.14 + row * 0.08), w * 0.011, h * 0.06);
      }
    }
  }

  // Work desks at each anchor
  for (let i = 0; i < Math.min(4, zones.desks.length); i++) {
    const d = zones.desks[i];
    const dx = d.x * w;
    const dy = d.y * h;
    // Shadow
    ctx.fillStyle = "rgba(0, 0, 0, 0.14)";
    ctx.beginPath();
    ctx.roundRect(dx - 52, dy - 16, 104, 44, 8);
    ctx.fill();
    // Tabletop
    ctx.fillStyle = palette.surface;
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(dx - 50, dy - 26, 100, 38, 6);
    ctx.fill();
    ctx.stroke();
    // Tiny workstation display / prop
    ctx.fillStyle = "#1E293B";
    ctx.beginPath();
    ctx.roundRect(dx - 16, dy - 20, 32, 18, 3);
    ctx.fill();
    ctx.fillStyle = palette.accent;
    ctx.fillRect(dx - 13, dy - 17, 26, 12);
  }

  // Right break counter
  const bs = zones.breakSpot;
  ctx.fillStyle = palette.surfaceMuted;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(bs.x * w - 42, bs.y * h - 34, 88, 64, 10);
  ctx.fill();
  ctx.stroke();

  // Bottom-left lounge rug & sofa
  const ls = zones.loungeSpot;
  ctx.fillStyle = palette.surfaceMuted;
  ctx.beginPath();
  ctx.roundRect(ls.x * w - 74, ls.y * h - 42, 148, 86, 12);
  ctx.fill();
  ctx.fillStyle = palette.accent;
  ctx.globalAlpha = 0.25;
  ctx.beginPath();
  ctx.roundRect(ls.x * w - 62, ls.y * h - 30, 56, 46, 8);
  ctx.fill();
  ctx.globalAlpha = 1;

  // Room outer crisp architectural frame
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 2.5;
  ctx.strokeRect(marginX, marginTop, w - marginX * 2, h - marginTop - marginBottom);
}
