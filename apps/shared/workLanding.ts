type Branches = { base_branch: string; branch: string };

export function landingProblem(message: string, run: Branches) {
  const staged = message.includes("has staged changes on ");
  const dirty = staged || message.includes("has uncommitted changes on ");
  const files = message
    .split("\n")
    .slice(1)
    .map((s) => s.trim())
    .filter(Boolean);
  if (dirty && message.includes("Landing refused.")) {
    const why = staged ? "有已暂存的改动，合并会一起提交这些文件" : "有未提交的改动，与待合并的文件重叠";
    return {
      summary: `未合并。${run.base_branch} 上${why}。请先处理这些改动。结果仍保留在 ${run.branch}，可以先审核。`,
      files,
    };
  }
  const paths = message
    .split("\n")
    .map((line) => line.match(/CONFLICT .*? in (.+)$/)?.[1])
    .filter((s): s is string => !!s);
  if (paths.length)
    return { summary: `合并冲突。请核对 ${run.branch} 与 ${run.base_branch} 的差异，处理冲突后再合并。`, files: paths };
  return { summary: message, files: [] as string[] };
}
