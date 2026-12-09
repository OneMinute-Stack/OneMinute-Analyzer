/** Display-only formatting. Captured revision bytes are never modified. */
export async function readableSource(file: string, text: string) {
  const extension = file.split(".").pop()?.toLowerCase();
  const parser =
    extension === "ts" || extension === "tsx"
      ? "typescript"
      : ["js", "jsx", "mjs", "cjs"].includes(extension ?? "")
        ? "babel"
        : extension === "json"
          ? "json"
          : ["css", "scss", "less"].includes(extension ?? "")
            ? extension
            : undefined;
  if (!parser) return { text, formatted: false };
  try {
    const { format } = await import("prettier/standalone");
    const plugins =
      parser === "typescript"
        ? [
            await import("prettier/plugins/typescript"),
            await import("prettier/plugins/estree"),
          ]
        : ["babel", "json"].includes(parser)
          ? [
              await import("prettier/plugins/babel"),
              await import("prettier/plugins/estree"),
            ]
          : [await import("prettier/plugins/postcss")];
    return {
      text: await format(text, {
        parser,
        plugins,
        printWidth: 88,
        tabWidth: 2,
      }),
      formatted: true,
    };
  } catch {
    return { text, formatted: false };
  }
}
export type CodeRange = {
  side: "before" | "after";
  start: number;
  end: number;
  startColumn?: number;
  endColumn?: number;
};
