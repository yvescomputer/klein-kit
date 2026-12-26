import { basename } from "node:path";

/**
 * The desktop app's replies carry directives its own UI draws: file
 * citations, review comments, annotation markers, git action buttons. In a
 * Klein chat they read as what they stand for, in plain Markdown.
 */
export function plainReply(text: string): string {
  if (!/:{1,3}(?:codex-[a-z-]+|code-comment|git-[a-z-]+|writing)\{/.test(text)) return text;
  return text
    .replace(/:::writing\{[^}\n]*\}\n([\s\S]*?)\n:::(?=\n|$)/g, "$1")
    .replace(/[ \t]*:codex-annotation\{[^}\n]*\}/g, "")
    .replace(/:codex-file-citation\{([^}\n]*)\}/g, (match, attributes: string) => {
      const path = attributesOf(attributes)["path"];
      return path !== undefined ? `[${basename(path)}](<${path}>)` : match;
    })
    .replace(/^::code-comment\{([^}\n]*)\}[ \t]*$/gm, (match, attributes: string) => {
      const { title, body, file, start, end } = attributesOf(attributes);
      if (title === undefined && body === undefined) return match;
      const where = file !== undefined ? ` \`${file}${start !== undefined ? `:${start}${end !== undefined && end !== start ? `-${end}` : ""}` : ""}\`` : "";
      return [`> **${title ?? "Comment"}**${where}`, ...(body !== undefined ? body.split("\n").map((line) => `> ${line}`) : [])].join("\n");
    })
    .replace(/^::git-create-pr\{([^}\n]*)\}[ \t]*$/gm, (_match, attributes: string) => {
      const url = attributesOf(attributes)["url"];
      return url !== undefined ? `[Pull request](${url})` : "";
    })
    .replace(/^::(?:git-[a-z-]+|codex-realtime-inline)\{[^}\n]*\}[ \t]*\n?/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function attributesOf(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of text.matchAll(/([a-zA-Z]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s"}]+))/g)) {
    attributes[match[1]!] = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3]!;
  }
  return attributes;
}
