export type Context = WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D;

export function label(ctx: Context, value: string, x: number, y: number, font: string, color: string) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
}

export function circle(ctx: Context, x: number, y: number, radius: number, color: string) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

export function drawMiniProgramCode(ctx: Context, code: WechatMiniprogram.Image,
  x: number, y: number, size: number, rim: string) {
  const half = size / 2;
  // The green WeChat mark extends past the dots. Clip at the outer edge of the white margin.
  const radius = half + 6;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius + 5, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rim;
  ctx.stroke();
  circle(ctx, x, y, radius, "#FFFFFF");
  ctx.clip();
  ctx.drawImage(code, x - half, y - half, size, size);
  ctx.restore();
}
