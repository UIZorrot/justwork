/** Vditor 的 Markdown 转换会省略空段落。只在编辑器边界表示额外的顶层空行。 */

type MarkdownCodec = {
  VditorDOM2Md: (html: string) => string;
  Md2VditorDOM: (markdown: string) => string;
};

const marker = "JustWorkBlankParagraphMarker";

function emptyParagraph(block: Element): boolean {
  return block.tagName === "P" && /^[\n\u200b]*$/.test(block.textContent ?? "")
    && Array.from(block.children).every((child) => child.tagName === "BR" || child.tagName === "WBR");
}

/** 用临时普通段落让 Lute 保留空段的位置，输出中只留下真实的换行符。 */
export function serializeWysiwygMarkdown(root: HTMLElement, codec: MarkdownCodec): string {
  const blocks = Array.from(root.children);
  if (/^[\n\u200b]*$/.test(root.textContent ?? "") && blocks.every(emptyParagraph)) {
    return "\n".repeat(Math.max(0, blocks.length - 1));
  }
  if (!blocks.some(emptyParagraph)) return codec.VditorDOM2Md(root.innerHTML);

  let token = marker;
  while (root.textContent?.includes(token)) token += "X";
  const clone = root.cloneNode(true) as HTMLElement;
  for (const block of Array.from(clone.children).filter(emptyParagraph)) block.textContent = token;
  return codec.VditorDOM2Md(clone.innerHTML).replace(new RegExp(`(^|\\n)${token}(?:\\n|$)`, "g"), "$1");
}

/** 只在渲染树确认为独立段落的位置恢复空行，避免改写代码、列表等 Markdown 结构。 */
export function restoreWysiwygBlankParagraphs(root: HTMLElement, codec: MarkdownCodec, markdown: string): void {
  const insert = (before: Element | null, count: number): void => {
    if (!count) return;
    const fragment = root.ownerDocument.createDocumentFragment();
    for (let i = 0; i < count; i += 1) {
      const paragraph = root.ownerDocument.createElement("p");
      paragraph.dataset.block = "0";
      paragraph.append(root.ownerDocument.createElement("br"));
      fragment.append(paragraph);
    }
    root.insertBefore(fragment, before);
  };
  if (/^\n+$/.test(markdown)) {
    root.replaceChildren();
    insert(null, markdown.length + 1);
    return;
  }
  const leading = /^\n*/.exec(markdown)![0].length;
  const trailing = /\n*$/.exec(markdown)![0].length;
  const body = markdown.slice(leading, markdown.length - trailing);
  if (/\n{3}/.test(body)) {
    let token = marker;
    while (body.includes(token)) token += "X";
    // 跳过围栏内的原始内容。其余位置再用同一渲染器比较树，识别列表和其他扩展。
    let fence: string | undefined;
    const probe = body.replace(/^ {0,3}(`{3,}|~{3,}|\$\$)([^\n]*)|\n{3,}/gm, (text, delimiter?: string, suffix?: string) => {
      if (delimiter) {
        if (!fence) fence = delimiter;
        else if (delimiter[0] === fence[0] && delimiter.length >= fence.length && !suffix?.trim()) fence = undefined;
        return text;
      }
      return fence ? text : "\n\n" + (token + "\n\n").repeat(text.length - 2);
    });
    const template = root.ownerDocument.createElement("template");
    template.innerHTML = codec.Md2VditorDOM(probe);
    const positions: number[] = [];
    let index = 0;
    for (const child of Array.from(template.content.children)) {
      if (child.tagName === "P" && child.textContent === token) {
        positions.push(index);
        child.remove();
      } else index += 1;
    }
    const baseline = root.ownerDocument.createElement("template");
    baseline.innerHTML = codec.Md2VditorDOM(body);
    const blocks = Array.from(root.children);
    if (positions.length && index === blocks.length && baseline.innerHTML === template.innerHTML) {
      for (const position of positions) insert(blocks[position] ?? null, 1);
    }
  }
  insert(root.firstElementChild, leading);
  insert(null, Math.max(0, trailing - 1));
}
