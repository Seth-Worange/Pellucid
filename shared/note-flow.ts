// A small, deliberately bounded format for sequential processes.
export const noteFlowPattern = () => /^```reading-flow[^\S\n]*\n([\s\S]*?)\n```[ \t]*$/gm;

export async function drawNoteFlows(markdown: string, save: (dataUrl: string) => Promise<string>) {
  const images: Record<string, string> = {};
  for (const [block, content] of markdown.matchAll(noteFlowPattern())) {
    if (images[block]) continue;
    const steps = content!.trim().split(/\r?\n/).map(step => step.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim());
    if (steps.length < 2 || steps.length > 6 || steps.some(step => !step || step.length > 80)) continue;
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = steps.length * 108 + 16;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    ctx.fillStyle = '#faf9f5';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.textBaseline = 'middle';
    for (const [index, step] of steps.entries()) {
      const y = 12 + index * 108;
      ctx.fillStyle = '#e7efeb';
      ctx.beginPath();
      ctx.roundRect(28, y, 744, 82, 12);
      ctx.fill();
      ctx.fillStyle = '#39705d';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText(String(index + 1).padStart(2, '0'), 54, y + 41);
      ctx.fillStyle = '#202c28';
      ctx.font = '24px sans-serif';
      const lines = [''];
      for (const char of step) {
        const last = lines.length - 1;
        if (ctx.measureText(lines[last] + char).width > 620) lines.push(char);
        else lines[last] += char;
      }
      lines.forEach((line, i) => ctx.fillText(line, 110, y + 41 + (i - (lines.length - 1) / 2) * 24, 620));
      if (index < steps.length - 1) {
        ctx.strokeStyle = '#39705d';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(400, y + 83); ctx.lineTo(400, y + 103);
        ctx.moveTo(394, y + 97); ctx.lineTo(400, y + 103); ctx.lineTo(406, y + 97);
        ctx.stroke();
      }
    }
    images[block] = await save(canvas.toDataURL('image/png'));
  }
  return images;
}
