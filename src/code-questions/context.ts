import { readableSource, type CodeRange } from "./format.js";
export async function questionContext(
  file: {
    path: string;
    previousContent: string | null;
    currentContent: string | null;
  },
  ranges: CodeRange[],
) {
  if (!Array.isArray(ranges) || ranges.length > 200)
    throw Error("Select at most 200 lines.");
  const before = await readableSource(file.path, file.previousContent ?? ""),
    after = await readableSource(file.path, file.currentContent ?? "");
  if (!ranges.length)
    return { file: file.path, before: before.text, after: after.text };
  const excerpts = ranges.map((range) => {
    if (
      !range ||
      !["before", "after"].includes(range.side) ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 1 ||
      range.end < range.start ||
      range.end - range.start >= 200
    )
      throw Error("Invalid code selection.");
    const lines = (range.side === "before" ? before : after).text.split("\n");
    if (range.end > lines.length)
      throw Error("The selected lines are outside this captured file.");
    const startColumn=range.startColumn??0,endColumn=range.endColumn??lines[range.end-1].length;
    if(!Number.isSafeInteger(startColumn)||!Number.isSafeInteger(endColumn)||startColumn<0||endColumn<0||startColumn>lines[range.start-1].length||endColumn>lines[range.end-1].length||(range.start===range.end&&endColumn<startColumn))throw Error('Invalid code selection columns.');
    const selected=lines.slice(range.start-1,range.end);
    selected[selected.length-1]=selected.at(-1)!.slice(0,endColumn);selected[0]=selected[0].slice(startColumn);
    return {
      side: range.side,
      start: range.start,
      end: range.end,
      startColumn,endColumn,
      text: selected.join("\n"),
    };
  });
  if (ranges.reduce((sum, r) => sum + r.end - r.start + 1, 0) > 200)
    throw Error("Select at most 200 lines.");
  return {
    file: file.path,
    excerpts,
    lineNumbers: "Display-formatted captured revision",
  };
}
