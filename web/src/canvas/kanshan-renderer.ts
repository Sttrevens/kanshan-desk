import type { CharacterAccessory, DeskUnlock, SessionLifecycleState } from "../../../packages/shared/src/index.ts";

export interface KanshanRenderOptions {
  x: number;
  y: number;
  scale: number;
  facing: 1 | -1;
  state: SessionLifecycleState;
  accessory: CharacterAccessory;
  badgeColor: string;
  badgeText: string;
  sessionLabel: string;
  selected: boolean;
  coffeeBoosted: boolean;
  pokeBounce: number; // 0..1
  timeSec: number;
  walking: boolean;
  unlocks: DeskUnlock["id"][];
  isDarkTheme: boolean;
}

/**
 * Renders an articulated matte-white clay Liu Kanshan figurine faithful to
 * Zhihu's official 3-view specification:
 * - plump white pear-pill body with twin pointed ears
 * - protruding snout with big matte-black rounded nose
 * - tiny black dot eyes
 * - thin matte-black articulated arms & legs with rounded feet
 * - round fluffy white pom-pom tail
 */
export function drawKanshanFigurine(
  ctx: CanvasRenderingContext2D,
  opts: KanshanRenderOptions,
): void {
  const {
    x,
    y,
    scale,
    facing,
    state,
    accessory,
    badgeColor,
    badgeText,
    sessionLabel,
    selected,
    coffeeBoosted,
    pokeBounce,
    timeSec,
    walking,
    unlocks,
    isDarkTheme,
  } = opts;

  ctx.save();
  ctx.translate(x, y);

  // Compute lively rhythmic animation offsets
  const breathe = Math.sin(timeSec * 3.1) * 1.4;
  const walkStep = walking ? Math.sin(timeSec * 12) : 0;
  const typingCycle = state === "working" || state === "tool" ? Math.sin(timeSec * 15) : 0;
  const hopOffset =
    state === "error" || state === "needs_action"
      ? Math.abs(Math.sin(timeSec * 6.5)) * 7
      : state === "complete"
        ? Math.abs(Math.sin(timeSec * 5.2)) * 9
        : walking
          ? Math.abs(walkStep) * 3.5
          : 0;
  const bounceY = hopOffset + pokeBounce * 14;
  const bodyTilt =
    state === "thinking"
      ? Math.sin(timeSec * 2.2) * 0.06
      : walking
        ? walkStep * 0.05
        : state === "working"
          ? 0.03 * facing
          : 0;

  // Ground contact shadow
  ctx.save();
  const shadowScale = Math.max(0.72, 1 - bounceY / 60);
  ctx.fillStyle = isDarkTheme ? "rgba(6, 10, 18, 0.52)" : "rgba(44, 34, 24, 0.22)";
  ctx.beginPath();
  ctx.ellipse(0, 2 * scale, 22 * scale * shadowScale, 8.5 * scale * shadowScale, 0, 0, Math.PI * 2);
  ctx.fill();

  // Selection ring on floor
  if (selected) {
    ctx.strokeStyle = badgeColor;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.ellipse(0, 2 * scale, 27 * scale, 11 * scale, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();

  // Desk unlocks rendered neatly beside foot when seated
  if (!walking && unlocks.length > 0) {
    ctx.save();
    ctx.scale(scale, scale);
    if (unlocks.includes("succulent")) {
      ctx.fillStyle = "#C67B52";
      ctx.beginPath();
      ctx.roundRect(-34, -8, 10, 8, 2);
      ctx.fill();
      ctx.fillStyle = "#4D9A6A";
      ctx.beginPath();
      ctx.arc(-29, -11, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    if (unlocks.includes("zhihu_mug")) {
      ctx.fillStyle = "#0066FF";
      ctx.beginPath();
      ctx.roundRect(24, -9, 9, 9, 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Transform figurine body space
  ctx.save();
  ctx.translate(0, -bounceY * scale);
  ctx.scale(scale, scale);
  ctx.rotate(bodyTilt);

  // Flip horizontally to face direction of travel / desk
  ctx.save();
  ctx.scale(facing, 1);

  const inkBlack = "#1D1F24";

  // 1. Fluffy round white pom-pom tail (behind body)
  const tailWag = Math.sin(timeSec * (coffeeBoosted ? 11 : 4.5)) * 2.2;
  ctx.save();
  ctx.translate(-16, -22 + tailWag * 0.4);
  const tailGrad = ctx.createRadialGradient(-2, -3, 1, 0, 0, 10);
  tailGrad.addColorStop(0, "#FFFFFF");
  tailGrad.addColorStop(1, "#DFE4EC");
  ctx.fillStyle = tailGrad;
  ctx.beginPath();
  ctx.arc(0, 0, 8.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "rgba(30, 36, 48, 0.14)";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  // 2. Back leg & front leg (matte black stick legs + rounded shoes)
  const leftLegY = walking ? Math.max(0, walkStep * 4) : 0;
  const rightLegY = walking ? Math.max(0, -walkStep * 4) : 0;

  const drawLeg = (lx: number, lift: number) => {
    ctx.fillStyle = inkBlack;
    ctx.beginPath();
    ctx.roundRect(lx - 3.2, -16 - lift, 6.4, 15, 3);
    ctx.fill();
    // Rounded foot pointing slightly forward
    ctx.beginPath();
    ctx.ellipse(lx + 2.2, -1.5 - lift, 6.2, 3.6, 0, 0, Math.PI * 2);
    ctx.fill();
  };
  drawLeg(-6.5, leftLegY);
  drawLeg(5.5, rightLegY);

  // 3. Back arm (black stick arm)
  ctx.save();
  const backArmAngle =
    state === "working" || state === "tool"
      ? -0.55 + typingCycle * 0.22
      : state === "error" || state === "needs_action"
        ? -2.2 + Math.sin(timeSec * 10) * 0.25
        : walking
          ? -walkStep * 0.45
          : -0.15;
  ctx.translate(10, -34);
  ctx.rotate(backArmAngle);
  ctx.strokeStyle = inkBlack;
  ctx.lineWidth = 5.4;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(10, 12);
  ctx.stroke();
  ctx.restore();

  // 4. Main Liu Kanshan pear-shaped matte clay body + twin ears + signature snout
  ctx.save();
  ctx.translate(0, breathe * 0.35);

  const bodyGrad = ctx.createRadialGradient(-4, -52, 4, 2, -32, 36);
  bodyGrad.addColorStop(0, "#FFFFFF");
  bodyGrad.addColorStop(0.68, "#F7F9FC");
  bodyGrad.addColorStop(1, "#DCE2EC");
  ctx.fillStyle = bodyGrad;
  ctx.strokeStyle = "rgba(30, 36, 48, 0.16)";
  ctx.lineWidth = 1.25;

  // Silhouette matching official 3/4 view (pointed back ear, pointed front ear, long snout, round belly)
  ctx.beginPath();
  // Bottom center-left curving up back
  ctx.moveTo(-14, -18);
  ctx.quadraticCurveTo(-18, -32, -15, -52);
  // Back pointed ear
  ctx.quadraticCurveTo(-13, -67, -8.5, -67);
  ctx.quadraticCurveTo(-4.5, -67, -2.5, -57);
  // Crown between ears
  ctx.lineTo(3, -56.5);
  // Front pointed ear
  ctx.quadraticCurveTo(6, -66, 10, -65.5);
  ctx.quadraticCurveTo(13.5, -65, 14, -54);
  // Long protruding arctic-fox snout
  ctx.lineTo(25.5, -50.5);
  ctx.quadraticCurveTo(29, -46, 24.5, -40);
  ctx.quadraticCurveTo(18, -38.5, 15.5, -35);
  // Rounded belly curving smoothly under
  ctx.quadraticCurveTo(18, -19, 9, -14.5);
  ctx.quadraticCurveTo(-4, -12.5, -14, -18);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Subtle clay highlight on forehead & belly
  ctx.fillStyle = "rgba(255, 255, 255, 0.7)";
  ctx.beginPath();
  ctx.ellipse(-3, -44, 5, 9, -0.2, 0, Math.PI * 2);
  ctx.fill();

  // 5. Big signature matte-black rounded nose at snout tip
  const noseGrad = ctx.createRadialGradient(25.5, -49.5, 1, 26.5, -47, 8.5);
  noseGrad.addColorStop(0, "#3A3F4B");
  noseGrad.addColorStop(0.55, "#1C1E23");
  noseGrad.addColorStop(1, "#0E1014");
  ctx.fillStyle = noseGrad;
  ctx.beginPath();
  ctx.ellipse(26.5, -46.5, 7.6, 6.8, 0.08, 0, Math.PI * 2);
  ctx.fill();

  // 6. Tiny black dot eye (blinks naturally or smiles on coffee/complete)
  const isBlinking = Math.sin(timeSec * 0.9 + x * 0.02) > 0.97;
  ctx.fillStyle = inkBlack;
  ctx.strokeStyle = inkBlack;
  ctx.lineWidth = 2;
  if (coffeeBoosted || state === "complete") {
    // Happy curved arc eye
    ctx.beginPath();
    ctx.arc(8.5, -47.5, 2.8, Math.PI * 1.1, Math.PI * 1.9);
    ctx.stroke();
  } else if (isBlinking) {
    ctx.beginPath();
    ctx.moveTo(6.2, -48);
    ctx.lineTo(10.8, -48);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(8.5, -48.2, 2.6, 0, Math.PI * 2);
    ctx.fill();
  }

  // 7. Theme-specific accessories on Liu Kanshan!
  drawAccessory(ctx, accessory, badgeColor, timeSec);

  // 8. Front arm (articulated for typing / holding coffee / raising signal sign)
  ctx.save();
  const frontArmAngle =
    state === "working" || state === "tool"
      ? -0.75 - typingCycle * 0.25
      : state === "error" || state === "needs_action"
        ? -2.35 - Math.sin(timeSec * 10) * 0.2
        : coffeeBoosted
          ? -0.95
          : walking
            ? walkStep * 0.45
            : 0.12;
  ctx.translate(-3, -33);
  ctx.rotate(frontArmAngle);
  ctx.strokeStyle = inkBlack;
  ctx.lineWidth = 5.6;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(11, 13);
  ctx.stroke();

  // Held prop when coffee-boosted or signaling
  if (coffeeBoosted) {
    ctx.fillStyle = "#FFFFFF";
    ctx.strokeStyle = "#0066FF";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(9, 8, 9, 9, 2);
    ctx.fill();
    ctx.stroke();
  } else if (state === "error" || state === "needs_action") {
    // Warm amber attention sign held up
    ctx.save();
    ctx.translate(12, 14);
    ctx.rotate(2.2);
    ctx.fillStyle = state === "error" ? "#D9483B" : "#F59E0B";
    ctx.beginPath();
    ctx.roundRect(-8, -14, 16, 13, 3);
    ctx.fill();
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(-1.3, -11.5, 2.6, 5.5);
    ctx.beginPath();
    ctx.arc(0, -3.5, 1.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore(); // front arm

  ctx.restore(); // body breathe
  ctx.restore(); // facing flip

  // 9. Floating state indicator above head (unflipped so crisp)
  if (state === "thinking") {
    const dotPhase = Math.floor(timeSec * 3) % 3;
    ctx.fillStyle = isDarkTheme ? "rgba(30, 41, 61, 0.92)" : "rgba(255, 253, 249, 0.94)";
    ctx.strokeStyle = "rgba(30, 36, 48, 0.15)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(-15, -86, 30, 14, 7);
    ctx.fill();
    ctx.stroke();
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = i === dotPhase ? badgeColor : "#94A3B8";
      ctx.beginPath();
      ctx.arc(-7 + i * 7, -79, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (state === "complete") {
    // Crisp celebratory sparkle star
    const pulse = 0.85 + Math.sin(timeSec * 8) * 0.2;
    ctx.save();
    ctx.translate(0, -81);
    ctx.scale(pulse, pulse);
    ctx.fillStyle = "#F59E0B";
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const r = i % 2 === 0 ? 7 : 2.6;
      const a = (i * Math.PI) / 4;
      if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  } else if (coffeeBoosted) {
    // Rising soft steam curl
    ctx.strokeStyle = "rgba(255, 180, 77, 0.8)";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(-4, -74);
    ctx.quadraticCurveTo(-7, -80, -3, -85);
    ctx.moveTo(4, -74);
    ctx.quadraticCurveTo(7, -80, 3, -85);
    ctx.stroke();
  }

  // 10. Crisp compact source + title nameplate directly under figurine foot
  ctx.restore(); // leave figurine transform back to (x, y)

  ctx.save();
  ctx.translate(0, 12 * scale);
  const label = sessionLabel.length > 9 ? `${sessionLabel.slice(0, 8)}…` : sessionLabel;
  ctx.font = `600 ${Math.max(10, Math.round(11 * scale))}px "PingFang SC", -apple-system, sans-serif`;
  const tagWidth = ctx.measureText(badgeText).width + 10;
  const labelWidth = ctx.measureText(label).width + 10;
  const pillW = tagWidth + labelWidth + 6;
  const pillH = 19 * scale;

  ctx.fillStyle = isDarkTheme ? "rgba(18, 26, 40, 0.9)" : "rgba(255, 253, 249, 0.94)";
  ctx.strokeStyle = selected ? badgeColor : isDarkTheme ? "rgba(255,255,255,0.18)" : "rgba(30,36,48,0.14)";
  ctx.lineWidth = selected ? 1.6 : 1;
  ctx.beginPath();
  ctx.roundRect(-pillW / 2, 0, pillW, pillH, pillH / 2);
  ctx.fill();
  ctx.stroke();

  // Source pill segment
  ctx.fillStyle = badgeColor;
  ctx.beginPath();
  ctx.roundRect(-pillW / 2 + 2, 2, tagWidth, pillH - 4, (pillH - 4) / 2);
  ctx.fill();

  ctx.fillStyle = "#FFFFFF";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(badgeText, -pillW / 2 + 2 + tagWidth / 2, pillH / 2 + 0.5);

  ctx.fillStyle = isDarkTheme ? "#F1F5F9" : "#1E2430";
  ctx.textAlign = "left";
  ctx.fillText(label, -pillW / 2 + tagWidth + 6, pillH / 2 + 0.5);
  ctx.restore();

  ctx.restore();
}

function drawAccessory(
  ctx: CanvasRenderingContext2D,
  accessory: CharacterAccessory,
  badgeColor: string,
  timeSec: number,
): void {
  if (accessory === "lanyard") {
    // Office badge lanyard in source accent color
    ctx.strokeStyle = badgeColor;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(-6, -37);
    ctx.quadraticCurveTo(2, -26, 8, -36);
    ctx.stroke();
    ctx.fillStyle = "#FFFFFF";
    ctx.strokeStyle = badgeColor;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(-1.5, -28, 7, 9, 1.5);
    ctx.fill();
    ctx.stroke();
  } else if (accessory === "explorer_scarf") {
    // RPG explorer scarf fluttering slightly behind
    const flutter = Math.sin(timeSec * 5) * 2.5;
    ctx.fillStyle = "#F59E0B";
    ctx.beginPath();
    ctx.roundRect(-14, -39, 28, 6.5, 3.2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-13, -36);
    ctx.lineTo(-24, -32 + flutter);
    ctx.lineTo(-21, -26 + flutter);
    ctx.lineTo(-11, -33);
    ctx.closePath();
    ctx.fill();
  } else if (accessory === "chef_headband") {
    ctx.fillStyle = "#E86A33";
    ctx.beginPath();
    ctx.roundRect(-14, -56, 26, 4.5, 2);
    ctx.fill();
  } else if (accessory === "glasses") {
    ctx.strokeStyle = "#92400E";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(8.5, -48.2, 5.2, 0, Math.PI * 2);
    ctx.stroke();
  } else if (accessory === "astronaut_visor") {
    ctx.fillStyle = "rgba(56, 189, 248, 0.25)";
    ctx.strokeStyle = "#38BDF8";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(4, -49, 17, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (accessory === "leaf_sprout") {
    ctx.strokeStyle = "#2E8B57";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -57);
    ctx.quadraticCurveTo(1, -67, 7, -70);
    ctx.stroke();
    ctx.fillStyle = "#4ADE80";
    ctx.beginPath();
    ctx.ellipse(9, -71, 6, 3.2, -0.35, 0, Math.PI * 2);
    ctx.fill();
  }
}
