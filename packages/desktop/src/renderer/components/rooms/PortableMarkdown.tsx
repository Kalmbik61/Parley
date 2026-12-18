import { useMemo, useRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MarkdownBoundary } from '../MarkdownBoundary.js';

function externalUrl(value: string): string {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''; }
  catch { return ''; }
}
function nodeText(node: { value?: string; children?: readonly unknown[] } | undefined): string {
  return node?.value ?? node?.children?.map(child => nodeText(child as Parameters<typeof nodeText>[0])).join('') ?? '';
}

export function PortableMarkdown({ text, copyLabel, onCopy }: { text: string; copyLabel?: string; onCopy?: (text: string) => void }): JSX.Element {
  const copyRef = useRef(onCopy);
  copyRef.current = onCopy;
  const canCopy = onCopy !== undefined;
  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noopener noreferrer" className="underline">{children}</a> : <>{children}</>,
    img: ({ alt, src }) => <>{alt || src}</>,
    table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
    pre: ({ node, children }) => <div>{canCopy && <button type="button" className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted" onClick={() => copyRef.current?.(nodeText(node).replace(/\n$/, ''))}>{copyLabel}</button>}<pre>{children}</pre></div>,
  }), [copyLabel, canCopy]);
  return <div className="min-w-0 text-sm leading-[1.55] break-words [overflow-wrap:anywhere] [&_p]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:bg-muted [&_pre]:p-2 [&_code]:font-mono [&_blockquote]:border-l-[3px] [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground">
    <MarkdownBoundary text={text}><ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={externalUrl} components={components}>{text}</ReactMarkdown></MarkdownBoundary>
  </div>;
}
