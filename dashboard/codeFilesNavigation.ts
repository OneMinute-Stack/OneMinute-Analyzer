export function openCodeFiles(request: string, files: string[] = []) {
  const url = new URL(location.href);
  url.hash = "files";
  url.searchParams.set("request", request);
  url.searchParams.delete("change");
  url.searchParams.delete("file");
  url.searchParams.delete("related");
  const unique = [...new Set(files)];
  if (unique.length) url.searchParams.set("file", unique[0]);
  for (const file of unique) url.searchParams.append("related", file);
  history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
